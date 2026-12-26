const http = require('node:http');
const {
  assertSafeEnvironment,
  buildConfig,
  createRunMenuItems,
  getLocalTestDatabaseName,
  randomPoint,
  requestJson,
} = require('../scripts/simulator');
const Restaurant = require('../models/Restaurant');
const { haversineDistanceKm } = require('../src/utils/calculateETA');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const safeEnvironment = {
  NODE_ENV: 'test',
  ENABLE_EVAL_ENDPOINT: 'true',
  MONGODB_URI: 'mongodb://127.0.0.1:27017/tomato_sim_test',
  REDIS_URL: 'redis://127.0.0.1:6379',
  PAYMENT_WEBHOOK_SECRET: 'local-simulator-webhook-secret',
  JWT_SECRET: 'local-simulator-jwt-secret-with-at-least-32-bytes',
};

function expectErrorCode(callback, code) {
  try {
    callback();
    throw new Error(`Expected simulator to reject with ${code}`);
  } catch (error) {
    expect(error.code).toBe(code);
  }
}

test('default and evaluation profiles use bounded requested workloads', () => {
  expect(buildConfig([], {}).riders).toBe(100);
  expect(buildConfig([], {}).restaurants).toBe(10);
  expect(buildConfig([], {}).customers).toBe(200);
  expect(buildConfig([], {}).orders).toBe(200);

  const evaluation = buildConfig(['--evaluation'], {});
  expect(evaluation).toMatchObject({
    profile: 'evaluation',
    riders: 100,
    restaurants: 10,
    customers: 300,
    orders: 300,
    timeoutMs: 120000,
  });
  expect(evaluation.locationIntervalMs).toBe(5000);
});

test('requires a clearly marked local MongoDB test database', () => {
  expect(getLocalTestDatabaseName(safeEnvironment.MONGODB_URI)).toBe('tomato_sim_test');
  expectErrorCode(
    () => getLocalTestDatabaseName('mongodb://127.0.0.1:27017/tomato_live'),
    'UNSAFE_DATABASE_NAME',
  );
  expectErrorCode(
    () => getLocalTestDatabaseName('mongodb+srv://cluster.example.test/tomato_test'),
    'UNSAFE_MONGODB_URI',
  );
});

test('rejects production environments and non-loopback API or Redis targets', () => {
  expect(assertSafeEnvironment(safeEnvironment, 'http://127.0.0.1:3000').databaseName)
    .toBe('tomato_sim_test');

  expectErrorCode(
    () => assertSafeEnvironment(
      { ...safeEnvironment, NODE_ENV: 'production' },
      'http://127.0.0.1:3000',
    ),
    'UNSAFE_NODE_ENV',
  );

  expectErrorCode(
    () => assertSafeEnvironment(safeEnvironment, 'http://example.test:3000'),
    'UNSAFE_API_URL',
  );

  expectErrorCode(
    () => assertSafeEnvironment(
      { ...safeEnvironment, REDIS_URL: 'redis://redis.example.test:6379' },
      'http://localhost:3000',
    ),
    'UNSAFE_REDIS_URL',
  );
});

test('run-scoped evaluation restaurants can be verified before menu setup', async () => {
  const originalFindOne = Restaurant.findOne;
  const findOne = jest.fn(async () => ({
    menuItems: [{
      _id: new mongoose.Types.ObjectId(),
      name: 'Tomato Live Simulator Meal',
    }],
  }));
  Restaurant.findOne = findOne;
  const secret = 'simulator-menu-test-secret-with-at-least-32-bytes';
  const userId = new mongoose.Types.ObjectId().toString();
  const restaurantId = new mongoose.Types.ObjectId().toString();
  const token = jwt.sign(
    { userId, role: 'restaurant' },
    secret,
    { algorithm: 'HS256' },
  );
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});

  try {
    const menuItems = await createRunMenuItems(
      { restaurants: [{ id: restaurantId, token }] },
      secret,
      'sim-test-run',
    );
    expect(findOne).toHaveBeenCalledWith({
      _id: restaurantId,
      userId,
      name: 'Evaluation sim-test-run Restaurant 1',
    });
    expect(menuItems.get(restaurantId).menuItemId).toBeTruthy();
  } finally {
    Restaurant.findOne = originalFindOne;
    log.mockRestore();
  }
});

test('random rider points stay valid and within the configured radius near the poles', () => {
  const center = { lat: 90, lng: 45 };
  for (let index = 0; index < 25; index += 1) {
    const point = randomPoint(center, 1200);
    expect(point.lat).toBeGreaterThanOrEqual(-90);
    expect(point.lat).toBeLessThanOrEqual(90);
    expect(point.lng).toBeGreaterThanOrEqual(-180);
    expect(point.lng).toBeLessThanOrEqual(180);
    expect(haversineDistanceKm(center, point) * 1000).toBeLessThanOrEqual(1200.01);
  }
});

test('simulator rejects successful non-JSON API responses explicitly', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('not-json');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await expect(requestJson(baseUrl, '/')).rejects.toMatchObject({
      code: 'INVALID_API_RESPONSE',
    });
  } finally {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
