const mongoose = require('mongoose');
const Order = require('../../../models/Order');
const RiderLocation = require('../../../models/RiderLocation');
const { createRedisConnection, connectRedis } = require('../../config/redis');
const calculateETA = require('../../utils/calculateETA');

const ORDER_CHANNEL_PREFIX = 'tomato:order:';
const HEARTBEAT_INTERVAL_MS = 25000;
const RIDER_LOCATION_STALE_MS = 60 * 1000;

let publisher;
let subscriber;
const channelListeners = new Map();

class TrackingUnavailableError extends Error {
  constructor() {
    super('Live tracking is temporarily unavailable');
    this.name = 'TrackingUnavailableError';
    this.status = 503;
    this.code = 'TRACKING_UNAVAILABLE';
  }
}

function orderChannel(orderId) {
  return `${ORDER_CHANNEL_PREFIX}${String(orderId)}`;
}

async function getPublisher() {
  if (!publisher) {
    publisher = createRedisConnection();
    try {
      await connectRedis(publisher);
    } catch (error) {
      publisher = null;
      throw new TrackingUnavailableError();
    }
  }
  return publisher;
}

async function getSubscriber() {
  if (!subscriber) {
    subscriber = createRedisConnection();
    subscriber.on('message', (channel, rawMessage) => {
      const listeners = channelListeners.get(channel);
      if (!listeners) {
        return;
      }
      let message;
      try {
        message = JSON.parse(rawMessage);
      } catch {
        console.error('Invalid tracking Pub/Sub message', {
          channel,
          code: 'INVALID_TRACKING_MESSAGE',
        });
        return;
      }
      for (const listener of listeners) {
        try {
          listener(message);
        } catch (error) {
          console.error('Tracking event listener failed', {
            code: error.code || 'TRACKING_LISTENER_FAILED',
          });
        }
      }
    });
    try {
      await connectRedis(subscriber);
    } catch (error) {
      subscriber = null;
      throw new TrackingUnavailableError();
    }
  }
  return subscriber;
}

async function publishOrderEvent(orderId, event, data) {
  if (!mongoose.isValidObjectId(orderId)) {
    throw new TypeError('A valid order ID is required to publish a tracking event');
  }
  if (!['order.updated', 'rider.location', 'order.eta'].includes(event)) {
    throw new TypeError('Unsupported tracking event');
  }
  const client = await getPublisher();
  return client.publish(
    orderChannel(orderId),
    JSON.stringify({ event, data }),
  );
}

async function publishRiderLocation({
  orderId,
  location,
  destinationLocation,
}) {
  const coordinates = location?.coordinates;
  if (!Array.isArray(coordinates) || coordinates.length !== 2) {
    return false;
  }
  const lng = Number(coordinates[0]);
  const lat = Number(coordinates[1]);
  await publishOrderEvent(orderId, 'rider.location', { lat, lng });

  if (destinationLocation) {
    const etaMinutes = calculateETA(location, destinationLocation);
    if (etaMinutes !== null) {
      await publishOrderEvent(orderId, 'order.eta', {
        eta_minutes: etaMinutes,
      });
    }
  }
  return true;
}

async function subscribeToOrder(orderId, listener) {
  const channel = orderChannel(orderId);
  const client = await getSubscriber();
  let listeners = channelListeners.get(channel);
  if (!listeners) {
    listeners = new Set();
    channelListeners.set(channel, listeners);
    try {
      await client.subscribe(channel);
    } catch (error) {
      channelListeners.delete(channel);
      throw new TrackingUnavailableError();
    }
  }
  listeners.add(listener);

  let subscribed = true;
  return async function unsubscribe() {
    if (!subscribed) {
      return;
    }
    subscribed = false;
    const currentListeners = channelListeners.get(channel);
    if (!currentListeners) {
      return;
    }
    currentListeners.delete(listener);
    if (currentListeners.size === 0) {
      channelListeners.delete(channel);
      await client.unsubscribe(channel);
    }
  };
}

