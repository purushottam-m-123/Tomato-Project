#!/usr/bin/env node

const { createHmac, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const Order = require('../models/Order');
const OrderEvent = require('../models/OrderEvent');
const Offer = require('../models/Offer');
const OutboxEvent = require('../models/OutboxEvent');
const Rider = require('../models/Rider');
const Restaurant = require('../models/Restaurant');
const {
  getDispatchQueue,
  closeDispatchQueue,
} = require('../src/queues/dispatch.queue');
const { createRedisConnection } = require('../src/config/redis');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_CENTER = { lat: 22.7196, lng: 75.8577 };
const SIMULATOR_MENU_ITEM = 'Tomato Live Simulator Meal';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const TEST_DATABASE_NAME = /(^|[-_])(dev(elopment)?|test(ing)?|sim(ulator)?|eval(uation)?)([-_]|$)/i;

class SimulatorError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SimulatorError';
    this.code = code;
  }
}

class SimulatorApiError extends SimulatorError {
  constructor(status, code) {
    super(code || `HTTP_${status}`, `API request failed with HTTP ${status}`);
    this.status = status;
  }
}

function isLoopbackUrl(value, protocols) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    protocols.includes(url.protocol) &&
    LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) &&
    !url.username &&
    !url.password
  );
}

function getLocalTestDatabaseName(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new SimulatorError('UNSAFE_MONGODB_URI', 'MONGODB_URI must be a local MongoDB URI');
  }
  if (
    parsed.protocol !== 'mongodb:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) ||
    parsed.host.includes(',')
  ) {
    throw new SimulatorError(
      'UNSAFE_MONGODB_URI',
      'Simulator access is limited to a single local MongoDB instance',
    );
  }
  const databaseName = decodeURIComponent(parsed.pathname.slice(1).split('/')[0] || '');
  if (!databaseName || !TEST_DATABASE_NAME.test(databaseName)) {
    throw new SimulatorError(
      'UNSAFE_DATABASE_NAME',
      'MongoDB database name must clearly identify a development, test, simulator, or evaluation database',
    );
  }
  return databaseName;
}

function assertSafeEnvironment(env, baseUrl) {
  if (!['development', 'test'].includes(env.NODE_ENV)) {
    throw new SimulatorError(
      'UNSAFE_NODE_ENV',
      'Set NODE_ENV to development or test before running the simulator',
    );
  }
  if (env.ENABLE_EVAL_ENDPOINT !== 'true') {
    throw new SimulatorError(
      'EVAL_ENDPOINT_DISABLED',
      'ENABLE_EVAL_ENDPOINT=true is required',
    );
  }
  if (!isLoopbackUrl(baseUrl, ['http:'])) {
    throw new SimulatorError(
      'UNSAFE_API_URL',
      'Simulator API target must be plain HTTP on localhost or a loopback address',
    );
  }
  if (!env.MONGODB_URI) {
    throw new SimulatorError('MONGODB_URI_REQUIRED', 'MONGODB_URI is required');
  }
  const databaseName = getLocalTestDatabaseName(env.MONGODB_URI);
  if (!env.REDIS_URL || !isLoopbackUrl(env.REDIS_URL, ['redis:', 'rediss:'])) {
    throw new SimulatorError(
      'UNSAFE_REDIS_URL',
      'REDIS_URL must point to a local Redis instance',
    );
  }
  if (!env.PAYMENT_WEBHOOK_SECRET) {
    throw new SimulatorError(
      'PAYMENT_WEBHOOK_SECRET_REQUIRED',
      'PAYMENT_WEBHOOK_SECRET is required to sign simulator webhooks',
    );
  }
  if (!env.JWT_SECRET || Buffer.byteLength(env.JWT_SECRET, 'utf8') < 32) {
    throw new SimulatorError(
      'JWT_SECRET_REQUIRED',
      'JWT_SECRET must be configured with at least 32 bytes',
    );
  }
  return { databaseName };
}

