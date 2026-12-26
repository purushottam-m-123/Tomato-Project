const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const OutboxEvent = require('../models/OutboxEvent');
const {
  retryDelayMs,
  dispatchWorkerHandler,
} = require('../src/modules/dispatch/dispatch.service');
const {
  DISPATCH_QUEUE_NAME,
  getDispatchQueue,
  closeDispatchQueue,
} = require('../src/queues/dispatch.queue');

test('dispatch queue uses exponential bounded retries', () => {
  assert.equal(retryDelayMs(1), 2000);
  assert.equal(retryDelayMs(2), 4000);
  assert.ok(retryDelayMs(20) <= 60 * 1000);
  assert.equal(DISPATCH_QUEUE_NAME, 'order-dispatch');
});

test('outbox model exposes publication retry fields and ready-event index', () => {
  assert.ok(OutboxEvent.schema.path('processedAt'));
  assert.ok(OutboxEvent.schema.path('attempts'));
  assert.ok(OutboxEvent.schema.path('lastAttemptAt'));
  assert.ok(OutboxEvent.schema.path('nextAttemptAt'));
  assert.ok(OutboxEvent.schema.path('lastError'));
  assert.ok(
    OutboxEvent.schema
      .indexes()
      .some(([keys]) => keys.processedAt === 1 && keys.nextAttemptAt === 1),
  );
});

test('dispatch worker handler rejects unsupported jobs without a database connection', async () => {
  await assert.rejects(
    dispatchWorkerHandler({
      id: 'unsupported',
      name: 'another-job',
      data: {},
    }),
  );
});

test(
  'BullMQ queue connects and enqueues an idempotent dispatch job',
  { skip: !process.env.REDIS_URL, timeout: 30000 },
  async () => {
    const queue = getDispatchQueue();
    try {
      await queue.waitUntilReady();
      const outboxEvent = {
        _id: new mongoose.Types.ObjectId(),
        eventType: 'ORDER_READY_FOR_DISPATCH',
        payload: { orderId: new mongoose.Types.ObjectId().toString() },
      };
      const first = await queue.add(
        'dispatch-order-ready',
        outboxEvent,
        { jobId: `dispatch-test-${outboxEvent._id}` },
      );
      const second = await queue.add(
        'dispatch-order-ready',
        outboxEvent,
        { jobId: `dispatch-test-${outboxEvent._id}` },
      );
      assert.equal(first.id, second.id);
      await first.remove();
    } finally {
      await closeDispatchQueue();
    }
  },
);
