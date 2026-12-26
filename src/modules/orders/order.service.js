const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const Order = require('../../../models/Order');
const Restaurant = require('../../../models/Restaurant');
const Rider = require('../../../models/Rider');
const Idempotency = require('../../../models/Idempotency');
const OrderEvent = require('../../../models/OrderEvent');
const OutboxEvent = require('../../../models/OutboxEvent');
const Offer = require('../../../models/Offer');

const transitions = {
  PLACED: new Set(['ACCEPTED', 'CANCELLED']),
  ACCEPTED: new Set(['READY', 'CANCELLED']),
  READY: new Set(['PICKED_UP', 'CANCELLED']),
  PICKED_UP: new Set(['DELIVERED']),
  DELIVERED: new Set(),
  CANCELLED: new Set(),
};

class OrderError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'OrderError';
    this.status = status;
    this.code = code;
  }
}

function hashRequest(payload) {
  const canonicalPayload = {
    restaurantId: String(payload.restaurantId),
    items: payload.items.map(({ menuItemId, quantity }) => ({
      menuItemId: String(menuItemId),
      quantity,
    })),
    ...(payload.deliveryLocation
      ? {
          deliveryLocation: {
            lat: payload.deliveryLocation.lat,
            lng: payload.deliveryLocation.lng,
          },
        }
      : {}),
  };
  return createHash('sha256')
    .update(JSON.stringify(canonicalPayload))
    .digest('hex');
}

function orderResponse(order) {
  const response =
    typeof order.toObject === 'function' ? order.toObject() : { ...order };
  const orderId = response._id ?? response.id;
  return {
    ...response,
    ...(orderId === undefined || orderId === null
      ? {}
      : { id: String(orderId) }),
  };
}

async function findExistingIdempotentOrder(customerId, key, requestHash) {
  const record = await Idempotency.findOne({ customerId, key });
  if (!record) {
    return null;
  }
  if (record.requestHash !== requestHash) {
    throw new OrderError(
      409,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used with a different request',
    );
  }

  const order = await Order.findById(record.orderId);
  if (!order) {
    throw new OrderError(
      409,
      'IDEMPOTENCY_ORDER_MISSING',
      'The original order for this Idempotency-Key is unavailable',
    );
  }
  return order;
}

async function createOrder({
  customerId,
  idempotencyKey,
  restaurantId,
  items,
  deliveryLocation,
}) {
  const requestHash = hashRequest({ restaurantId, items, deliveryLocation });
  const session = await Order.db.startSession();
  let createdOrder;
  let replayed = false;

  try {
    await session.withTransaction(async () => {
      const existing = await Idempotency.findOne({
        customerId,
        key: idempotencyKey,
      }).session(session);

      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new OrderError(
            409,
            'IDEMPOTENCY_KEY_REUSED',
            'This Idempotency-Key was already used with a different request',
          );
        }
        createdOrder = await Order.findById(existing.orderId).session(session);
        if (!createdOrder) {
          throw new OrderError(
            409,
            'IDEMPOTENCY_ORDER_MISSING',
            'The original order for this Idempotency-Key is unavailable',
          );
        }
        replayed = true;
        return;
      }

      const restaurant = await Restaurant.findOne({
        _id: restaurantId,
        isActive: true,
      }).session(session);
      if (!restaurant) {
        throw new OrderError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant was not found or is inactive');
      }

      const snapshots = items.map(({ menuItemId, quantity }) => {
        const menuItem = restaurant.menuItems.id(menuItemId);
        if (!menuItem || !menuItem.isAvailable) {
          throw new OrderError(
            400,
            'MENU_ITEM_UNAVAILABLE',
            `Menu item ${menuItemId} is unavailable`,
          );
        }
        const unitPriceCents = Math.round(menuItem.price * 100);
        return {
          menuItemId: menuItem._id,
          name: menuItem.name,
          quantity,
          unitPrice: unitPriceCents / 100,
          lineTotalCents: unitPriceCents * quantity,
        };
      });
      const totalCents = snapshots.reduce((sum, item) => sum + item.lineTotalCents, 0);
      const orderItems = snapshots.map(({ lineTotalCents, ...item }) => item);
      const [order] = await Order.create(
        [
          {
            customerId,
            restaurantId: restaurant._id,
            items: orderItems,
            total: totalCents / 100,
            ...(deliveryLocation
              ? {
                  deliveryLocation: {
                    type: 'Point',
                    coordinates: [deliveryLocation.lng, deliveryLocation.lat],
                  },
                }
              : {}),
            status: 'PLACED',
            paymentStatus: 'PENDING',
            assignedRiderId: null,
            dispatchState: 'NOT_READY',
            activeOfferId: null,
          },
        ],
        { session },
      );
      await OrderEvent.create(
        [
          {
            orderId: order._id,
            actorId: customerId,
            fromStatus: 'NEW',
            toStatus: 'PLACED',
          },
        ],
        { session },
      );
      await Idempotency.create(
        [
          {
            customerId,
            key: idempotencyKey,
            requestHash,
            orderId: order._id,
          },
        ],
        { session },
      );
      createdOrder = order;
    });

    return { order: orderResponse(createdOrder), replayed };
  } catch (error) {
    if (error.code === 11000) {
      const existing = await findExistingIdempotentOrder(
        customerId,
        idempotencyKey,
        requestHash,
      );
      if (existing) {
        return { order: orderResponse(existing), replayed: true };
      }
    }
    throw error;
  } finally {
    await session.endSession();
  }
}

