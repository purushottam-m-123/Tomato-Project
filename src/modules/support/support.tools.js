const mongoose = require('mongoose');
const { z } = require('zod');
const Order = require('../../../models/Order');
const OrderEvent = require('../../../models/OrderEvent');
const Payment = require('../../../models/Payment');
const Offer = require('../../../models/Offer');
const RiderLocation = require('../../../models/RiderLocation');
const calculateETA = require('../../utils/calculateETA');

const RIDER_LOCATION_STALE_MS = 60 * 1000;
const orderIdSchema = z.string().regex(/^[a-f\d]{24}$/i);
const toolArgsSchema = z.object({ order_id: orderIdSchema }).strict();
const delayReasons = [
  'RESTAURANT_PREPARATION_DELAY',
  'NO_RIDER_AVAILABLE',
  'RIDER_DELAY',
  'PAYMENT_DELAY',
  'LOCATION_UPDATE_MISSING',
  'UNKNOWN',
];

const customerToolDefinitions = [
  {
    type: 'function',
    name: 'get_order_status',
    description: 'Read the authenticated customer’s current order status from MongoDB.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: 'function',
    name: 'get_rider_location',
    description: 'Read a fresh location for the rider assigned to the customer’s order.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: 'function',
    name: 'calculate_eta',
    description: 'Calculate an ETA from current rider and stored delivery coordinates.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: 'function',
    name: 'get_delay_reason',
    description: 'Read a delay classification based on stored order, payment, dispatch, and location records.',
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
      required: ['order_id'],
      additionalProperties: false,
    },
    strict: true,
  },
];

const classifyDelayToolDefinition = {
  type: 'function',
  name: 'classify_delay_reason',
  description: 'Admin-only inspection of a delay classification and its database evidence.',
  parameters: {
    type: 'object',
    properties: { order_id: { type: 'string', pattern: '^[a-fA-F0-9]{24}$' } },
    required: ['order_id'],
    additionalProperties: false,
  },
  strict: true,
};

class SupportToolError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SupportToolError';
    this.status = status;
    this.code = code;
  }
}

function delayThresholdMinutes(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new TypeError(`${name} must be a nonnegative number`);
  }
  return parsed;
}

async function findOwnedOrder(orderId, customerId) {
  if (!mongoose.isValidObjectId(orderId)) {
    return null;
  }
  return Order.findOne({ _id: orderId, customerId }).lean();
}

async function getOrderStatus({ orderId, customerId }) {
  const order = await findOwnedOrder(orderId, customerId);
  if (!order) {
    return { available: false, reason: 'ORDER_NOT_FOUND' };
  }
  return {
    available: true,
    order_id: String(order._id),
    status: order.status,
    payment_status: order.paymentStatus,
    dispatch_state: order.dispatchState,
    rider_assigned: Boolean(order.assignedRiderId),
  };
}

async function findFreshRiderLocation(order, now = new Date()) {
  if (!order.assignedRiderId) {
    return null;
  }
  return RiderLocation.findOne({
    riderId: order.assignedRiderId,
    lastSeenAt: { $gte: new Date(now.getTime() - RIDER_LOCATION_STALE_MS) },
  }).lean();
}

async function getRiderLocation({ orderId, customerId, now = new Date() }) {
  const order = await findOwnedOrder(orderId, customerId);
  if (!order) {
    return { available: false, reason: 'ORDER_NOT_FOUND' };
  }
  if (!order.assignedRiderId) {
    return { available: false, reason: 'NO_RIDER_ASSIGNED' };
  }
  const location = await findFreshRiderLocation(order, now);
  if (!location) {
    return { available: false, reason: 'LOCATION_UPDATE_MISSING' };
  }
  const [lng, lat] = location.location.coordinates;
  return {
    available: true,
    lat,
    lng,
    last_seen_at: location.lastSeenAt,
  };
}