function writeEvent(res, event, data) {
  if (res.destroyed || res.writableEnded) {
    return false;
  }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  return true;
}

function currentCoordinates(location) {
  if (!location?.coordinates || location.coordinates.length !== 2) {
    return null;
  }
  return {
    lng: Number(location.coordinates[0]),
    lat: Number(location.coordinates[1]),
  };
}

async function streamOrder({ orderId, customerId, req, res }) {
  if (!mongoose.isValidObjectId(orderId)) {
    return false;
  }
  const accessible = await Order.findOne({
    _id: orderId,
    customerId,
  })
    .select('_id')
    .lean();
  if (!accessible) {
    return false;
  }
  let ready = false;
  let connected = true;
  let bufferedEvents = [];
  let heartbeat;
  let unsubscribe;
  let cleanupPromise;

  const listener = (message) => {
    if (!connected || !message?.event || !message.data) {
      return;
    }
    if (!ready) {
      bufferedEvents.push(message);
      return;
    }
    writeEvent(res, message.event, message.data);
  };

  const cleanup = () => {
    if (cleanupPromise) {
      return cleanupPromise;
    }
    connected = false;
    clearInterval(heartbeat);
    req.removeListener('aborted', cleanup);
    res.removeListener('close', cleanup);
    cleanupPromise = unsubscribe
      ? unsubscribe().catch((error) => {
          console.error('Tracking Redis unsubscribe failed', {
            code: error.code || 'TRACKING_UNSUBSCRIBE_FAILED',
          });
        })
      : Promise.resolve();
    return cleanupPromise;
  };

  try {
    unsubscribe = await subscribeToOrder(orderId, listener);
    req.once('aborted', cleanup);
    res.once('close', cleanup);

    const order = await Order.findOne({
      _id: orderId,
      customerId,
    }).lean();
    if (!order) {
      await cleanup();
      return false;
    }
    if (!connected) {
      await cleanup();
      return true;
    }

    const snapshot = {
      order_id: String(order._id),
      status: order.status,
      dispatch_state: order.dispatchState,
      assigned_rider_id: order.assignedRiderId
        ? String(order.assignedRiderId)
        : null,
      updated_at: order.updatedAt,
    };

    let riderLocation = null;
    if (order.assignedRiderId) {
      riderLocation = await RiderLocation.findOne({
        riderId: order.assignedRiderId,
        lastSeenAt: { $gte: new Date(Date.now() - RIDER_LOCATION_STALE_MS) },
      })
        .select('location lastSeenAt')
        .lean();
    }

    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    writeEvent(res, 'order.snapshot', snapshot);

    if (riderLocation) {
      const coordinates = currentCoordinates(riderLocation.location);
      if (coordinates) {
        writeEvent(res, 'rider.location', coordinates);
        if (order.deliveryLocation) {
          const etaMinutes = calculateETA(
            riderLocation.location,
            order.deliveryLocation,
          );
          if (etaMinutes !== null) {
            writeEvent(res, 'order.eta', { eta_minutes: etaMinutes });
          }
        }
      }
    }

    ready = true;
    for (const message of bufferedEvents) {
      writeEvent(res, message.event, message.data);
    }
    bufferedEvents = [];
    heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();
    return true;
  } catch (error) {
    await cleanup();
    if (error instanceof TrackingUnavailableError) {
      throw error;
    }
    throw error;
  }
}

function getSubscriptionCount(orderId) {
  return channelListeners.get(orderChannel(orderId))?.size || 0;
}

async function closeTrackingConnections() {
  if (subscriber) {
    for (const channel of channelListeners.keys()) {
      await subscriber.unsubscribe(channel);
    }
    channelListeners.clear();
    await subscriber.quit();
    subscriber = null;
  }
  if (publisher) {
    await publisher.quit();
    publisher = null;
  }
}

module.exports = {
  TrackingUnavailableError,
  orderChannel,
  publishOrderEvent,
  publishRiderLocation,
  subscribeToOrder,
  streamOrder,
  getSubscriptionCount,
  closeTrackingConnections,
};