async function canReadOrder(order, actor) {
  if (actor.role === 'admin') {
    return true;
  }
  if (actor.role === 'customer') {
    return order.customerId.toString() === actor.userId;
  }
  if (actor.role === 'restaurant') {
    const restaurant = await Restaurant.findOne({
      _id: order.restaurantId,
      userId: actor.userId,
    });
    return Boolean(restaurant);
  }
  if (actor.role === 'rider') {
    const rider = await Rider.findOne({ userId: actor.userId });
    return Boolean(rider && order.assignedRiderId?.toString() === rider._id.toString());
  }
  return false;
}

async function getOrder({ orderId, actor }) {
  const order = await Order.findById(orderId);
  if (!order) {
    throw new OrderError(404, 'ORDER_NOT_FOUND', 'Order was not found');
  }
  if (!(await canReadOrder(order, actor))) {
    throw new OrderError(403, 'FORBIDDEN', 'You do not have access to this order');
  }
  return orderResponse(order);
}

async function authorizeStatusChange(order, actor, nextStatus, session) {
  if (actor.role === 'admin') {
    return;
  }
  if (actor.role === 'customer') {
    if (
      nextStatus === 'CANCELLED' &&
      order.status === 'PLACED' &&
      order.customerId.toString() === actor.userId
    ) {
      return;
    }
  }
  if (actor.role === 'restaurant') {
    const restaurant = await Restaurant.findOne({
      _id: order.restaurantId,
      userId: actor.userId,
    }).session(session);
    if (
      restaurant &&
      ['ACCEPTED', 'READY', 'CANCELLED'].includes(nextStatus) &&
      ['PLACED', 'ACCEPTED', 'READY'].includes(order.status)
    ) {
      return;
    }
  }
  if (actor.role === 'rider' && ['PICKED_UP', 'DELIVERED'].includes(nextStatus)) {
    const rider = await Rider.findOne({ userId: actor.userId }).session(session);
    if (rider && order.assignedRiderId?.toString() === rider._id.toString()) {
      return;
    }
  }
  throw new OrderError(403, 'FORBIDDEN', 'You are not allowed to perform this order update');
}

