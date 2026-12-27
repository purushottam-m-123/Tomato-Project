const mongoose = require('mongoose');
const Order = require('../../../models/Order');
const Rider = require('../../../models/Rider');
const RiderLocation = require('../../../models/RiderLocation');
const Offer = require('../../../models/Offer');
const Restaurant = require('../../../models/Restaurant');
const OutboxEvent = require('../../../models/OutboxEvent');
const {
  enqueueDispatch,
  enqueueOfferTimeout,
  enqueueRetryDispatch,
} = require('../../queues/dispatch.queue');

const OFFER_TTL_MS = 30 * 1000;
const RIDER_STALE_MS = 60 * 1000;
const DISPATCH_RETRY_DELAY_MS = Number(
  process.env.DISPATCH_RETRY_DELAY_MS || 15 * 1000,
);
const MAX_DISPATCH_RETRIES = Number(process.env.DISPATCH_MAX_RETRIES || 10);
const MAX_TRANSACTION_RETRIES = 3;
const DEFAULT_SEARCH_RADIUS_METERS = 5000;
const MAX_RETRY_BACKOFF_MS = 60 * 1000;
const DISPATCH_RECOVERY_BATCH_SIZE = 100;
const OUTBOX_BATCH_SIZE = Number(process.env.OUTBOX_BATCH_SIZE || 20);
const OUTBOX_MAX_ATTEMPTS = Number(process.env.OUTBOX_MAX_ATTEMPTS || 10);
const OUTBOX_RETRY_CAP_MS = Number(process.env.OUTBOX_RETRY_CAP_MS || 60 * 1000);
let outboxTimer = null;
let outboxRunning = false;

function retryDelayMs(attempts) {
  return Math.min(2000 * (2 ** Math.max(0, attempts - 1)), MAX_RETRY_BACKOFF_MS);
}

function outboxRetryDelayMs(attempts) {
  return Math.min(2000 * (2 ** Math.max(0, attempts - 1)), OUTBOX_RETRY_CAP_MS);
}

class DispatchError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'DispatchError';
    this.status = status;
    this.code = code;
  }
}

function isRetryableTransactionError(error) {
  return (
    error.hasErrorLabel?.('TransientTransactionError') ||
    error.hasErrorLabel?.('UnknownTransactionCommitResult') ||
    error.code === 112 ||
    error.code === 251
  );
}

