const { Queue } = require('bullmq');
const { createRedisConnection, connectRedis } = require('../config/redis');

const DISPATCH_QUEUE_NAME = 'order-dispatch';

let producerConnection;
let dispatchQueue;

function getDispatchQueue() {
  if (!dispatchQueue) {
    producerConnection = createRedisConnection();
    dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: producerConnection,
      defaultJobOptions: {
        attempts: 8,
        backoff: { type: 'bounded-exponential', delay: 2000 },
        removeOnComplete: { age: 24 * 60 * 60, count: 1000 },
        removeOnFail: { age: 7 * 24 * 60 * 60, count: 5000 },
      },
    });
  }
  return dispatchQueue;
}

async function enqueueDispatch(outboxEvent) {
  const queue = getDispatchQueue();
  await connectRedis(producerConnection);
  return queue.add(
    'dispatch-order-ready',
    {
      outboxEventId: String(outboxEvent._id),
      eventType: outboxEvent.eventType,
      payload: outboxEvent.payload,
    },
    {
      jobId: `dispatch-${String(outboxEvent._id)}`,
    },
  );
}

async function enqueueRetryDispatch(orderId, retryCount, delay) {
  const queue = getDispatchQueue();
  await connectRedis(producerConnection);
  return queue.add(
    'retry-order-dispatch',
    { orderId: String(orderId), retryCount },
    {
      jobId: `dispatch-retry-${String(orderId)}-${retryCount}`,
      delay,
    },
  );
}

async function enqueueOfferTimeout(offer) {
  const queue = getDispatchQueue();
  await connectRedis(producerConnection);
  return queue.add(
    'offer-timeout',
    { offerId: String(offer._id) },
    {
      jobId: `offer-timeout-${String(offer._id)}-${offer.timeoutAttempt || 0}`,
      delay: Math.max(0, new Date(offer.expiresAt).getTime() - Date.now()),
    },
  );
}

async function closeDispatchQueue() {
  if (dispatchQueue) {
    await dispatchQueue.close();
    dispatchQueue = null;
  }
  if (producerConnection) {
    await producerConnection.quit();
    producerConnection = null;
  }
}

module.exports = {
  DISPATCH_QUEUE_NAME,
  getDispatchQueue,
  enqueueDispatch,
  enqueueRetryDispatch,
  enqueueOfferTimeout,
  closeDispatchQueue,
};
