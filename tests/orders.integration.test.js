const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const Rider = require('../models/Rider');
const Order = require('../models/Order');
const Idempotency = require('../models/Idempotency');
const OrderEvent = require('../models/OrderEvent');
const OutboxEvent = require('../models/OutboxEvent');
const { generateToken } = require('../src/utils/generateToken');
const orderRoutes = require('../src/modules/orders/order.routes');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const secret = 'orders-test-secret-with-at-least-32-bytes';

async function withServer(callback) {
  const app = express();
  app.use('/api/orders', orderRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const address = server.address();
  try {
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('order route rejects malformed JSON with a consistent client error', async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  try {
    const customer = new User({
      _id: new mongoose.Types.ObjectId(),
      role: 'customer',
    });
    const token = generateToken(customer);
    await withServer(async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'Idempotency-Key': 'malformed-json-test',
        },
        body: '{"restaurantId":',
      });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.code, 'INVALID_JSON');
    });
  } finally {
    if (previousSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previousSecret;
    }
  }
});

test(
  'order routes enforce pricing, idempotency, ownership, state transitions, and transactions',
  { skip: !process.env.MONGODB_URI, timeout: 120000 },
  async () => {
    const previousSecret = process.env.JWT_SECRET;
    let customer;
    let otherCustomer;
    let restaurantUser;
    let otherRestaurantUser;
    let riderUser;
    let otherRiderUser;
    let adminUser;
    let restaurant;
    let otherRestaurant;
    let rider;
    let menuItemId;
    let customerToken;
    let otherCustomerToken;
    let restaurantToken;
    let otherRestaurantToken;
    let riderToken;
    let otherRiderToken;
    let adminToken;

    function headers(token, idempotencyKey) {
      return {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      };
    }

    async function createOrderRequest(baseUrl, token, key, quantity = 2) {
      return fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: headers(token, key),
        body: JSON.stringify({
          restaurantId: restaurant._id.toString(),
          items: [{ menuItemId: menuItemId.toString(), quantity }],
        }),
      });
    }

    async function changeStatus(baseUrl, token, orderId, status) {
      return fetch(`${baseUrl}/api/orders/${orderId}/status`, {
        method: 'POST',
        headers: headers(token),
        body: JSON.stringify({ status }),
      });
    }

    try {
      process.env.JWT_SECRET = secret;
      await connectReplicaSet('tomato_orders');
      await Promise.all([
        User.init(),
        Restaurant.init(),
        Rider.init(),
        Order.init(),
        Idempotency.init(),
        OrderEvent.init(),
        OutboxEvent.init(),
      ]);

      [
        customer,
        otherCustomer,
        restaurantUser,
        otherRestaurantUser,
        riderUser,
        otherRiderUser,
        adminUser,
      ] =
        await User.create([
          { name: 'Customer', email: 'order-customer@example.test', password: 'hash', role: 'customer' },
          { name: 'Other Customer', email: 'order-other@example.test', password: 'hash', role: 'customer' },
          { name: 'Restaurant', email: 'order-restaurant@example.test', password: 'hash', role: 'restaurant' },
          { name: 'Other Restaurant', email: 'order-other-restaurant@example.test', password: 'hash', role: 'restaurant' },
          { name: 'Rider', email: 'order-rider@example.test', password: 'hash', role: 'rider' },
          { name: 'Other Rider', email: 'order-other-rider@example.test', password: 'hash', role: 'rider' },
          { name: 'Admin', email: 'order-admin@example.test', password: 'hash', role: 'admin' },
        ]);
      menuItemId = new mongoose.Types.ObjectId();
      [restaurant, otherRestaurant] = await Restaurant.create([
        {
          userId: restaurantUser._id,
          name: 'Test Restaurant',
          address: '1 Test Street',
          location: { type: 'Point', coordinates: [75.8577, 22.7196] },
          menuItems: [{ _id: menuItemId, name: 'Meal', price: 7.75, isAvailable: true }],
        },
        {
          userId: otherRestaurantUser._id,
          name: 'Other Restaurant',
          address: '2 Test Street',
          location: { type: 'Point', coordinates: [75.8577, 22.7196] },
          menuItems: [{ name: 'Meal', price: 4, isAvailable: true }],
        },
      ]);
      rider = await Rider.create({
        userId: riderUser._id,
        capacity: 2,
      });
      await Rider.create({
        userId: otherRiderUser._id,
        capacity: 2,
      });

      customerToken = generateToken(customer);
      otherCustomerToken = generateToken(otherCustomer);
      restaurantToken = generateToken(restaurantUser);
      otherRestaurantToken = generateToken(otherRestaurantUser);
      riderToken = generateToken(riderUser);
      otherRiderToken = generateToken(otherRiderUser);
      adminToken = generateToken(adminUser);

      await withServer(async (baseUrl) => {
        const missingKey = await createOrderRequest(baseUrl, customerToken, undefined);
        assert.equal(missingKey.status, 400);

        const normal = await createOrderRequest(baseUrl, customerToken, 'order-key-1');
        const normalBody = await normal.json();
        assert.equal(normal.status, 201);
        assert.equal(normalBody.data.order.status, 'PLACED');
        assert.equal(normalBody.data.order.paymentStatus, 'PENDING');
        assert.equal(normalBody.data.order.assignedRiderId, null);
        assert.equal(normalBody.data.order.total, 15.5);
        assert.equal(normalBody.data.order.items[0].unitPrice, 7.75);
        assert.equal(normalBody.meta.replayed, false);
        const firstOrderId = normalBody.data.order._id;

        const replay = await createOrderRequest(baseUrl, customerToken, 'order-key-1');
        const replayBody = await replay.json();
        assert.equal(replay.status, 200);
        assert.equal(replayBody.data.order._id, firstOrderId);
        assert.equal(replayBody.meta.replayed, true);

        const differentPayload = await createOrderRequest(
          baseUrl,
          customerToken,
          'order-key-1',
          3,
        );
        assert.equal(differentPayload.status, 409);

        const differentKey = await createOrderRequest(
          baseUrl,
          customerToken,
          'order-key-2',
        );
        assert.equal(differentKey.status, 201);
        const secondOrderId = (await differentKey.json()).data.order._id;

        const simultaneousKey = 'simultaneous-order-key';
        const simultaneous = await Promise.all(
          Array.from({ length: 5 }, () =>
            createOrderRequest(baseUrl, customerToken, simultaneousKey),
          ),
        );
        const simultaneousBodies = await Promise.all(
          simultaneous.map((response) => response.json()),
        );
        assert.ok(simultaneous.every((response) => [200, 201].includes(response.status)));
        assert.equal(
          new Set(simultaneousBodies.map((body) => body.data.order._id)).size,
          1,
        );
        assert.equal(
          await Idempotency.countDocuments({
            customerId: customer._id,
            key: simultaneousKey,
          }),
          1,
        );

        const suppliedTotal = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: headers(customerToken, 'untrusted-total'),
          body: JSON.stringify({
            restaurantId: restaurant._id.toString(),
            items: [{ menuItemId: menuItemId.toString(), quantity: 1 }],
            total: 0.01,
          }),
        });
        assert.equal(suppliedTotal.status, 400);

        const orderGet = await fetch(`${baseUrl}/api/orders/${firstOrderId}`, {
          headers: headers(customerToken),
        });
        assert.equal(orderGet.status, 200);
        const forbiddenGet = await fetch(`${baseUrl}/api/orders/${firstOrderId}`, {
          headers: headers(otherCustomerToken),
        });
        assert.equal(forbiddenGet.status, 403);

        const unauthorizedAccept = await changeStatus(
          baseUrl,
          customerToken,
          firstOrderId,
          'ACCEPTED',
        );
        assert.equal(unauthorizedAccept.status, 403);

        const wrongRestaurant = await changeStatus(
          baseUrl,
          otherRestaurantToken,
          firstOrderId,
          'ACCEPTED',
        );
        assert.equal(wrongRestaurant.status, 403);

        const illegalTransition = await changeStatus(
          baseUrl,
          restaurantToken,
          firstOrderId,
          'READY',
        );
        assert.equal(illegalTransition.status, 409);
        assert.equal((await illegalTransition.json()).error.code, 'INVALID_ORDER_TRANSITION');

        const unpaidAccept = await changeStatus(
          baseUrl,
          restaurantToken,
          firstOrderId,
          'ACCEPTED',
        );
        assert.equal(unpaidAccept.status, 409);
        assert.equal((await unpaidAccept.json()).error.code, 'PAYMENT_REQUIRED');

        await Order.updateOne(
          { _id: firstOrderId },
          { $set: { paymentStatus: 'PAID', assignedRiderId: rider._id } },
        );
        await Rider.updateOne(
          { _id: rider._id },
          { $inc: { activeOrderCount: 1 } },
        );

        const concurrentAccepts = await Promise.all([
          changeStatus(baseUrl, restaurantToken, firstOrderId, 'ACCEPTED'),
          changeStatus(baseUrl, restaurantToken, firstOrderId, 'ACCEPTED'),
        ]);
        assert.deepEqual(
          concurrentAccepts.map((response) => response.status).sort(),
          [200, 409],
        );
        const ready = await changeStatus(
          baseUrl,
          restaurantToken,
          firstOrderId,
          'READY',
        );
        assert.equal(ready.status, 200);
        assert.equal((await OutboxEvent.countDocuments({
          eventType: 'ORDER_READY_FOR_DISPATCH',
          'payload.orderId': new mongoose.Types.ObjectId(firstOrderId),
        })), 1);
        assert.equal(await OrderEvent.countDocuments({
          orderId: firstOrderId,
          toStatus: 'READY',
        }), 1);

        const wrongRider = await changeStatus(
          baseUrl,
          otherRiderToken,
          firstOrderId,
          'PICKED_UP',
        );
        assert.equal(wrongRider.status, 403);
        const pickedUp = await changeStatus(
          baseUrl,
          riderToken,
          firstOrderId,
          'PICKED_UP',
        );
        assert.equal(pickedUp.status, 200);
        const delivered = await changeStatus(
          baseUrl,
          riderToken,
          firstOrderId,
          'DELIVERED',
        );
        assert.equal(delivered.status, 200);

        const customerCancellation = await changeStatus(
          baseUrl,
          customerToken,
          secondOrderId,
          'CANCELLED',
        );
        assert.equal(customerCancellation.status, 200);

        const adminOrder = await fetch(`${baseUrl}/api/orders/${firstOrderId}`, {
          headers: headers(adminToken),
        });
        assert.equal(adminOrder.status, 200);
      });
    } finally {
      await closeTestDatabase();
      if (previousSecret === undefined) {
        delete process.env.JWT_SECRET;
      } else {
        process.env.JWT_SECRET = previousSecret;
      }
    }
  },
);