async function updateOrderStatus({ orderId, nextStatus, actor }) {
  const session = await Order.db.startSession();
  let updatedOrder;

  try {
    await session.withTransaction(async () => {
      const current = await Order.findById(orderId).session(session);
      if (!current) {
        throw new OrderError(404, 'ORDER_NOT_FOUND', 'Order was not found');
      }

      await authorizeStatusChange(current, actor, nextStatus, session);

      if (!transitions[current.status]?.has(nextStatus)) {
        throw new OrderError(
          409,
          'INVALID_ORDER_TRANSITION',
          `Order cannot transition from ${current.status} to ${nextStatus}`,
        );
      }
      if (nextStatus === 'ACCEPTED' && current.paymentStatus !== 'PAID') {
        throw new OrderError(
          409,
          'PAYMENT_REQUIRED',
          'Order cannot be accepted until payment is paid',
        );
      }

      const update = { status: nextStatus };
      if (nextStatus === 'READY') {
        update.dispatchState = current.assignedRiderId ? 'ASSIGNED' : 'READY';
      } else if (nextStatus === 'CANCELLED') {
        update.dispatchState = 'CLOSED';
        update.activeOfferId = null;
      }

      updatedOrder = await Order.findOneAndUpdate(
        {
          _id: current._id,
          status: current.status,
          paymentStatus: current.paymentStatus,
        },
        { $set: update },
        { new: true, runValidators: true, session },
      );
      if (!updatedOrder) {
        throw new OrderError(
          409,
          'ORDER_STATUS_CONFLICT',
          'Order status changed while this request was being processed',
        );
      }

      if (nextStatus === 'CANCELLED' && current.activeOfferId) {
        const expiredOffer = await Offer.findOneAndUpdate(
          { _id: current.activeOfferId, status: 'PENDING' },
          { $set: { status: 'EXPIRED', respondedAt: new Date() } },
          { new: true, session, runValidators: true },
        );
        if (expiredOffer) {
          const released = await Rider.updateOne(
            { _id: expiredOffer.riderId, reservedOfferCount: { $gte: 1 } },
            { $inc: { reservedOfferCount: -1 } },
            { session, runValidators: true },
          );
          if (released.modifiedCount !== 1) {
            throw new OrderError(
              409,
              'RIDER_RESERVATION_CONFLICT',
              'The pending rider reservation could not be released',
            );
          }
        }
      }

      if (
        ['CANCELLED', 'DELIVERED'].includes(nextStatus) &&
        current.assignedRiderId
      ) {
        const released = await Rider.updateOne(
          {
            _id: current.assignedRiderId,
            activeOrderCount: { $gte: 1 },
          },
          { $inc: { activeOrderCount: -1 } },
          { session, runValidators: true },
        );
        if (released.modifiedCount !== 1) {
          throw new OrderError(
            409,
            'RIDER_CAPACITY_CONFLICT',
            'The active rider assignment could not be released',
          );
        }
      }

      await OrderEvent.create(
        [
          {
            orderId: current._id,
            actorId: actor.userId,
            fromStatus: current.status,
            toStatus: nextStatus,
          },
        ],
        { session },
      );

      await OutboxEvent.create(
        [
          {
            eventType: 'ORDER_STATUS_UPDATED',
            payload: {
              orderId: current._id,
              status: updatedOrder.status,
              dispatchState: updatedOrder.dispatchState,
              assignedRiderId: updatedOrder.assignedRiderId,
            },
          },
        ],
        { session },
      );

      if (nextStatus === 'READY') {
        await OutboxEvent.create(
          [
            {
              eventType: 'ORDER_READY_FOR_DISPATCH',
              payload: {
                orderId: current._id,
                restaurantId: current.restaurantId,
              },
            },
          ],
          { session },
        );
      }
    });

    return orderResponse(updatedOrder);
  } finally {
    await session.endSession();
  }
}

module.exports = {
  OrderError,
  createOrder,
  getOrder,
  hashRequest,
  orderResponse,
  updateOrderStatus,
};