async function calculateOrderEta({ orderId, customerId, now = new Date() }) {
  const order = await findOwnedOrder(orderId, customerId);
  if (!order) {
    return { available: false, reason: 'ORDER_NOT_FOUND' };
  }
  if (!order.assignedRiderId) {
    return { available: false, reason: 'NO_RIDER_ASSIGNED' };
  }
  if (!order.deliveryLocation) {
    return { available: false, reason: 'DELIVERY_DESTINATION_MISSING' };
  }
  const location = await findFreshRiderLocation(order, now);
  if (!location) {
    return { available: false, reason: 'LOCATION_UPDATE_MISSING' };
  }
  const etaMinutes = calculateETA(location.location, order.deliveryLocation);
  if (etaMinutes === null) {
    return { available: false, reason: 'COORDINATES_UNAVAILABLE' };
  }
  return { available: true, eta_minutes: etaMinutes };
}

function statusEvent(events, status) {
  return events.find((event) => event.toStatus === status)?.createdAt || null;
}

function elapsedMinutes(start, end) {
  return start ? Math.max(0, (end.getTime() - start.getTime()) / 60000) : null;
}

async function classifyOrderDelay(order, now = new Date()) {
  const [events, payments, offers, location] = await Promise.all([
    OrderEvent.find({ orderId: order._id }).sort({ createdAt: 1 }).lean(),
    Payment.find({ orderId: order._id }).sort({ createdAt: -1 }).lean(),
    Offer.find({ orderId: order._id }).sort({ createdAt: 1 }).lean(),
    order.assignedRiderId
      ? RiderLocation.findOne({ riderId: order.assignedRiderId }).lean()
      : Promise.resolve(null),
  ]);
  const payment = payments[0];
  const paymentStatus = payment?.status || order.paymentStatus;
  const acceptedAt = statusEvent(events, 'ACCEPTED');
  const readyAt = statusEvent(events, 'READY');
  const pickedUpAt = statusEvent(events, 'PICKED_UP');
  const deliveredAt = statusEvent(events, 'DELIVERED');
  const paymentAgeMinutes = elapsedMinutes(
    payment?.createdAt || order.createdAt,
    now,
  );
  const preparationMinutes =
    acceptedAt && readyAt
      ? elapsedMinutes(acceptedAt, readyAt)
      : acceptedAt
        ? elapsedMinutes(acceptedAt, now)
        : null;
  const deliveryMinutes =
    pickedUpAt && deliveredAt
      ? elapsedMinutes(pickedUpAt, deliveredAt)
      : pickedUpAt
        ? elapsedMinutes(pickedUpAt, now)
        : null;
  const locationAgeSeconds = location
    ? Math.max(0, (now.getTime() - location.lastSeenAt.getTime()) / 1000)
    : null;
  const activeOrder = !['DELIVERED', 'CANCELLED'].includes(order.status);

  let reason = 'UNKNOWN';
  if (
    activeOrder &&
    paymentStatus !== 'SUCCEEDED' &&
    paymentStatus !== 'PAID' &&
    (paymentStatus === 'FAILED' ||
      paymentAgeMinutes >=
        delayThresholdMinutes('SUPPORT_PAYMENT_DELAY_MINUTES', 5))
  ) {
    reason = 'PAYMENT_DELAY';
  } else if (
    activeOrder &&
    !order.assignedRiderId &&
    (['RETRY_WAIT', 'NO_RIDER_AVAILABLE'].includes(order.dispatchState) ||
      (order.status === 'READY' && offers.some((offer) => offer.status === 'EXPIRED')))
  ) {
    reason = 'NO_RIDER_AVAILABLE';
  } else if (
    activeOrder &&
    preparationMinutes !== null &&
    preparationMinutes >=
      delayThresholdMinutes('SUPPORT_PREPARATION_DELAY_MINUTES', 20)
  ) {
    reason = 'RESTAURANT_PREPARATION_DELAY';
  } else if (
    activeOrder &&
    order.assignedRiderId &&
    (!location ||
      locationAgeSeconds >=
        delayThresholdMinutes('SUPPORT_LOCATION_STALE_SECONDS', 60))
  ) {
    reason = 'LOCATION_UPDATE_MISSING';
  } else if (
    deliveryMinutes !== null &&
    deliveryMinutes >= delayThresholdMinutes('SUPPORT_RIDER_DELAY_MINUTES', 30)
  ) {
    reason = 'RIDER_DELAY';
  }

  return {
    reason,
    evidence: {
      order_status: order.status,
      payment_status: paymentStatus,
      dispatch_state: order.dispatchState,
      offer_count: offers.length,
      expired_offer_count: offers.filter((offer) => offer.status === 'EXPIRED').length,
      preparation_minutes:
        preparationMinutes === null ? null : Math.round(preparationMinutes),
      rider_delivery_minutes:
        deliveryMinutes === null ? null : Math.round(deliveryMinutes),
      location_age_seconds:
        locationAgeSeconds === null ? null : Math.round(locationAgeSeconds),
      event_timestamps: {
        accepted_at: acceptedAt,
        ready_at: readyAt,
        picked_up_at: pickedUpAt,
        delivered_at: deliveredAt,
      },
    },
  };
}

