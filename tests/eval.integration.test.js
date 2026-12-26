const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Rider = require('../models/Rider');
const Restaurant = require('../models/Restaurant');
const RiderLocation = require('../models/RiderLocation');
const Order = require('../models/Order');
const Idempotency = require('../models/Idempotency');
const OrderEvent = require('../models/OrderEvent');
const OutboxEvent = require('../models/OutboxEvent');
const evalRoutes = require('../src/modules/eval/eval.routes');
const orderRoutes = require('../src/modules/orders/order.routes');
const { mapInBatches } = require('../src/modules/eval/eval.controller');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const secret = 'eval-test-secret-with-at-least-32-bytes';
const requestBody = {
  riders: 2,
  restaurants: 1,
  customers: 2,
  near: { lat: 22.7196, lng: 75.8577 },
  rider_capacity: 2,
};

test('evaluation batch callbacks receive their global indexes', async () => {
  const indexes = await mapInBatches(
    Array.from({ length: 30 }, (_, index) => index),
    25,
    (_item, index) => index,
  );
  assert.deepEqual(indexes, Array.from({ length: 30 }, (_, index) => index));
});

async function withServer(callback) {
  const app = express();
  app.use('/api/eval', evalRoutes);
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

test('evaluation route is unavailable when disabled and validates actor limits', async () => {
  const previousEnabled = process.env.ENABLE_EVAL_ENDPOINT;
  const previousNodeEnv = process.env.NODE_ENV;
  const previousMongoUri = process.env.MONGODB_URI;
  try {
    await withServer(async (baseUrl) => {
      process.env.NODE_ENV = 'test';
      process.env.MONGODB_URI = 'mongodb://127.0.0.1:27017/tomato_eval_test';
      delete process.env.ENABLE_EVAL_ENDPOINT;
      const missingFlag = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      assert.equal(missingFlag.status, 503);

      process.env.ENABLE_EVAL_ENDPOINT = 'false';
      const disabled = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      assert.equal(disabled.status, 503);
      assert.equal((await disabled.json()).error.code, 'EVAL_ENDPOINT_UNAVAILABLE');

      process.env.ENABLE_EVAL_ENDPOINT = 'true';
      const invalid = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...requestBody, riders: 101 }),
      });
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error.code, 'VALIDATION_ERROR');

      const tooManyActors = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...requestBody,
          riders: 100,
          restaurants: 50,
          customers: 351,
        }),
      });
      assert.equal(tooManyActors.status, 400);

      process.env.NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb+srv://cluster.example.mongodb.net/tomato_live';
      const production = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...requestBody, riders: 101 }),
      });
      assert.equal(production.status, 400);
      assert.equal((await production.json()).error.code, 'VALIDATION_ERROR');

      const invalidRunId = await fetch(`${baseUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...requestBody, run_id: '../production' }),
      });
      assert.equal(invalidRunId.status, 400);
    });
  } finally {
    if (previousEnabled === undefined) {
      delete process.env.ENABLE_EVAL_ENDPOINT;
    } else {
      process.env.ENABLE_EVAL_ENDPOINT = previousEnabled;
    }
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = previousMongoUri;
  }
});

test(
  'evaluation endpoint creates reusable linked actors, locations, and valid tokens',
  { skip: !process.env.MONGODB_URI, timeout: 120000 },
  async () => {
    const previousEnabled = process.env.ENABLE_EVAL_ENDPOINT;
    const previousSecret = process.env.JWT_SECRET;
    try {
      process.env.ENABLE_EVAL_ENDPOINT = 'true';
      process.env.JWT_SECRET = secret;
      await connectReplicaSet('tomato_eval');
      await Promise.all([
        User.init(),
        Rider.init(),
        Restaurant.init(),
        RiderLocation.init(),
        Order.init(),
        Idempotency.init(),
        OrderEvent.init(),
        OutboxEvent.init(),
      ]);

      await withServer(async (baseUrl) => {
        const response = await fetch(`${baseUrl}/api/eval/actors`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
        const body = await response.json();

        assert.equal(response.status, 200);
        assert.deepEqual(Object.keys(body), ['riders', 'restaurants', 'customers']);
        assert.equal(body.riders.length, requestBody.riders);
        assert.equal(body.restaurants.length, requestBody.restaurants);
        assert.equal(body.customers.length, requestBody.customers);
        assert.deepEqual(Object.keys(body.riders[0]), ['id', 'token', 'capacity']);
        assert.deepEqual(Object.keys(body.restaurants[0]), ['id', 'token']);
        assert.deepEqual(Object.keys(body.customers[0]), ['id', 'token']);

        for (const actor of body.riders) {
          const claims = jwt.verify(actor.token, secret);
          const rider = await Rider.findById(actor.id);
          const location = await RiderLocation.findOne({ riderId: actor.id });
          const user = await User.findById(claims.userId);

          assert.equal(actor.capacity, requestBody.rider_capacity);
          assert.equal(claims.role, 'rider');
          assert.equal(String(rider.userId), claims.userId);
          assert.equal(user.role, 'rider');
          assert.equal(rider.capacity, requestBody.rider_capacity);
          assert.deepEqual(location.location.coordinates, [
            requestBody.near.lng,
            requestBody.near.lat,
          ]);
        }

        for (const actor of body.restaurants) {
          const claims = jwt.verify(actor.token, secret);
          const restaurant = await Restaurant.findById(actor.id);
          const user = await User.findById(claims.userId);

          assert.equal(claims.role, 'restaurant');
          assert.equal(String(restaurant.userId), claims.userId);
          assert.equal(user.role, 'restaurant');
          assert.ok(restaurant.menuItems.length > 0);
          for (const menuItem of restaurant.menuItems) {
            assert.match(String(menuItem._id), /^[a-f\d]{24}$/i);
            assert.equal(typeof menuItem.name, 'string');
            assert.ok(menuItem.name.length > 0);
            assert.equal(typeof menuItem.price, 'number');
            assert.equal(menuItem.isAvailable, true);
          }
        }

        for (const actor of body.customers) {
          const claims = jwt.verify(actor.token, secret);
          const user = await User.findById(actor.id);

          assert.equal(claims.role, 'customer');
          assert.equal(claims.userId, actor.id);
          assert.equal(user.role, 'customer');
        }

        const restaurantId = body.restaurants[0].id;
        const customerToken = body.customers[0].token;
        const menuUrl = `${baseUrl}/api/eval/restaurants/${restaurantId}/menu`;
        const unauthorizedMenu = await fetch(menuUrl);
        assert.equal(unauthorizedMenu.status, 401);

        const menuResponse = await fetch(menuUrl, {
          headers: { authorization: `Bearer ${customerToken}` },
        });
        const menuBody = await menuResponse.json();
        assert.equal(menuResponse.status, 200);
        assert.equal(menuBody.data.restaurant.id, restaurantId);
        assert.ok(menuBody.data.restaurant.menuItems.length > 0);
        const menuItem = menuBody.data.restaurant.menuItems.find(
          (item) => item.isAvailable,
        );
        assert.ok(menuItem);
        assert.match(menuItem.id, /^[a-f\d]{24}$/i);

        const orderResponse = await fetch(`${baseUrl}/api/orders`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${customerToken}`,
            'content-type': 'application/json',
            'Idempotency-Key': 'evaluation-menu-order',
          },
          body: JSON.stringify({
            restaurantId,
            items: [{ menuItemId: menuItem.id, quantity: 2 }],
          }),
        });
        const orderBody = await orderResponse.json();
        assert.equal(orderResponse.status, 201);
        assert.match(orderBody.data.order.id, /^[a-f\d]{24}$/i);
        assert.equal(orderBody.data.order.status, 'PLACED');
        assert.equal(orderBody.data.order.total, menuItem.price * 2);
        assert.equal(orderBody.data.order.items[0].menuItemId, menuItem.id);

        const userCount = await User.countDocuments();
        const riderCount = await Rider.countDocuments();
        const locationCount = await RiderLocation.countDocuments();
        const restaurantCount = await Restaurant.countDocuments();
        const repeated = await fetch(`${baseUrl}/api/eval/actors`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
        const repeatedBody = await repeated.json();

        assert.equal(repeated.status, 200);
        assert.deepEqual(
          repeatedBody.riders.map((actor) => actor.id),
          body.riders.map((actor) => actor.id),
        );
        assert.deepEqual(
          repeatedBody.restaurants.map((actor) => actor.id),
          body.restaurants.map((actor) => actor.id),
        );
        assert.deepEqual(
          repeatedBody.customers.map((actor) => actor.id),
          body.customers.map((actor) => actor.id),
        );
        const repeatedMenu = await fetch(menuUrl, {
          headers: { authorization: `Bearer ${customerToken}` },
        });
        const repeatedMenuBody = await repeatedMenu.json();
        assert.deepEqual(
          repeatedMenuBody.data.restaurant.menuItems.map((item) => item.id),
          menuBody.data.restaurant.menuItems.map((item) => item.id),
        );
        assert.equal(await User.countDocuments(), userCount);
        assert.equal(await Rider.countDocuments(), riderCount);
        assert.equal(await RiderLocation.countDocuments(), locationCount);
        assert.equal(await Restaurant.countDocuments(), restaurantCount);
      });
    } finally {
      await closeTestDatabase();
      if (previousEnabled === undefined) {
        delete process.env.ENABLE_EVAL_ENDPOINT;
      } else {
        process.env.ENABLE_EVAL_ENDPOINT = previousEnabled;
      }
      if (previousSecret === undefined) {
        delete process.env.JWT_SECRET;
      } else {
        process.env.JWT_SECRET = previousSecret;
      }
    }
  },
);