function parseInteger(env, name, fallback, min, max) {
  const value = env[name] === undefined ? fallback : Number(env[name]);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new SimulatorError(
      'INVALID_SIMULATOR_CONFIG',
      `${name} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function buildConfig(argv = process.argv.slice(2), env = process.env) {
  const isEvaluation =
    argv.includes('--evaluation') || env.SIMULATOR_PROFILE === 'evaluation';
  if (env.SIMULATOR_PROFILE && !['default', 'evaluation'].includes(env.SIMULATOR_PROFILE)) {
    throw new SimulatorError(
      'INVALID_SIMULATOR_PROFILE',
      'SIMULATOR_PROFILE must be default or evaluation',
    );
  }
  const defaults = isEvaluation
    ? {
        riders: 100,
        restaurants: 10,
        customers: 300,
        orders: 300,
        timeoutMs: 120000,
        expireEvery: 0,
      }
    : {
        riders: 100,
        restaurants: 10,
        customers: 200,
        orders: 200,
        timeoutMs: 10 * 60 * 1000,
        expireEvery: 25,
      };
  const config = {
    profile: isEvaluation ? 'evaluation' : 'default',
    riders: parseInteger(env, 'SIMULATOR_RIDERS', defaults.riders, 1, 100),
    restaurants: parseInteger(env, 'SIMULATOR_RESTAURANTS', defaults.restaurants, 1, 50),
    customers: parseInteger(env, 'SIMULATOR_CUSTOMERS', defaults.customers, 1, 500),
    orders: parseInteger(env, 'SIMULATOR_ORDERS', defaults.orders, 1, 500),
    concurrency: parseInteger(env, 'SIMULATOR_CONCURRENCY', 8, 1, 20),
    timeoutMs: parseInteger(
      env,
      'SIMULATOR_TIMEOUT_MS',
      defaults.timeoutMs,
      1000,
      60 * 60 * 1000,
    ),
    pollIntervalMs: parseInteger(env, 'SIMULATOR_POLL_INTERVAL_MS', 1000, 500, 5000),
    expireEvery: parseInteger(
      env,
      'SIMULATOR_EXPIRE_EVERY',
      defaults.expireEvery,
      0,
      500,
    ),
    locationIntervalMs: 5000,
    center: {
      lat: env.SIMULATOR_CENTER_LAT === undefined
        ? DEFAULT_CENTER.lat
        : Number(env.SIMULATOR_CENTER_LAT),
      lng: env.SIMULATOR_CENTER_LNG === undefined
        ? DEFAULT_CENTER.lng
        : Number(env.SIMULATOR_CENTER_LNG),
    },
    dryRun: argv.includes('--dry-run'),
  };
  if (config.riders + config.restaurants + config.customers > 500) {
    throw new SimulatorError(
      'ACTOR_LIMIT_EXCEEDED',
      'Combined actor counts cannot exceed the evaluation endpoint limit of 500',
    );
  }
  if (config.orders > config.customers) {
    throw new SimulatorError(
      'CUSTOMER_COUNT_TOO_LOW',
      'Configure at least one customer per order to avoid unrelated idempotent repeats',
    );
  }
  if (
    !Number.isFinite(config.center.lat) ||
    config.center.lat < -90 ||
    config.center.lat > 90 ||
    !Number.isFinite(config.center.lng) ||
    config.center.lng < -180 ||
    config.center.lng > 180
  ) {
    throw new SimulatorError('INVALID_SIMULATOR_CENTER', 'Simulator coordinates are invalid');
  }
  return config;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function mapLimit(values, limit, callback) {
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= values.length) return;
      await callback(values[index], index);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, () => worker()),
  );
}

async function requestJson(baseUrl, route, {
  method = 'GET',
  token,
  body,
  rawBody,
  headers = {},
  signal,
} = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  const abort = () => controller.abort();
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  try {
    const requestHeaders = { ...headers };
    if (token) requestHeaders.Authorization = `Bearer ${token}`;
    if (body !== undefined || rawBody !== undefined) {
      requestHeaders['Content-Type'] = 'application/json';
    }
    const response = await fetch(new URL(route, baseUrl), {
      method,
      headers: requestHeaders,
      body: rawBody !== undefined
        ? rawBody
        : body === undefined
          ? undefined
          : JSON.stringify(body),
      signal: controller.signal,
    });
    let payload = {};
    try {
      payload = await response.json();
    } catch {
      if (response.ok) {
        throw new SimulatorError(
          'INVALID_API_RESPONSE',
          'Local API returned a successful response that was not valid JSON',
        );
      }
    }
    if (!response.ok) {
      throw new SimulatorApiError(response.status, payload.error?.code);
    }
    return payload;
  } catch (error) {
    if (error instanceof SimulatorApiError || error instanceof SimulatorError) {
      throw error;
    }
    if (controller.signal.aborted) {
      throw new SimulatorError('REQUEST_TIMEOUT', 'API request timed out or was cancelled');
    }
    throw new SimulatorError('API_UNAVAILABLE', 'Simulator could not reach the local API');
  } finally {
    clearTimeout(timeout);
    if (signal) signal.removeEventListener('abort', abort);
  }
}

function randomPoint(center, maxDistanceMeters = 1200) {
  const radius = Math.sqrt(Math.random()) * maxDistanceMeters;
  const bearing = Math.random() * Math.PI * 2;
  const angularDistance = radius / 6371000;
  const latitude = (center.lat * Math.PI) / 180;
  const longitude = (center.lng * Math.PI) / 180;
  const destinationLatitude = Math.asin(
    Math.sin(latitude) * Math.cos(angularDistance) +
      Math.cos(latitude) * Math.sin(angularDistance) * Math.cos(bearing),
  );
  const destinationLongitude =
    longitude +
    Math.atan2(
      Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(latitude),
      Math.cos(angularDistance) -
        Math.sin(latitude) * Math.sin(destinationLatitude),
    );
  const longitudeDegrees = (destinationLongitude * 180) / Math.PI;
  return {
    lat: (destinationLatitude * 180) / Math.PI,
    lng: ((longitudeDegrees + 540) % 360) - 180,
  };
}

async function createRunMenuItems(actors, jwtSecret, runId = 'default') {
  const menuItems = new Map();
  for (const [index, actor] of actors.restaurants.entries()) {
    let claims;
    try {
      claims = jwt.verify(actor.token, jwtSecret, { algorithms: ['HS256'] });
    } catch {
      throw new SimulatorError('INVALID_ACTOR_TOKEN', 'Evaluation endpoint returned an invalid token');
    }
    if (claims.role !== 'restaurant' || typeof claims.userId !== 'string') {
      throw new SimulatorError('INVALID_ACTOR_TOKEN', 'Restaurant token has an unexpected role');
    }
    const restaurant = await Restaurant.findOne({
      _id: actor.id,
      userId: claims.userId,
      name:
        runId === 'default'
          ? `Evaluation Restaurant ${index + 1}`
          : `Evaluation ${runId} Restaurant ${index + 1}`,
    });
    if (!restaurant) {
      throw new SimulatorError(
        'EVALUATION_RESTAURANT_MISSING',
        'Evaluation restaurant could not be verified in the local test database',
      );
    }
    let item = restaurant.menuItems.find((menuItem) => menuItem.name === SIMULATOR_MENU_ITEM);
    if (!item) {
      restaurant.menuItems.push({
        name: SIMULATOR_MENU_ITEM,
        price: 10,
        isAvailable: true,
      });
      await restaurant.save();
      item = restaurant.menuItems[restaurant.menuItems.length - 1];
    }
    menuItems.set(String(actor.id), {
      menuItemId: String(item._id),
    });
    console.log(`Prepared simulator menu for evaluation restaurant ${index + 1}`);
  }
  return menuItems;
}

async function verifyLocalRedis() {
  const connection = createRedisConnection({
    connectTimeout: 3000,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
  });
  try {
    await connection.connect();
    await connection.ping();
  } catch {
    throw new SimulatorError(
      'LOCAL_REDIS_UNAVAILABLE',
      'Local Redis did not become available',
    );
  } finally {
    connection.disconnect();
  }
}

function makeWebhookSignature(secret, timestamp, rawBody) {
  const digest = createHmac('sha256', secret)
    .update(String(timestamp))
    .update('.')
    .update(rawBody)
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

function recordError(state, stage, error) {
  state.apiErrors.push({
    stage,
    code: error.code || 'SIMULATOR_ERROR',
    status: error.status || null,
  });
  console.error(`Simulator ${stage} error`, {
    code: error.code || 'SIMULATOR_ERROR',
    status: error.status || undefined,
  });
}

async function createOrder(
  apiBaseUrl,
  actors,
  menuItems,
  state,
  index,
  config,
  paymentSecret,
  signal,
) {
  const customer = actors.customers[index % actors.customers.length];
  const restaurant = actors.restaurants[index % actors.restaurants.length];
  const menuItem = menuItems.get(String(restaurant.id));
  const deliveryLocation = randomPoint(config.center, 1800);
  const idempotencyKey = `sim-${state.runId}-${index + 1}`;
  const created = await requestJson(apiBaseUrl, '/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'Idempotency-Key': idempotencyKey },
    body: {
      restaurantId: restaurant.id,
      deliveryLocation,
      items: [{ menuItemId: menuItem.menuItemId, quantity: 1 }],
    },
    signal,
  });
  const order = created.data.order;
  const runOrder = {
    id: String(order._id),
  };
  state.orders.push(runOrder);
  state.orderById.set(runOrder.id, runOrder);

  const event = {
    id: `evt_sim_${state.runId}_${index + 1}`,
    type: 'payment.succeeded',
    data: { order_id: runOrder.id, amount: order.total },
  };
  const rawBody = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  await requestJson(apiBaseUrl, '/api/payments/webhook', {
    method: 'POST',
    headers: {
      'X-Signature': makeWebhookSignature(paymentSecret, timestamp, rawBody),
    },
    rawBody,
    signal,
  });
  await requestJson(apiBaseUrl, `/api/orders/${runOrder.id}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'ACCEPTED' },
    signal,
  });
  await requestJson(apiBaseUrl, `/api/orders/${runOrder.id}/status`, {
    method: 'POST',
    token: restaurant.token,
    body: { status: 'READY' },
    signal,
  });
}

