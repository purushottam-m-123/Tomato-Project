const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const Order = require('../models/Order');
const Rider = require('../models/Rider');
const RiderLocation = require('../models/RiderLocation');
const OutboxEvent = require('../models/OutboxEvent');
const orderRoutes = require('../src/modules/orders/order.routes');
const riderRoutes = require('../src/modules/riders/rider.routes');
const trackingRoutes = require('../src/modules/tracking/tracking.routes');
const trackingService = require('../src/modules/tracking/tracking.service');
const { processOutboxEvents } = require('../src/modules/dispatch/dispatch.service');
const { getDispatchQueue, closeDispatchQueue } = require('../src/queues/dispatch.queue');
const { closeTrackingConnections } = trackingService;
const { generateToken } = require('../src/utils/generateToken');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const hasIntegrationServices =
  Boolean(process.env.MONGODB_URI) && Boolean(process.env.REDIS_URL);
const jwtSecret = 'tracking-test-secret-with-at-least-32-bytes';

async function withServer(callback) {
  const app = express();
  app.use('/api/orders', orderRoutes);
  app.use('/api/orders', trackingRoutes);
  app.use('/api/riders', riderRoutes);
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

function createSseCollector(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = [];
  const waiters = [];
  let buffer = '';
  let cancelled = false;

  function parseBlock(block) {
    let event;
    let data;
    for (const line of block.split('\n')) {
      if (line.startsWith('event: ')) {
        event = line.slice(7);
      } else if (line.startsWith('data: ')) {
        data = line.slice(6);
      }
    }
    if (!event || data === undefined) {
      return;
    }
    const parsed = { event, data: JSON.parse(data) };
    const eventIndex = events.push(parsed) - 1;
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      if (
        waiters[index].event === event &&
        eventIndex >= waiters[index].afterIndex
      ) {
        waiters[index].resolve(parsed);
        waiters.splice(index, 1);
      }
    }
  }

  async function pump() {
    while (!cancelled) {
      const { value, done } = await reader.read();
      if (done) {
        return;
      }
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        parseBlock(buffer.slice(0, boundary));
        buffer = buffer.slice(boundary + 2);
        boundary = buffer.indexOf('\n\n');
      }
    }
  }

  const pumpPromise = pump().catch((error) => {
    if (!cancelled) {
      for (const waiter of waiters.splice(0)) {
        waiter.reject(error);
      }
    }
  });

  return {
    events,
    waitFor(event, timeoutMs = 5000, afterIndex = 0) {
      const existing = events.findIndex(
        (item, index) => index >= afterIndex && item.event === event,
      );
      if (existing >= 0) {
        return Promise.resolve(events[existing]);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((waiter) => waiter.resolve === wrappedResolve);
          if (index >= 0) {
            waiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for SSE event ${event}`));
        }, timeoutMs);
        const wrappedResolve = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        waiters.push({ event, afterIndex, resolve: wrappedResolve, reject });
      });
    },
    async close() {
      cancelled = true;
      await reader.cancel();
      await pumpPromise;
    },
  };
}

test(
  'order tracking streams authorized snapshots, status, rider location, ETA, and cleans up',
  { skip: !hasIntegrationServices, timeout: 60000 },
  async () => {
    const previousJwtSecret = process.env.JWT_SECRET;
    let collector;
    let queue;
    let readyDispatchEventId;

    try {
      process.env.JWT_SECRET = jwtSecret;
      await connectReplicaSet('tomato_tracking');
      await Promise.all([
        User.init(),
        Restaurant.init(),
        Order.init(),
        Rider.init(),
        RiderLocation.init(),
        OutboxEvent.init(),
      ]);
      queue = getDispatchQueue();
      await queue.waitUntilReady();

      const suffix = `${process.pid}-${Date.now()}`;
      const [customer, otherCustomer, restaurantUser, riderUser] =
        await User.create([
          {
            name: 'Tracking Customer',
            email: `tracking-customer-${suffix}@example.test`,
            password: 'hash',
            role: 'customer',
          },
          {
            name: 'Other Tracking Customer',
            email: `tracking-other-${suffix}@example.test`,
            password: 'hash',
            role: 'customer',
          },
          {
            name: 'Tracking Restaurant',
            email: `tracking-restaurant-${suffix}@example.test`,
            password: 'hash',
            role: 'restaurant',
          },
          {
            name: 'Tracking Rider',
            email: `tracking-rider-${suffix}@example.test`,
            password: 'hash',
            role: 'rider',
          },
        ]);
      const restaurant = await Restaurant.create({
        userId: restaurantUser._id,
        name: 'Tracking Restaurant',
        address: '1 Tracking Lane',
        location: { type: 'Point', coordinates: [75.8577, 22.7196] },
      });
      const rider = await Rider.create({
        userId: riderUser._id,
        capacity: 1,
        activeOrderCount: 1,
      });
      await RiderLocation.create({
        riderId: rider._id,
        location: { type: 'Point', coordinates: [75.8577, 22.7196] },
        lastSeenAt: new Date(),
      });
      const order = await Order.create({
        customerId: customer._id,
        restaurantId: restaurant._id,
        items: [{
          menuItemId: new mongoose.Types.ObjectId(),
          name: 'Tracked meal',
          quantity: 1,
          unitPrice: 12,
        }],
        total: 12,
        status: 'ACCEPTED',
        paymentStatus: 'PAID',
        assignedRiderId: rider._id,
        dispatchState: 'ASSIGNED',
        deliveryLocation: {
          type: 'Point',
          coordinates: [75.87, 22.73],
        },
      });

      await withServer(async (baseUrl) => {
        const unauthorized = await fetch(
          `${baseUrl}/api/orders/${order._id}/track`,
          {
            headers: {
              authorization: `Bearer ${generateToken(otherCustomer)}`,
            },
          },
        );
        assert.equal(unauthorized.status, 404);
        assert.equal((await unauthorized.json()).error.code, 'ORDER_NOT_FOUND');
        assert.equal(trackingService.getSubscriptionCount(order._id), 0);

        const response = await fetch(
          `${baseUrl}/api/orders/${order._id}/track`,
          {
            headers: {
              authorization: `Bearer ${generateToken(customer)}`,
            },
          },
        );
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        collector = createSseCollector(response);
        assert.equal(trackingService.getSubscriptionCount(order._id), 1);

        const snapshot = await collector.waitFor('order.snapshot');
        assert.equal(snapshot.data.order_id, String(order._id));
        assert.equal(snapshot.data.status, 'ACCEPTED');
        const initialLocation = await collector.waitFor('rider.location');
        assert.deepEqual(initialLocation.data, { lat: 22.7196, lng: 75.8577 });
        const initialEta = await collector.waitFor('order.eta');
        assert.ok(initialEta.data.eta_minutes > 0);
        const liveEventStart = collector.events.length;

        const restaurantToken = generateToken(restaurantUser);
        const ready = await fetch(
          `${baseUrl}/api/orders/${order._id}/status`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${restaurantToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ status: 'READY' }),
          },
        );
        assert.equal(ready.status, 200);
        const statusEvent = await OutboxEvent.findOne({
          eventType: 'ORDER_STATUS_UPDATED',
          'payload.orderId': order._id,
        });
        assert.ok(statusEvent);
        await processOutboxEvents();
        const updated = await collector.waitFor('order.updated');
        assert.equal(updated.data.status, 'READY');

        const riderToken = generateToken(riderUser);
        const locationUpdate = await fetch(
          `${baseUrl}/api/riders/${rider._id}/location`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${riderToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ lat: 22.72, lng: 75.86 }),
          },
        );
        assert.equal(locationUpdate.status, 200);
        const liveLocation = await collector.waitFor(
          'rider.location',
          5000,
          liveEventStart,
        );
        assert.deepEqual(liveLocation.data, { lat: 22.72, lng: 75.86 });
        const liveEta = await collector.waitFor(
          'order.eta',
          5000,
          liveEventStart,
        );
        assert.ok(liveEta.data.eta_minutes > 0);

        await collector.close();
        collector = null;
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (trackingService.getSubscriptionCount(order._id) === 0) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(trackingService.getSubscriptionCount(order._id), 0);
      });

      const dispatchEvent = await OutboxEvent.findOne({
        eventType: 'ORDER_READY_FOR_DISPATCH',
        'payload.orderId': order._id,
      });
      readyDispatchEventId = String(dispatchEvent._id);
    } finally {
      if (collector) {
        await collector.close();
      }
      if (queue && readyDispatchEventId) {
        const dispatchJob = await queue.getJob(`dispatch-${readyDispatchEventId}`);
        if (dispatchJob) {
          await dispatchJob.remove();
        }
      }
      await closeTestDatabase();
      await closeTrackingConnections();
      await closeDispatchQueue();
      if (previousJwtSecret === undefined) {
        delete process.env.JWT_SECRET;
      } else {
        process.env.JWT_SECRET = previousJwtSecret;
      }
    }
  },
);
