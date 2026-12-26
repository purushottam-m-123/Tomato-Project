const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const Order = require('../models/Order');
const Rider = require('../models/Rider');
const RiderLocation = require('../models/RiderLocation');
const Offer = require('../models/Offer');
const offerRoutes = require('../src/modules/dispatch/offer.routes');
const dispatchService = require('../src/modules/dispatch/dispatch.service');
const {
  getDispatchQueue,
  closeDispatchQueue,
} = require('../src/queues/dispatch.queue');
const { generateToken } = require('../src/utils/generateToken');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const hasIntegrationServices =
  Boolean(process.env.MONGODB_URI) && Boolean(process.env.REDIS_URL);
const jwtSecret = 'dispatch-test-secret-with-at-least-32-bytes';

async function withOfferServer(callback) {
  const app = express();
  app.use('/api/riders', offerRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test(
  'dispatch engine handles selection, offers, expiry, races, retries, and recovery',
  { skip: !hasIntegrationServices, timeout: 180000 },
  async () => {
    const previousJwtSecret = process.env.JWT_SECRET;
    const ownedOrderIds = new Set();
    const ownedOfferIds = new Set();
    let queue;

    try {
      process.env.JWT_SECRET = jwtSecret;
      await connectReplicaSet('tomato_dispatch');
      await Promise.all([
        User.init(),
        Restaurant.init(),
        Order.init(),
        Rider.init(),
        RiderLocation.init(),
        Offer.init(),
      ]);
      queue = getDispatchQueue();
      await queue.waitUntilReady();

      const suffix = `${process.pid}-${Date.now()}`;
      const restaurantUser = await User.create({
        name: 'Dispatch Restaurant',
        email: `dispatch-restaurant-${suffix}@example.test`,
        password: 'hash',
        role: 'restaurant',
      });
      const restaurant = await Restaurant.create({
        userId: restaurantUser._id,
        name: 'Dispatch Test',
        address: '1 Test Road',
        location: { type: 'Point', coordinates: [75.8577, 22.7196] },
      });

      async function createRider({
        label,
        lng = 75.858,
        lat = 22.7196,
        capacity = 1,
        activeOrderCount = 0,
        reservedOfferCount = 0,
        isActive = true,
        lastSeenAt = new Date(),
      }) {
        const user = await User.create({
          name: label,
          email: `${label.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${suffix}@example.test`,
          password: 'hash',
          role: 'rider',
        });
        const rider = await Rider.create({
          userId: user._id,
          capacity,
          activeOrderCount,
          reservedOfferCount,
          isActive,
        });
        await RiderLocation.create({
          riderId: rider._id,
          location: { type: 'Point', coordinates: [lng, lat] },
          lastSeenAt,
        });
        return { user, rider };
      }

      async function createReadyOrder() {
        const customer = await User.create({
          name: 'Dispatch Customer',
          email: `dispatch-customer-${new mongoose.Types.ObjectId()}@example.test`,
          password: 'hash',
          role: 'customer',
        });
        const order = await Order.create({
          customerId: customer._id,
          restaurantId: restaurant._id,
          items: [{
            menuItemId: new mongoose.Types.ObjectId(),
            name: 'Dispatch meal',
            quantity: 1,
            unitPrice: 10,
          }],
          total: 10,
          status: 'READY',
          paymentStatus: 'PAID',
          dispatchState: 'READY',
        });
        ownedOrderIds.add(String(order._id));
        return order;
      }

      async function dispatchAndCapture(order, retryCount = 0) {
        const result = await dispatchService.dispatchOrder({
          orderId: String(order._id),
          retryCount,
        });
        if (result.offer) {
          ownedOfferIds.add(String(result.offer._id));
        }
        return result;
      }

      // Nearest rider selection skips full, offline, and inactive riders.
      const center = { lat: 22.7196, lng: 75.8577 };
      const full = await createRider({
        label: 'Full Rider',
        lng: center.lng + 0.00001,
        capacity: 1,
        activeOrderCount: 1,
      });
      const offline = await createRider({
        label: 'Offline Rider',
        lng: center.lng + 0.00002,
        lastSeenAt: new Date(Date.now() - 61 * 1000),
      });
      const inactive = await createRider({
        label: 'Inactive Rider',
        lng: center.lng + 0.00003,
        isActive: false,
      });
      const nearest = await createRider({
        label: 'Nearest Rider',
        lng: center.lng + 0.00005,
      });
      const farther = await createRider({
        label: 'Farther Rider',
        lng: center.lng + 0.0002,
      });

      const selectionOrder = await createReadyOrder();
      const selected = await dispatchAndCapture(selectionOrder);
      assert.equal(String(selected.offer.riderId), String(nearest.rider._id));
      assert.ok(selected.offer.expiresAt > selected.offer.createdAt);
      assert.ok(selected.offer.expiresAt.getTime() - Date.now() <= dispatchService.OFFER_TTL_MS);
      assert.equal((await Rider.findById(full.rider._id)).reservedOfferCount, 0);
      assert.equal((await Rider.findById(offline.rider._id)).reservedOfferCount, 0);
      assert.equal((await Rider.findById(inactive.rider._id)).reservedOfferCount, 0);
      await Rider.updateOne({ _id: farther.rider._id }, { $set: { isActive: false } });

      const queueJob = await queue.getJob(`offer-timeout-${selected.offer._id}-0`);
      assert.ok(queueJob, 'offer timeout job is scheduled in Redis');
      assert.ok(queueJob.opts.delay >= 0);

      // The exact GET shape and authenticated offer acceptance contract.
      const token = generateToken(nearest.user);
      await withOfferServer(async (baseUrl) => {
        const listResponse = await fetch(
          `${baseUrl}/api/riders/${nearest.rider._id}/offers`,
          { headers: { authorization: `Bearer ${token}` } },
        );
        assert.equal(listResponse.status, 200);
        assert.deepEqual(await listResponse.json(), {
          offers: [{
            offer_id: String(selected.offer._id),
            order_id: String(selectionOrder._id),
          }],
        });

        const accepted = await fetch(
          `${baseUrl}/api/riders/${nearest.rider._id}/offers/${selected.offer._id}/accept`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
          },
        );
        assert.equal(accepted.status, 200);
        const acceptedOrder = await Order.findById(selectionOrder._id);
        assert.equal(String(acceptedOrder.assignedRiderId), String(nearest.rider._id));
        assert.equal(acceptedOrder.dispatchState, 'ASSIGNED');
        const acceptedRider = await Rider.findById(nearest.rider._id);
        assert.equal(acceptedRider.reservedOfferCount, 0);
        assert.equal(acceptedRider.activeOrderCount, 1);

        const secondAccept = await fetch(
          `${baseUrl}/api/riders/${nearest.rider._id}/offers/${selected.offer._id}/accept`,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
          },
        );
        assert.equal(secondAccept.status, 409);
      });

      // The API rejects late acceptance independently of the delayed queue timer.
      const lateRider = await createRider({ label: 'Late Rider', lng: center.lng + 0.0001 });
      const lateOrder = await createReadyOrder();
      const lateDispatch = await dispatchAndCapture(lateOrder);
      await assert.rejects(
        dispatchService.acceptOffer({
          riderId: String(lateRider.rider._id),
          userId: String(lateRider.user._id),
          offerId: String(lateDispatch.offer._id),
          now: new Date(lateDispatch.offer.expiresAt.getTime() + 1),
        }),
        { code: 'OFFER_EXPIRED' },
      );

      // Expiration releases one reservation and repeated timeout delivery is idempotent.
      const timeoutRider = await createRider({ label: 'Timeout Rider', lng: center.lng + 0.00015 });
      const timeoutOrder = await createReadyOrder();
      const timeoutDispatch = await dispatchAndCapture(timeoutOrder);
      const expiryTime = new Date(timeoutDispatch.offer.expiresAt.getTime() + 1);
      const timeoutResult = await dispatchService.processOfferTimeout(
        String(timeoutDispatch.offer._id),
        expiryTime,
      );
      assert.equal(timeoutResult.expired, true);
      await dispatchService.processOfferTimeout(
        String(timeoutDispatch.offer._id),
        expiryTime,
      );
      assert.equal((await Rider.findById(timeoutRider.rider._id)).reservedOfferCount, 0);
      assert.equal((await Offer.findById(timeoutDispatch.offer._id)).status, 'EXPIRED');
      assert.equal((await Order.findById(timeoutOrder._id)).dispatchState, 'RETRY_WAIT');
      await Rider.updateOne({ _id: timeoutRider.rider._id }, { $set: { isActive: false } });

      // Concurrent acceptance cannot assign the same order more than once.
      const raceRider = await createRider({ label: 'Race Rider', lng: center.lng + 0.00025 });
      const raceOrder = await createReadyOrder();
      const raceDispatch = await dispatchAndCapture(raceOrder);
      const competingRider = await createRider({
        label: 'Competing Accept Rider',
        lng: center.lng + 0.00026,
      });
      const raceResults = await Promise.allSettled([
        dispatchService.acceptOffer({
          riderId: String(raceRider.rider._id),
          userId: String(raceRider.user._id),
          offerId: String(raceDispatch.offer._id),
        }),
        dispatchService.acceptOffer({
          riderId: String(raceRider.rider._id),
          userId: String(raceRider.user._id),
          offerId: String(raceDispatch.offer._id),
        }),
        dispatchService.acceptOffer({
          riderId: String(competingRider.rider._id),
          userId: String(competingRider.user._id),
          offerId: String(raceDispatch.offer._id),
        }),
      ]);
      assert.equal(raceResults.filter((result) => result.status === 'fulfilled').length, 1);
      assert.equal(raceResults.filter((result) => result.status === 'rejected').length, 2);
      assert.equal((await Order.findById(raceOrder._id)).dispatchState, 'ASSIGNED');
      assert.equal((await Rider.findById(raceRider.rider._id)).activeOrderCount, 1);
      await Rider.updateOne({ _id: raceRider.rider._id }, { $set: { isActive: false } });

      // Simultaneous dispatch jobs on one order create only one live offer.
      const duplicateRider = await createRider({
        label: 'Duplicate Dispatch Rider',
        lng: center.lng + 0.0003,
      });
      const duplicateOrder = await createReadyOrder();
      const duplicateDispatches = await Promise.all([
        dispatchAndCapture(duplicateOrder),
        dispatchAndCapture(duplicateOrder),
      ]);
      assert.equal(
        await Offer.countDocuments({ orderId: duplicateOrder._id, status: 'PENDING' }),
        1,
      );
      assert.equal(
        (await Rider.findById(duplicateRider.rider._id)).reservedOfferCount,
        1,
      );
      assert.ok(duplicateDispatches.some((result) => result.offer));

      // Two ready orders contending for one slot cannot overbook the rider.
      const contestedRider = await createRider({
        label: 'Contested Rider',
        lng: center.lng + 0.00035,
      });
      const contestedOrders = [await createReadyOrder(), await createReadyOrder()];
      await Promise.all(contestedOrders.map((order) => dispatchAndCapture(order)));
      assert.equal(
        await Offer.countDocuments({
          riderId: contestedRider.rider._id,
          status: 'PENDING',
        }),
        1,
      );
      assert.equal((await Rider.findById(contestedRider.rider._id)).reservedOfferCount, 1);
      assert.equal(
        await Order.countDocuments({
          _id: { $in: contestedOrders.map((order) => order._id) },
          dispatchState: 'RETRY_WAIT',
        }),
        1,
      );

      // Reprocessing an initial job recovers timeout scheduling after a worker crash.
      const recoveryRider = await createRider({
        label: 'Recovery Rider',
        lng: center.lng + 0.0004,
      });
      const recoveryOrder = await createReadyOrder();
      const outboxId = new mongoose.Types.ObjectId().toString();
      const job = {
        id: `dispatch-${outboxId}`,
        name: 'dispatch-order-ready',
        attemptsMade: 0,
        data: {
          outboxEventId: outboxId,
          eventType: 'ORDER_READY_FOR_DISPATCH',
          payload: { orderId: String(recoveryOrder._id) },
        },
      };
      await dispatchService.dispatchWorkerHandler(job);
      const recoveryOffer = await Offer.findOne({ orderId: recoveryOrder._id });
      ownedOfferIds.add(String(recoveryOffer._id));
      await dispatchService.dispatchWorkerHandler(job);
      assert.equal(
        await Offer.countDocuments({ orderId: recoveryOrder._id, status: 'PENDING' }),
        1,
      );
      assert.ok(await queue.getJob(`offer-timeout-${recoveryOffer._id}-0`));
      assert.equal((await Rider.findById(recoveryRider.rider._id)).reservedOfferCount, 1);

      // No eligible riders transitions to a delayed, bounded retry state.
      const noRiderOrder = await createReadyOrder();
      const noRider = await dispatchAndCapture(noRiderOrder);
      assert.equal(noRider.kind, 'retry');
      assert.equal((await Order.findById(noRiderOrder._id)).dispatchState, 'RETRY_WAIT');
      assert.ok(
        await queue.getJob(
          `dispatch-retry-${noRiderOrder._id}-1`,
        ),
      );
    } finally {
      if (queue) {
        const jobs = await queue.getJobs(
          ['waiting', 'delayed', 'active', 'completed', 'failed', 'waiting-children'],
          0,
          -1,
        );
        const ownIds = new Set([...ownedOfferIds, ...ownedOrderIds]);
        for (const job of jobs) {
          const offerId = job.data?.offerId;
          const orderId =
            job.data?.orderId ||
            job.data?.payload?.orderId ||
            job.data?.payload?.order_id;
          if (
            ownIds.has(String(offerId)) ||
            ownIds.has(String(orderId)) ||
            [...ownedOfferIds].some((id) => String(job.id).startsWith(`offer-timeout-${id}-`))
          ) {
            await job.remove();
          }
        }
      }
      await closeTestDatabase();
      await closeDispatchQueue();
      if (previousJwtSecret === undefined) {
        delete process.env.JWT_SECRET;
      } else {
        process.env.JWT_SECRET = previousJwtSecret;
      }
    }
  },
);