async function runTransaction(work) {
  for (let attempt = 1; attempt <= MAX_TRANSACTION_RETRIES; attempt += 1) {
    const session = await Order.db.startSession();
    try {
      let result;
      await session.withTransaction(async () => {
        result = await work(session);
      }, {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        maxCommitTimeMS: 5000,
      });
      return result;
    } catch (error) {
      if (attempt >= MAX_TRANSACTION_RETRIES || !isRetryableTransactionError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    } finally {
      await session.endSession();
    }
  }
  throw new Error('Transaction retry limit exceeded');
}

function getSearchRadiusMeters() {
  const radius = Number(process.env.RIDER_SEARCH_RADIUS_METERS);
  return Number.isFinite(radius) && radius > 0
    ? radius
    : DEFAULT_SEARCH_RADIUS_METERS;
}

async function getNearbyLocations({ order, now }) {
  const restaurant = await Restaurant.findById(order.restaurantId)
    .select('location')
    .lean();
  if (!restaurant?.location) {
    return [];
  }

  const radius = getSearchRadiusMeters();
  return RiderLocation.aggregate([
    {
      $geoNear: {
        near: restaurant.location,
        key: 'location',
        distanceField: 'distanceMeters',
        spherical: true,
        maxDistance: radius,
        query: { lastSeenAt: { $gte: new Date(now.getTime() - RIDER_STALE_MS) } },
      },
    },
  ]);
}

function distanceMeters(first, second) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const [firstLng, firstLat] = first.coordinates;
  const [secondLng, secondLat] = second.coordinates;
  const latitudeDelta = radians(secondLat - firstLat);
  const longitudeDelta = radians(secondLng - firstLng);
  const a =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(radians(firstLat)) *
      Math.cos(radians(secondLat)) *
      Math.sin(longitudeDelta / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function dispatchOrder({ orderId, retryCount = 0 }) {
  if (!mongoose.isValidObjectId(orderId)) {
    throw new DispatchError(400, 'INVALID_ORDER_ID', 'Order ID is invalid');
  }
  const contextOrder = await Order.findById(orderId).lean();
  const searchNow = new Date();
  const nearbyLocations =
    contextOrder?.status === 'READY' && !contextOrder.assignedRiderId
      ? await getNearbyLocations({ order: contextOrder, now: searchNow })
      : [];
  let outcome;
  try {
    outcome = await runTransaction(async (session) => {
      const order = await Order.findById(orderId).session(session);
      if (!order) {
        return { kind: 'ignored', reason: 'ORDER_NOT_FOUND' };
      }
      if (order.status !== 'READY' || order.assignedRiderId) {
        return { kind: 'ignored', reason: 'ORDER_NOT_DISPATCHABLE' };
      }
      if (order.dispatchState === 'OFFER_PENDING' && order.activeOfferId) {
        const currentOffer = await Offer.findById(order.activeOfferId).session(session);
        if (currentOffer?.status === 'PENDING') {
          return { kind: 'offer', offer: currentOffer };
        }
      }
      if (!['READY', 'RETRY_WAIT'].includes(order.dispatchState)) {
        return { kind: 'ignored', reason: 'DISPATCH_ALREADY_IN_PROGRESS' };
      }

      const now = searchNow;
      const priorOffers = await Offer.find({ orderId: order._id })
        .select('riderId')
        .session(session)
        .lean();
      const previouslyOffered = new Set(
        priorOffers.map((offer) => String(offer.riderId)),
      );
      const restaurant = await Restaurant.findById(order.restaurantId)
        .select('location')
        .session(session)
        .lean();

      for (const location of nearbyLocations) {
        const candidateId = location.riderId;
        if (previouslyOffered.has(String(candidateId))) {
          continue;
        }
        const currentLocation = await RiderLocation.findOne({
          riderId: candidateId,
          lastSeenAt: { $gte: new Date(now.getTime() - RIDER_STALE_MS) },
        })
          .session(session)
          .lean();
        if (
          !currentLocation ||
          !restaurant?.location ||
          distanceMeters(currentLocation.location, restaurant.location) >
            getSearchRadiusMeters()
        ) {
          continue;
        }

        const reservedRider = await Rider.findOneAndUpdate(
          {
            _id: candidateId,
            isActive: true,
            $expr: {
              $lt: [
                {
                  $add: [
                    { $ifNull: ['$activeOrderCount', 0] },
                    { $ifNull: ['$reservedOfferCount', 0] },
                  ],
                },
                '$capacity',
              ],
            },
          },
          { $inc: { reservedOfferCount: 1 } },
          { new: true, session, runValidators: true },
        );
        if (!reservedRider) {
          continue;
        }

        const [offer] = await Offer.create(
          [
            {
              orderId: order._id,
              riderId: reservedRider._id,
              status: 'PENDING',
              expiresAt: new Date(now.getTime() + OFFER_TTL_MS),
              dispatchAttempt: retryCount,
            },
          ],
          { session },
        );
        const updatedOrder = await Order.findOneAndUpdate(
          {
            _id: order._id,
            status: 'READY',
            assignedRiderId: null,
            activeOfferId: null,
            dispatchState: { $in: ['READY', 'RETRY_WAIT'] },
          },
          {
            $set: {
              dispatchState: 'OFFER_PENDING',
              activeOfferId: offer._id,
            },
          },
          { new: true, session, runValidators: true },
        );
        if (!updatedOrder) {
          throw new DispatchError(
            409,
            'DISPATCH_STATE_CONFLICT',
            'Order dispatch state changed during rider reservation',
          );
        }
        return { kind: 'offer', offer };
      }

      const state =
        retryCount >= MAX_DISPATCH_RETRIES
          ? 'NO_RIDER_AVAILABLE'
          : 'RETRY_WAIT';
      await Order.updateOne(
        {
          _id: order._id,
          status: 'READY',
          assignedRiderId: null,
          activeOfferId: null,
          dispatchState: { $in: ['READY', 'RETRY_WAIT'] },
        },
        { $set: { dispatchState: state } },
        { session, runValidators: true },
      );
      return {
        kind: state === 'RETRY_WAIT' ? 'retry' : 'exhausted',
        orderId: String(order._id),
        retryCount,
      };
    });
  } catch (error) {
    if (error.code !== 11000 && error.code !== 112) {
      throw error;
    }
    const order = await Order.findById(orderId).lean();
    if (!order || order.status !== 'READY' || order.assignedRiderId) {
      return { kind: 'ignored', reason: 'ORDER_NO_LONGER_DISPATCHABLE' };
    }
    if (order.dispatchState === 'OFFER_PENDING' && order.activeOfferId) {
      const currentOffer = await Offer.findById(order.activeOfferId);
      if (currentOffer?.status === 'PENDING') {
        await enqueueOfferTimeout(currentOffer);
        return { kind: 'offer', offer: currentOffer };
      }
    }
    throw error;
  }

  if (outcome.kind === 'offer') {
    await enqueueOfferTimeout(outcome.offer);
  } else if (outcome.kind === 'retry') {
    await enqueueRetryDispatch(
      outcome.orderId,
      outcome.retryCount + 1,
      DISPATCH_RETRY_DELAY_MS,
    );
  }
  return outcome;
}

async function processOfferTimeout(offerId, now = new Date()) {
  if (!mongoose.isValidObjectId(offerId)) {
    throw new DispatchError(400, 'INVALID_OFFER_ID', 'Offer ID is invalid');
  }
  const outcome = await runTransaction(async (session) => {
    const offer = await Offer.findById(offerId).session(session);
    if (!offer) {
      return { expired: false, reason: 'OFFER_NOT_PENDING' };
    }
    if (offer.status === 'EXPIRED') {
      return {
        expired: false,
        previouslyExpired: true,
        orderId: String(offer.orderId),
        retryCount: offer.dispatchAttempt + 1,
      };
    }
    if (offer.status !== 'PENDING') {
      return { expired: false, reason: 'OFFER_NOT_PENDING' };
    }
    if (offer.expiresAt > now) {
      await Offer.updateOne(
        { _id: offer._id, status: 'PENDING', timeoutAttempt: offer.timeoutAttempt },
        { $inc: { timeoutAttempt: 1 } },
        { session },
      );
      return {
        expired: false,
        remainingMs: offer.expiresAt.getTime() - now.getTime(),
      };
    }

    const expired = await Offer.updateOne(
      { _id: offer._id, status: 'PENDING', expiresAt: { $lte: now } },
      { $set: { status: 'EXPIRED', respondedAt: now } },
      { session, runValidators: true },
    );
    if (expired.modifiedCount !== 1) {
      return { expired: false, reason: 'OFFER_ALREADY_HANDLED' };
    }

    const released = await Rider.updateOne(
      { _id: offer.riderId, reservedOfferCount: { $gte: 1 } },
      { $inc: { reservedOfferCount: -1 } },
      { session, runValidators: true },
    );
    if (released.modifiedCount !== 1) {
      throw new DispatchError(
        409,
        'RIDER_RESERVATION_INVARIANT',
        'Could not release the reserved rider capacity',
      );
    }

    await Order.updateOne(
      {
        _id: offer.orderId,
        activeOfferId: offer._id,
        status: 'READY',
        dispatchState: 'OFFER_PENDING',
      },
      {
        $set: {
          activeOfferId: null,
          dispatchState: 'RETRY_WAIT',
        },
      },
      { session, runValidators: true },
    );
    return {
      expired: true,
      orderId: String(offer.orderId),
      retryCount: offer.dispatchAttempt + 1,
    };
  });

  if (outcome.remainingMs > 0) {
    const offer = await Offer.findById(offerId);
    if (offer?.status === 'PENDING') {
      await enqueueOfferTimeout(offer);
    }
  } else if (outcome.expired || outcome.previouslyExpired) {
    const order = await Order.findOne({
      _id: outcome.orderId,
      status: 'READY',
      assignedRiderId: null,
      dispatchState: 'RETRY_WAIT',
    })
      .select('_id')
      .lean();
    if (order) {
      await enqueueRetryDispatch(
        outcome.orderId,
        outcome.retryCount,
        DISPATCH_RETRY_DELAY_MS,
      );
    }
  }
  return outcome;
}

async function getRiderOffers({ riderId, userId }) {
  const rider = await Rider.findOne({ _id: riderId, userId }).select('_id').lean();
  if (!rider) {
    throw new DispatchError(403, 'FORBIDDEN', 'You do not own this rider profile');
  }
  const offers = await Offer.find({
    riderId: rider._id,
    status: 'PENDING',
    expiresAt: { $gt: new Date() },
  })
    .sort({ createdAt: 1 })
    .select('_id orderId')
    .lean();
  return offers.map((offer) => ({
    offer_id: String(offer._id),
    order_id: String(offer.orderId),
  }));
}

async function acceptOffer({ riderId, userId, offerId, now = new Date() }) {
  if (!mongoose.isValidObjectId(riderId) || !mongoose.isValidObjectId(offerId)) {
    throw new DispatchError(404, 'OFFER_NOT_FOUND', 'Offer was not found');
  }
  return runTransaction(async (session) => {
    const rider = await Rider.findOne({ _id: riderId, userId }).session(session);
    if (!rider) {
      throw new DispatchError(403, 'FORBIDDEN', 'You do not own this rider profile');
    }
    const offer = await Offer.findOne({ _id: offerId, riderId }).session(session);
    if (!offer) {
      throw new DispatchError(404, 'OFFER_NOT_FOUND', 'Offer was not found');
    }
    if (offer.status !== 'PENDING') {
      throw new DispatchError(409, 'OFFER_NOT_PENDING', 'Offer is no longer available');
    }
    if (offer.expiresAt <= now) {
      throw new DispatchError(409, 'OFFER_EXPIRED', 'Offer has expired');
    }
    if (!rider.isActive) {
      throw new DispatchError(409, 'RIDER_INACTIVE', 'Rider is no longer active');
    }

    const currentLocation = await RiderLocation.findOne({
      riderId: rider._id,
      lastSeenAt: { $gte: new Date(now.getTime() - RIDER_STALE_MS) },
    })
      .session(session)
      .select('_id')
      .lean();
    if (!currentLocation) {
      throw new DispatchError(409, 'RIDER_OFFLINE', 'Rider location is stale');
    }

    const order = await Order.findById(offer.orderId).session(session);
    if (
      !order ||
      order.status !== 'READY' ||
      order.assignedRiderId ||
      order.dispatchState !== 'OFFER_PENDING' ||
      String(order.activeOfferId) !== String(offer._id)
    ) {
      throw new DispatchError(409, 'ORDER_NO_LONGER_AVAILABLE', 'Order is no longer available');
    }

    const reserved = await Rider.updateOne(
      {
        _id: rider._id,
        isActive: true,
        reservedOfferCount: { $gte: 1 },
        $expr: {
          $lte: [
            {
              $add: [
                { $ifNull: ['$activeOrderCount', 0] },
                { $ifNull: ['$reservedOfferCount', 0] },
              ],
            },
            '$capacity',
          ],
        },
      },
      {
        $inc: {
          reservedOfferCount: -1,
          activeOrderCount: 1,
        },
      },
      { session, runValidators: true },
    );
    if (reserved.modifiedCount !== 1) {
      throw new DispatchError(
        409,
        'RIDER_RESERVATION_MISSING',
        'Rider capacity reservation is no longer available',
      );
    }

    const offerUpdate = await Offer.updateOne(
      {
        _id: offer._id,
        riderId: rider._id,
        status: 'PENDING',
        expiresAt: { $gt: now },
      },
      { $set: { status: 'ACCEPTED', respondedAt: now } },
      { session, runValidators: true },
    );
    if (offerUpdate.modifiedCount !== 1) {
      throw new DispatchError(409, 'OFFER_NO_LONGER_AVAILABLE', 'Offer is no longer available');
    }

    const orderUpdate = await Order.updateOne(
      {
        _id: order._id,
        status: 'READY',
        assignedRiderId: null,
        dispatchState: 'OFFER_PENDING',
        activeOfferId: offer._id,
      },
      {
        $set: {
          assignedRiderId: rider._id,
          dispatchState: 'ASSIGNED',
          activeOfferId: null,
        },
      },
      { session, runValidators: true },
    );
    if (orderUpdate.modifiedCount !== 1) {
      throw new DispatchError(409, 'ORDER_NO_LONGER_AVAILABLE', 'Order is no longer available');
    }
    await OutboxEvent.create(
      [
        {
          eventType: 'ORDER_STATUS_UPDATED',
          payload: {
            orderId: order._id,
            status: order.status,
            dispatchState: 'ASSIGNED',
            assignedRiderId: rider._id,
          },
        },
      ],
      { session },
    );
    return {
      offer_id: String(offer._id),
      order_id: String(order._id),
      status: 'ACCEPTED',
    };
  });
}

async function recoverPendingOfferTimeouts() {
  const cursor = Offer.find({ status: 'PENDING' })
    .sort({ expiresAt: 1 })
    .select('_id expiresAt timeoutAttempt')
    .lean()
    .limit(DISPATCH_RECOVERY_BATCH_SIZE)
    .cursor();
  let scheduled = 0;
  for await (const offer of cursor) {
    await enqueueOfferTimeout(offer);
    scheduled += 1;
  }
  return scheduled;
}

async function recoverReadyDispatchOrders() {
  const orders = await Order.find({
    status: 'READY',
    paymentStatus: 'PAID',
    dispatchState: 'READY',
    assignedRiderId: null,
    activeOfferId: null,
  })
    .sort({ createdAt: 1, _id: 1 })
    .limit(DISPATCH_RECOVERY_BATCH_SIZE)
    .select('_id')
    .lean();
  if (orders.length === 0) {
    return 0;
  }

  const orderIds = orders.map((order) => order._id);
  const [pendingOffers, pendingOutboxEvents] = await Promise.all([
    Offer.find({
      orderId: { $in: orderIds },
      status: 'PENDING',
    })
      .select('orderId')
      .lean(),
    OutboxEvent.find({
      eventType: 'ORDER_READY_FOR_DISPATCH',
      processedAt: null,
      'payload.orderId': { $in: orderIds },
    })
      .select('payload.orderId')
      .lean(),
  ]);
  const ordersWithPendingOffers = new Set(
    pendingOffers.map((offer) => String(offer.orderId)),
  );
  const ordersWithPendingOutbox = new Set(
    pendingOutboxEvents.map((event) => String(event.payload.orderId)),
  );

  let scheduled = 0;
  for (const order of orders) {
    const orderId = String(order._id);
    if (
      ordersWithPendingOffers.has(orderId) ||
      ordersWithPendingOutbox.has(orderId)
    ) {
      continue;
    }
    await enqueueRetryDispatch(orderId, 0, 0);
    scheduled += 1;
  }
  return scheduled;
}

async function processOutboxEvents({
  batchSize = OUTBOX_BATCH_SIZE,
  now = new Date(),
} = {}) {
  if (outboxRunning) {
    return { processed: 0, failed: 0, skippedInFlight: true };
  }
  outboxRunning = true;
  let processed = 0;
  let failed = 0;
  try {
    const events = await OutboxEvent.find({
      processedAt: null,
      attempts: { $lt: OUTBOX_MAX_ATTEMPTS },
      $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
    })
      .sort({ createdAt: 1 })
      .limit(Math.max(1, batchSize));

    for (const event of events) {
      const claimed = await OutboxEvent.findOneAndUpdate(
        {
          _id: event._id,
          processedAt: null,
          attempts: event.attempts,
        },
        {
          $set: {
            lastAttemptAt: now,
            nextAttemptAt: new Date(
              now.getTime() + outboxRetryDelayMs(event.attempts + 1),
            ),
          },
          $inc: { attempts: 1 },
        },
        { new: true },
      );
      if (!claimed) {
        continue;
      }

      try {
        if (claimed.eventType === 'ORDER_READY_FOR_DISPATCH') {
          await enqueueDispatch(claimed);
        } else if (claimed.eventType === 'ORDER_STATUS_UPDATED') {
          const tracking = require('../tracking/tracking.service');
          await tracking.publishOrderEvent(
            claimed.payload.orderId,
            'order.updated',
            {
              status: claimed.payload.status,
              dispatch_state: claimed.payload.dispatchState,
              assigned_rider_id: claimed.payload.assignedRiderId
                ? String(claimed.payload.assignedRiderId)
                : null,
            },
          );
        } else {
          throw new Error(`Unsupported outbox event type: ${claimed.eventType}`);
        }
        await OutboxEvent.updateOne(
          { _id: claimed._id, processedAt: null },
          {
            $set: {
              processedAt: new Date(),
              nextAttemptAt: null,
              lastError: null,
            },
          },
        );
        processed += 1;
      } catch (error) {
        failed += 1;
        await OutboxEvent.updateOne(
          { _id: claimed._id, processedAt: null },
          {
            $set: {
              lastError: error.message
                ? String(error.message).slice(0, 2000)
                : 'Queue publication failed',
            },
          },
        );
        console.error('Outbox publication failed', {
          eventId: String(claimed._id),
          eventType: claimed.eventType,
          attempt: claimed.attempts,
          terminal: claimed.attempts >= OUTBOX_MAX_ATTEMPTS,
        });
      }
    }
    return { processed, failed };
  } finally {
    outboxRunning = false;
  }
}

function startOutboxProcessor(
  intervalMs = Number(process.env.OUTBOX_POLL_MS || 1000),
) {
  if (outboxTimer) {
    return outboxTimer;
  }
  const poll = () => {
    processOutboxEvents().catch((error) => {
      console.error('Outbox processor failed', {
        code: error.code || 'OUTBOX_PROCESSOR_ERROR',
      });
    });
  };
  poll();
  outboxTimer = setInterval(poll, Math.max(100, intervalMs));
  outboxTimer.unref();
  return outboxTimer;
}

async function stopOutboxProcessor() {
  if (outboxTimer) {
    clearInterval(outboxTimer);
    outboxTimer = null;
  }
  while (outboxRunning) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function dispatchWorkerHandler(job) {
  console.log('Dispatch job started', {
    jobId: job.id,
    name: job.name,
    attempt: Number(job.attemptsMade || 0) + 1,
  });
  if (job.name === 'dispatch-order-ready' || job.name === 'retry-order-dispatch') {
    const orderId = job.data.orderId || job.data.payload?.orderId;
    return dispatchOrder({
      orderId,
      retryCount: job.data.retryCount || 0,
    });
  }
  if (job.name === 'offer-timeout') {
    return processOfferTimeout(job.data.offerId);
  }
  throw new Error(`Unsupported dispatch job: ${job.name}`);
}

module.exports = {
  OFFER_TTL_MS,
  RIDER_STALE_MS,
  MAX_DISPATCH_RETRIES,
  retryDelayMs,
  processOutboxEvents,
  startOutboxProcessor,
  stopOutboxProcessor,
  DispatchError,
  runTransaction,
  dispatchOrder,
  processOfferTimeout,
  getRiderOffers,
  acceptOffer,
  recoverPendingOfferTimeouts,
  recoverReadyDispatchOrders,
  dispatchWorkerHandler,
};