async function pingRiders(apiBaseUrl, actors, config, state, signal) {
  await mapLimit(actors.riders, config.concurrency, async (rider) => {
    try {
      const coordinates = randomPoint(config.center, 1400);
      await requestJson(apiBaseUrl, `/api/riders/${rider.id}/location`, {
        method: 'POST',
        token: rider.token,
        body: coordinates,
        signal,
      });
    } catch (error) {
      if (!signal.aborted) recordError(state, 'location-ping', error);
    }
  });
}

async function autoAcceptOffers(apiBaseUrl, actors, state, config, signal) {
  await mapLimit(actors.riders, config.concurrency, async (rider) => {
    try {
      const result = await requestJson(
        apiBaseUrl,
        `/api/riders/${rider.id}/offers`,
        { token: rider.token, signal },
      );
      for (const offer of result.offers || []) {
        if (!state.orderById.has(String(offer.order_id))) continue;
        const offerId = String(offer.offer_id);
        if (state.seenOfferIds.has(offerId)) continue;
        state.seenOfferIds.add(offerId);

        if (
          config.expireEvery > 0 &&
          state.seenRunOfferCount % config.expireEvery === config.expireEvery - 1
        ) {
          state.seenRunOfferCount += 1;
          console.log(`Leaving simulator offer ${offerId} to expire naturally`);
          continue;
        }
        state.seenRunOfferCount += 1;
        try {
          await requestJson(
            apiBaseUrl,
            `/api/riders/${rider.id}/offers/${offerId}/accept`,
            { method: 'POST', token: rider.token, signal },
          );
        } catch (error) {
          if (
            !signal.aborted &&
            !['OFFER_EXPIRED', 'OFFER_NOT_PENDING', 'OFFER_NO_LONGER_AVAILABLE',
              'ORDER_NO_LONGER_AVAILABLE'].includes(error.code)
          ) {
            recordError(state, 'offer-accept', error);
          }
        }
      }
    } catch (error) {
      if (!signal.aborted) recordError(state, 'offer-poll', error);
    }
  });
}

