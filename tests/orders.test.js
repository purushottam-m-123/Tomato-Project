const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const User = require('../models/User');
const Order = require('../models/Order');
const Restaurant = require('../models/Restaurant');
const Idempotency = require('../models/Idempotency');
const OrderEvent = require('../models/OrderEvent');
const OutboxEvent = require('../models/OutboxEvent');
const { generateToken } = require('../src/utils/generateToken');
const orderRoutes = require('../src/modules/orders/order.routes');
const {
  hashRequest,
  orderResponse,
} = require('../src/modules/orders/order.service');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const jwtSecret = 'orders-jest-test-secret-with-at-least-32-bytes';
const hasMongo = Boolean(process.env.MONGODB_URI);
const databaseTest = hasMongo ? test : test.skip;

test('idempotency fingerprints ignore object key ordering but detect changed values', () => {
  const restaurantId = new mongoose.Types.ObjectId();
  const menuItemId = new mongoose.Types.ObjectId();
  const original = {
    restaurantId,
    items: [{ menuItemId, quantity: 2 }],
    deliveryLocation: { lat: 22.7196, lng: 75.8577 },
  };
  const reordered = {
    deliveryLocation: { lng: 75.8577, lat: 22.7196 },
    items: [{ quantity: 2, menuItemId }],
    restaurantId,
  };

  expect(hashRequest(original)).toBe(hashRequest(reordered));
  expect(hashRequest({
    ...original,
    items: [{ menuItemId, quantity: 3 }],
  })).not.toBe(hashRequest(original));
});

test('order response includes its API ID for Mongoose documents and plain objects', () => {
  const _id = new mongoose.Types.ObjectId();
  const fields = {
    _id,
    status: 'PLACED',
    total: 15.5,
    paymentStatus: 'PENDING',
  };
  const documentResponse = JSON.parse(
    JSON.stringify(orderResponse(new Order(fields))),
  );
  expect(documentResponse).toMatchObject({
    id: _id.toString(),
    _id: _id.toString(),
    status: 'PLACED',
    total: 15.5,
    paymentStatus: 'PENDING',
  });

  const plainResponse = orderResponse({ ...fields });
  expect(plainResponse).toMatchObject({
    id: _id.toString(),
    _id,
    status: 'PLACED',
    total: 15.5,
    paymentStatus: 'PENDING',
  });
});

function createApp() {
  const app = express();
  app.use('/api/orders', orderRoutes);
  return app;
}

describe('orders API', () => {
  const app = createApp();
  let originalSecret;

  beforeAll(() => {
    originalSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = jwtSecret;
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  test('returns a consistent client error for malformed JSON', async () => {
    const customer = new User({
      _id: new mongoose.Types.ObjectId(),
      role: 'customer',
    });
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${generateToken(customer)}`)
      .set('Idempotency-Key', 'malformed-json-test')
      .set('Content-Type', 'application/json')
      .send('{"restaurantId":');
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_JSON');
  });

  databaseTest(
    'enforces idempotency, ownership, pricing and payment-gated state transitions',
    async () => {
      const previousSecret = process.env.JWT_SECRET;
      try {
        process.env.JWT_SECRET = jwtSecret;
        await connectReplicaSet('tomato_orders_jest');
        await Promise.all([
          User.init(),
          Restaurant.init(),
          Order.init(),
          Idempotency.init(),
          OrderEvent.init(),
          OutboxEvent.init(),
        ]);

        const [customer, otherCustomer, restaurantUser] = await User.create([
          {
            name: 'Order Customer',
            email: `orders-customer-${Date.now()}@example.test`,
            password: 'hash',
            role: 'customer',
          },
          {
            name: 'Other Customer',
            email: `orders-other-${Date.now()}@example.test`,
            password: 'hash',
            role: 'customer',
          },
          {
            name: 'Order Restaurant',
            email: `orders-restaurant-${Date.now()}@example.test`,
            password: 'hash',
            role: 'restaurant',
          },
        ]);
        const menuItemId = new mongoose.Types.ObjectId();
        const restaurant = await Restaurant.create({
          userId: restaurantUser._id,
          name: 'Order Test Restaurant',
          address: '1 Test Street',
          location: { type: 'Point', coordinates: [75.8577, 22.7196] },
          menuItems: [{
            _id: menuItemId,
            name: 'Meal',
            price: 7.75,
            isAvailable: true,
          }],
        });
        const customerToken = generateToken(customer);
        const otherCustomerToken = generateToken(otherCustomer);
        const restaurantToken = generateToken(restaurantUser);
        const createOrder = (token, key, quantity = 2, extra = {}) =>
          request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${token}`)
            .set('Idempotency-Key', key)
            .send({
              restaurantId: String(restaurant._id),
              items: [{ menuItemId: String(menuItemId), quantity }],
              ...extra,
            });

        const missingKey = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .send({ restaurantId: String(restaurant._id), items: [] });
        expect(missingKey.status).toBe(400);

        const created = await createOrder(customerToken, 'order-idempotency-1');
        expect(created.status).toBe(201);
        expect(created.body.data.order).toMatchObject({
          status: 'PLACED',
          paymentStatus: 'PENDING',
          total: 15.5,
          assignedRiderId: null,
        });
        expect(created.body.meta.replayed).toBe(false);
        const orderId = created.body.data.order._id;

        const replay = await createOrder(customerToken, 'order-idempotency-1');
        expect(replay.status).toBe(200);
        expect(replay.body.data.order._id).toBe(orderId);
        expect(replay.body.meta.replayed).toBe(true);

        const reorderedReplay = await request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customerToken}`)
          .set('Idempotency-Key', 'order-idempotency-1')
          .send({
            items: [{ quantity: 2, menuItemId: String(menuItemId) }],
            restaurantId: String(restaurant._id),
          });
        expect(reorderedReplay.status).toBe(200);
        expect(reorderedReplay.body.data.order._id).toBe(orderId);

        const conflictingPayload = await createOrder(
          customerToken,
          'order-idempotency-1',
          3,
        );
        expect(conflictingPayload.status).toBe(409);

        const forgedTotal = await createOrder(
          customerToken,
          'order-forged-total',
          1,
          { total: 0.01 },
        );
        expect(forgedTotal.status).toBe(400);

        const concurrent = await Promise.all(
          Array.from({ length: 4 }, () =>
            createOrder(customerToken, 'order-idempotency-concurrent'),
          ),
        );
        expect(concurrent.every((response) => [200, 201].includes(response.status))).toBe(true);
        expect(new Set(concurrent.map((response) => response.body.data.order._id)).size).toBe(1);
        expect(await Idempotency.countDocuments({
          customerId: customer._id,
          key: 'order-idempotency-concurrent',
        })).toBe(1);

        const ownOrder = await request(app)
          .get(`/api/orders/${orderId}`)
          .set('Authorization', `Bearer ${customerToken}`);
        expect(ownOrder.status).toBe(200);
        const crossUser = await request(app)
          .get(`/api/orders/${orderId}`)
          .set('Authorization', `Bearer ${otherCustomerToken}`);
        expect(crossUser.status).toBe(403);

        const unpaidAccept = await request(app)
          .post(`/api/orders/${orderId}/status`)
          .set('Authorization', `Bearer ${restaurantToken}`)
          .send({ status: 'ACCEPTED' });
        expect(unpaidAccept.status).toBe(409);
        expect(unpaidAccept.body.error.code).toBe('PAYMENT_REQUIRED');
        expect((await Order.findById(orderId)).status).toBe('PLACED');
      } finally {
        await closeTestDatabase();
        if (previousSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previousSecret;
      }
    },
    120000,
  );
});
