const { EventEmitter } = require('node:events');

const validEnvironment = {
  MONGODB_URI: 'mongodb+srv://example.invalid/tomato',
  REDIS_URL: 'rediss://redis.example.invalid:6379',
  JWT_SECRET: 'test-jwt-secret-that-is-at-least-32-bytes',
  PAYMENT_WEBHOOK_SECRET: 'test-payment-secret',
  ENABLE_EVAL_ENDPOINT: 'true',
  NODE_ENV: 'production',
  PORT: '4317',
};

function createHarness({ workerFailure } = {}) {
  jest.resetModules();
  const timeline = [];
  const mongoose = {
    connection: { readyState: 0 },
    connect: jest.fn(async () => {
      timeline.push('mongo-connect');
      mongoose.connection.readyState = 1;
    }),
    disconnect: jest.fn(async () => {
      timeline.push('mongo-disconnect');
      mongoose.connection.readyState = 0;
    }),
  };
  const server = new EventEmitter();
  server.listening = false;
  server.close = jest.fn((callback) => {
    timeline.push('http-close');
    server.listening = false;
    callback();
  });
  server.closeIdleConnections = jest.fn();
  server.closeAllConnections = jest.fn();
  const app = {
    listen: jest.fn((port, host) => {
      timeline.push(`listen:${host}:${port}`);
      server.listening = true;
      return server;
    }),
  };
  const worker = { waitUntilReady: jest.fn(async () => timeline.push('worker-ready')) };
  const dependencies = {
    createDispatchWorker: jest.fn(async () => {
      timeline.push('create-worker');
      if (workerFailure) {
        throw workerFailure;
      }
      return worker;
    }),
    closeDispatchWorker: jest.fn(async () => timeline.push('close-worker')),
    startOutboxProcessor: jest.fn(() => timeline.push('start-outbox')),
    stopOutboxProcessor: jest.fn(async () => timeline.push('stop-outbox')),
    recoverReadyDispatchOrders: jest.fn(async () => timeline.push('recover-ready')),
    closeDispatchQueue: jest.fn(async () => timeline.push('close-queue')),
    closeTrackingConnections: jest.fn(async () => timeline.push('close-tracking')),
  };

  jest.doMock('mongoose', () => mongoose);
  jest.doMock('../src/api', () => app);
  jest.doMock('../src/modules/dispatch/dispatch.worker', () => ({
    createDispatchWorker: dependencies.createDispatchWorker,
    closeDispatchWorker: dependencies.closeDispatchWorker,
  }));
  jest.doMock('../src/modules/dispatch/dispatch.service', () => ({
    startOutboxProcessor: dependencies.startOutboxProcessor,
    stopOutboxProcessor: dependencies.stopOutboxProcessor,
    recoverReadyDispatchOrders: dependencies.recoverReadyDispatchOrders,
  }));
  jest.doMock('../src/queues/dispatch.queue', () => ({
    closeDispatchQueue: dependencies.closeDispatchQueue,
  }));
  jest.doMock('../src/modules/tracking/tracking.service', () => ({
    closeTrackingConnections: dependencies.closeTrackingConnections,
  }));

  return {
    ...require('../src/free'),
    app,
    dependencies,
    mongoose,
    server,
    timeline,
    worker,
  };
}

describe('Render Free combined service startup', () => {
  test('allows production evaluation configuration and binds after workers are ready', async () => {
    const harness = createHarness();
    expect(() => harness.validateEnvironment(validEnvironment)).not.toThrow();

    await harness.startFreeService(validEnvironment);

    expect(harness.mongoose.connect).toHaveBeenCalledWith(
      validEnvironment.MONGODB_URI,
    );
    expect(harness.worker.waitUntilReady).toHaveBeenCalledTimes(1);
    expect(harness.timeline).toEqual([
      'mongo-connect',
      'create-worker',
      'worker-ready',
      'recover-ready',
      'start-outbox',
      'listen:0.0.0.0:4317',
    ]);
  });

  test('runs shutdown once and closes each resource in order', async () => {
    const harness = createHarness();
    await harness.startFreeService(validEnvironment);

    await Promise.all([
      harness.shutdown('SIGTERM'),
      harness.shutdown('SIGINT'),
    ]);

    expect(harness.timeline.slice(-6)).toEqual([
      'http-close',
      'stop-outbox',
      'close-worker',
      'close-queue',
      'close-tracking',
      'mongo-disconnect',
    ]);
    expect(harness.dependencies.stopOutboxProcessor).toHaveBeenCalledTimes(1);
    expect(harness.mongoose.disconnect).toHaveBeenCalledTimes(1);
  });

  test('cleans up MongoDB and partially started workers when startup fails', async () => {
    const harness = createHarness({
      workerFailure: new Error('Redis unavailable'),
    });

    await expect(harness.startFreeService(validEnvironment)).rejects.toThrow(
      'Redis unavailable',
    );

    expect(harness.app.listen).not.toHaveBeenCalled();
    expect(harness.dependencies.closeDispatchWorker).toHaveBeenCalledTimes(1);
    expect(harness.mongoose.disconnect).toHaveBeenCalledTimes(1);
  });

  test('rejects missing deployment variables before connecting', async () => {
    const harness = createHarness();

    await expect(
      harness.startFreeService({ ...validEnvironment, REDIS_URL: '' }),
    ).rejects.toThrow('REDIS_URL');

    expect(harness.mongoose.connect).not.toHaveBeenCalled();
  });
});