async function runDispatchPump(apiBaseUrl, actors, state, config, signal, control) {
  while (!control.stop && !signal.aborted) {
    await autoAcceptOffers(apiBaseUrl, actors, state, config, signal);
    if (!control.stop && !signal.aborted) await sleep(config.pollIntervalMs);
  }
}

async function collectMetrics(state, actors, queue) {
  const orderIds = state.orders.map((order) => new mongoose.Types.ObjectId(order.id));
  if (orderIds.length === 0) {
    return {
      totalOrders: 0,
      assignedOrders: 0,
      unassignedOrders: 0,
      duplicateAssignments: 0,
      capacityViolations: 0,
      expiredOffers: 0,
      outboxErrors: 0,
      averageDispatchLatencyMs: null,
      p95DispatchLatencyMs: null,
      latencySampleCount: 0,
      workerErrors: 0,
    };
  }

  const [orders, offers, readyEvents, riders, outboxEvents] = await Promise.all([
    Order.find({ _id: { $in: orderIds } })
      .select('_id assignedRiderId')
      .lean(),
    Offer.find({ orderId: { $in: orderIds } })
      .select('_id orderId riderId status respondedAt')
      .lean(),
    OrderEvent.find({ orderId: { $in: orderIds }, toStatus: 'READY' })
      .select('orderId createdAt')
      .lean(),
    Rider.find({ _id: { $in: actors.riders.map((rider) => rider.id) } })
      .select('_id capacity activeOrderCount reservedOfferCount')
      .lean(),
    OutboxEvent.find({ 'payload.orderId': { $in: orderIds } })
      .select('_id lastError')
      .lean(),
  ]);
  const acceptedCounts = new Map();
  for (const offer of offers) {
    if (offer.status === 'ACCEPTED') {
      const orderId = String(offer.orderId);
      acceptedCounts.set(orderId, (acceptedCounts.get(orderId) || 0) + 1);
    }
  }
  const duplicateAssignments = [...acceptedCounts.values()].filter((count) => count > 1).length;
  const assignedOrders = orders.filter((order) => order.assignedRiderId).length;
  const readyTimeByOrder = new Map(
    readyEvents.map((event) => [String(event.orderId), event.createdAt.getTime()]),
  );
  const latencies = offers
    .filter((offer) => offer.status === 'ACCEPTED' && offer.respondedAt)
    .map((offer) => {
      const readyAt = readyTimeByOrder.get(String(offer.orderId));
      return readyAt === undefined
        ? null
        : Math.max(0, offer.respondedAt.getTime() - readyAt);
    })
    .filter((latency) => latency !== null)
    .sort((left, right) => left - right);
  const averageDispatchLatencyMs = latencies.length
    ? Math.round((latencies.reduce((sum, latency) => sum + latency, 0) / latencies.length) * 100) / 100
    : null;
  const p95Index = latencies.length ? Math.ceil(latencies.length * 0.95) - 1 : -1;
  const orderIdStrings = new Set(state.orders.map((order) => order.id));
  const offerIdStrings = new Set(offers.map((offer) => String(offer._id)));
  const outboxEventIds = new Set(outboxEvents.map((event) => String(event._id)));
  const failedJobs = await queue.getJobs(['failed'], 0, 4999);
  const workerErrors = failedJobs.filter((job) => {
    const jobOrderId = job.data?.orderId || job.data?.payload?.orderId;
    return (
      orderIdStrings.has(String(jobOrderId)) ||
      offerIdStrings.has(String(job.data?.offerId)) ||
      outboxEventIds.has(String(job.data?.outboxEventId))
    );
  }).length;
  const capacityViolations = riders.filter(
    (rider) =>
      (rider.activeOrderCount || 0) + (rider.reservedOfferCount || 0) > rider.capacity,
  ).length;

  return {
    totalOrders: orders.length,
    assignedOrders,
    unassignedOrders: orders.length - assignedOrders,
    duplicateAssignments,
    capacityViolations,
    expiredOffers: offers.filter((offer) => offer.status === 'EXPIRED').length,
    outboxErrors: outboxEvents.filter((event) => Boolean(event.lastError)).length,
    averageDispatchLatencyMs,
    p95DispatchLatencyMs: p95Index < 0 ? null : latencies[p95Index],
    latencySampleCount: latencies.length,
    workerErrors,
  };
}