async function getDelayReason({ orderId, customerId, now = new Date() }) {
  const order = await findOwnedOrder(orderId, customerId);
  if (!order) {
    return { available: false, reason: 'ORDER_NOT_FOUND' };
  }
  const classification = await classifyOrderDelay(order, now);
  return {
    available: true,
    reason: classification.reason,
    evidence: classification.evidence,
  };
}

async function classifyDelayReason({ orderId, actorRole, now = new Date() }) {
  if (actorRole !== 'admin') {
    throw new SupportToolError(
      403,
      'FORBIDDEN',
      'Only administrators can inspect delay classification evidence',
    );
  }
  if (!mongoose.isValidObjectId(orderId)) {
    return { available: false, reason: 'ORDER_NOT_FOUND' };
  }
  const order = await Order.findById(orderId).lean();
  if (!order) {
    return { available: false, reason: 'ORDER_NOT_FOUND' };
  }
  return {
    available: true,
    order_id: String(order._id),
    ...(await classifyOrderDelay(order, now)),
  };
}

const customerToolHandlers = {
  get_order_status: getOrderStatus,
  get_rider_location: getRiderLocation,
  calculate_eta: calculateOrderEta,
  get_delay_reason: getDelayReason,
};

async function executeSupportTool(name, rawArguments, context) {
  if (name === 'classify_delay_reason') {
    const parsed = toolArgsSchema.safeParse(rawArguments);
    if (!parsed.success) {
      throw new SupportToolError(400, 'INVALID_TOOL_ARGUMENTS', 'Tool arguments are invalid');
    }
    return classifyDelayReason({
      orderId: parsed.data.order_id,
      actorRole: context.actorRole,
    });
  }

  const handler = customerToolHandlers[name];
  if (!handler) {
    throw new SupportToolError(400, 'TOOL_NOT_ALLOWED', 'Requested support tool is not allowed');
  }
  const parsed = toolArgsSchema.safeParse(rawArguments);
  if (!parsed.success) {
    throw new SupportToolError(400, 'INVALID_TOOL_ARGUMENTS', 'Tool arguments are invalid');
  }
  return handler({
    orderId: parsed.data.order_id,
    customerId: context.customerId,
  });
}

module.exports = {
  RIDER_LOCATION_STALE_MS,
  delayReasons,
  customerToolDefinitions,
  classifyDelayToolDefinition,
  SupportToolError,
  findOwnedOrder,
  getOrderStatus,
  getRiderLocation,
  calculateOrderEta,
  getDelayReason,
  classifyDelayReason,
  classifyOrderDelay,
  executeSupportTool,
};
