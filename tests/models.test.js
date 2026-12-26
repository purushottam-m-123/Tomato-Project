const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const models = require('../models');
const { assertSafeTestMongoUri } = require('./helpers/database');

test('integration database guard rejects production and unapproved remote targets', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousRemoteOptIn = process.env.ALLOW_REMOTE_TEST_DATABASES;
  try {
    process.env.NODE_ENV = 'test';
    delete process.env.ALLOW_REMOTE_TEST_DATABASES;
    assert.doesNotThrow(() =>
      assertSafeTestMongoUri('mongodb://127.0.0.1:27017/tomato_live'),
    );
    assert.throws(
      () => assertSafeTestMongoUri('mongodb://db.example.test:27017/tomato_test'),
      /Remote integration databases require/,
    );

    process.env.ALLOW_REMOTE_TEST_DATABASES = 'true';
    assert.doesNotThrow(() =>
      assertSafeTestMongoUri('mongodb://db.example.test:27017/tomato_test'),
    );

    process.env.NODE_ENV = 'production';
    assert.throws(
      () => assertSafeTestMongoUri('mongodb://127.0.0.1:27017/tomato_live'),
      /cannot connect while NODE_ENV=production/,
    );
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousNodeEnv;
    if (previousRemoteOptIn === undefined) {
      delete process.env.ALLOW_REMOTE_TEST_DATABASES;
    } else {
      process.env.ALLOW_REMOTE_TEST_DATABASES = previousRemoteOptIn;
    }
  }
});

test('all requested Mongoose models import successfully', () => {
  const expected = [
    'User',
    'Restaurant',
    'Rider',
    'RiderLocation',
    'Order',
    'Offer',
    'Payment',
    'WebhookEvent',
    'Idempotency',
    'OrderEvent',
    'OutboxEvent',
  ];

  assert.deepEqual(Object.keys(models), expected);
  for (const name of expected) {
    assert.equal(models[name].modelName, name);
    assert.ok(models[name].schema instanceof mongoose.Schema);
  }
});

test('required values and domain constraints validate without a database', async () => {
  const user = new models.User({
    name: 'Customer',
    email: 'not-an-email',
    password: 'hashed-password',
    role: 'unknown',
  });
  const rider = new models.Rider({
    userId: new mongoose.Types.ObjectId(),
    capacity: 0,
  });
  const location = new models.RiderLocation({
    riderId: new mongoose.Types.ObjectId(),
    location: { type: 'Point', coordinates: [181, 10] },
    expireAt: new Date(),
  });
  const order = new models.Order({
    customerId: new mongoose.Types.ObjectId(),
    restaurantId: new mongoose.Types.ObjectId(),
    items: [],
    total: 0,
    dispatchState: 'OFFER_PENDING',
  });

  for (const document of [user, rider, location, order]) {
    await assert.rejects(document.validate(), mongoose.Error.ValidationError);
  }
});

test('restaurant menu prices validate as nonnegative currency with two decimals', async () => {
  const Restaurant = models.Restaurant;
  const base = {
    userId: new mongoose.Types.ObjectId(),
    name: 'Test Restaurant',
    address: '1 Test Street',
    location: { type: 'Point', coordinates: [75.8577, 22.7196] },
  };
  const valid = new Restaurant({
    ...base,
    menuItems: [{ name: 'Meal', price: 7.75 }],
  });
  await valid.validate();

  const invalid = new Restaurant({
    ...base,
    menuItems: [{ name: 'Meal', price: 7.755 }],
  });
  await assert.rejects(invalid.validate(), mongoose.Error.ValidationError);
});

test('critical uniqueness and geospatial indexes are declared', () => {
  const indexNames = (model) =>
    model.schema.indexes().map(([keys, options]) => ({ keys, options }));

  assert.ok(
    indexNames(models.Idempotency).some(
      ({ keys, options }) =>
        keys.customerId === 1 && keys.key === 1 && options.unique === true,
    ),
  );
  assert.ok(
    indexNames(models.Offer).some(
      ({ keys, options }) =>
        keys.orderId === 1 &&
        options.unique === true &&
        options.partialFilterExpression.status === 'PENDING',
    ),
  );
  assert.ok(
    indexNames(models.RiderLocation).some(
      ({ keys }) => keys.location === '2dsphere',
    ),
  );
  assert.ok(
    indexNames(models.RiderLocation).some(
      ({ keys, options }) => keys.riderId === 1 && options.unique === true,
    ),
  );
  assert.ok(
    indexNames(models.WebhookEvent).some(
      ({ keys, options }) => keys.eventId === 1 && options.unique === true,
    ),
  );
});