function formatMetric(value, suffix = '') {
  return value === null || value === undefined ? 'N/A (no samples)' : `${value}${suffix}`;
}

function printReport(report) {
  console.log('\nTomato Live simulator report');
  console.log(`Run ID: ${report.runId}`);
  console.log(`Total Orders: ${report.metrics.totalOrders}`);
  console.log(`Assigned Orders: ${report.metrics.assignedOrders}`);
  console.log(`Unassigned Orders: ${report.metrics.unassignedOrders}`);
  console.log(`Duplicate Assignments: ${report.metrics.duplicateAssignments}`);
  console.log(`Capacity Violations: ${report.metrics.capacityViolations}`);
  console.log(`Expired Offers: ${report.metrics.expiredOffers}`);
  console.log(
    `Average Dispatch Latency: ${formatMetric(report.metrics.averageDispatchLatencyMs, ' ms')}`,
  );
  console.log(
    `P95 Dispatch Latency: ${formatMetric(report.metrics.p95DispatchLatencyMs, ' ms')}`,
  );
  console.log(`Worker Errors: ${report.metrics.workerErrors}`);
  console.log(`Outbox Publication Errors: ${report.metrics.outboxErrors}`);
  console.log(`Report file: ${report.reportPath}`);
}

async function persistReport(report) {
  const reportDirectory = path.join(PROJECT_ROOT, 'reports');
  await fs.mkdir(reportDirectory, { recursive: true });
  const reportPath = path.join(reportDirectory, `simulator-report-${report.runId}.json`);
  await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  return reportPath;
}

async function runSimulation(config, env = process.env) {
  const apiBaseUrl = env.SIMULATOR_BASE_URL || 'http://127.0.0.1:3000';
  assertSafeEnvironment(env, apiBaseUrl);
  const runId = `sim-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const state = {
    runId,
    orders: [],
    orderById: new Map(),
    seenOfferIds: new Set(),
    seenRunOfferCount: 0,
    apiErrors: [],
    orderCreationErrors: [],
  };
  const controller = new AbortController();
  const control = { stop: false };
  const startedAt = Date.now();
  let queue;
  let locationTimer;
  let locationPingPromise = Promise.resolve();
  let locationPingRunning = false;
  let dispatchPump;
  let report;

  try {
    await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 5000 });
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') {
      throw new SimulatorError(
        'REPLICA_SET_REQUIRED',
        'Simulator order transactions require a MongoDB replica set',
      );
    }
    await verifyLocalRedis();
    queue = getDispatchQueue();
    await queue.waitUntilReady();
    const redisClient = await queue.client;
    await redisClient.ping();
    console.log(`Starting ${config.profile} simulation ${runId}`);
    console.log('Provisioning evaluation-only actors through POST /api/eval/actors');

    const actors = await requestJson(apiBaseUrl, '/api/eval/actors', {
      method: 'POST',
      body: {
        riders: config.riders,
        restaurants: config.restaurants,
        customers: config.customers,
        near: config.center,
        rider_capacity: 3,
        run_id: runId,
      },
      signal: controller.signal,
    });
    if (
      actors.riders?.length !== config.riders ||
      actors.restaurants?.length !== config.restaurants ||
      actors.customers?.length !== config.customers
    ) {
      throw new SimulatorError('ACTOR_PROVISIONING_FAILED', 'Evaluation endpoint returned incomplete actors');
    }

    const menuItems = await createRunMenuItems(actors, env.JWT_SECRET, runId);
    await pingRiders(apiBaseUrl, actors, config, state, controller.signal);
    locationTimer = setInterval(() => {
      if (locationPingRunning || controller.signal.aborted) return;
      locationPingRunning = true;
      locationPingPromise = pingRiders(
        apiBaseUrl,
        actors,
        config,
        state,
        controller.signal,
      ).finally(() => {
        locationPingRunning = false;
      });
    }, config.locationIntervalMs);

    dispatchPump = runDispatchPump(
      apiBaseUrl,
      actors,
      state,
      config,
      controller.signal,
      control,
    );
    const deadline = startedAt + config.timeoutMs;
    const orderIndexes = Array.from({ length: config.orders }, (_, index) => index);
    console.log(
      `Creating and paying ${config.orders} orders with concurrency ${config.concurrency}`,
    );
    await mapLimit(orderIndexes, config.concurrency, async (index) => {
      if (Date.now() >= deadline) {
        state.orderCreationErrors.push({
          orderNumber: index + 1,
          code: 'SIMULATION_DEADLINE_REACHED',
          status: null,
        });
        return;
      }
      try {
        await createOrder(
          apiBaseUrl,
          actors,
          menuItems,
          state,
          index,
          config,
          env.PAYMENT_WEBHOOK_SECRET,
          controller.signal,
        );
      } catch (error) {
        state.orderCreationErrors.push({
          orderNumber: index + 1,
          code: error.code || 'ORDER_SETUP_FAILED',
          status: error.status || null,
        });
        console.error(`Simulator order ${index + 1} setup failed`, {
          code: error.code || 'ORDER_SETUP_FAILED',
          status: error.status || undefined,
        });
      }
    });
    console.log(`Created ${state.orders.length} orders; waiting for dispatch outcomes`);

    while (Date.now() < deadline && state.orders.length > 0) {
      const assigned = await Order.countDocuments({
        _id: { $in: state.orders.map((order) => order.id) },
        assignedRiderId: { $ne: null },
      });
      if (assigned >= state.orders.length) break;
      await sleep(config.pollIntervalMs);
    }
    control.stop = true;
    controller.abort();
    if (dispatchPump) await dispatchPump;
    await locationPingPromise;

    const metrics = await collectMetrics(state, actors, queue);
    report = {
      runId,
      profile: config.profile,
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      configuration: {
        riders: config.riders,
        restaurants: config.restaurants,
        customers: config.customers,
        requestedOrders: config.orders,
        concurrency: config.concurrency,
        timeoutMs: config.timeoutMs,
        riderLocationIntervalMs: config.locationIntervalMs,
        offerExpiryEvery: config.expireEvery,
        pollIntervalMs: config.pollIntervalMs,
      },
      metrics,
      apiErrors: state.apiErrors,
      orderCreationErrors: state.orderCreationErrors,
    };
    report.reportPath = await persistReport(report);
    printReport(report);
    return report;
  } finally {
    control.stop = true;
    if (locationTimer) clearInterval(locationTimer);
    controller.abort();
    if (dispatchPump) await Promise.allSettled([dispatchPump]);
    await Promise.allSettled([locationPingPromise]);
    if (queue) await closeDispatchQueue();
    if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
    console.log('Simulator stopped without deleting database or queue data');
  }
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const config = buildConfig(argv, env);
  if (config.dryRun) {
    console.log('Dry run only; no actors, orders, locations, payments, or queue jobs were created.');
    console.log(JSON.stringify({
      profile: config.profile,
      riders: config.riders,
      restaurants: config.restaurants,
      customers: config.customers,
      orders: config.orders,
      concurrency: config.concurrency,
      timeoutMs: config.timeoutMs,
      riderLocationIntervalMs: config.locationIntervalMs,
      expireEvery: config.expireEvery,
    }, null, 2));
    return null;
  }
  try {
    return await runSimulation(config, env);
  } catch (error) {
    const unavailableMongo = error.name === 'MongooseServerSelectionError';
    console.error('Simulator stopped', {
      code: error.code || (unavailableMongo ? 'LOCAL_MONGODB_UNAVAILABLE' : 'SIMULATOR_FAILED'),
      message: unavailableMongo
        ? 'Local MongoDB did not become available; no simulation data was created'
        : error.message,
    });
    process.exitCode = 1;
    return null;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('Simulator configuration failed', {
      code: error.code || 'SIMULATOR_FAILED',
      message: error.message,
    });
    process.exitCode = 1;
  });
}

module.exports = {
  assertSafeEnvironment,
  buildConfig,
  createRunMenuItems,
  getLocalTestDatabaseName,
  main,
  requestJson,
  randomPoint,
  runSimulation,
};
