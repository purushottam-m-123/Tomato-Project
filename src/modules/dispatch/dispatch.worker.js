const { Worker } = require('bullmq');
const { DISPATCH_QUEUE_NAME } = require('../../queues/dispatch.queue');
const { createRedisConnection, connectRedis } = require('../../config/redis');
const {
  dispatchWorkerHandler,
  recoverPendingOfferTimeouts,
  retryDelayMs,
} = require('./dispatch.service');

let worker;
let workerConnection;
let recoveryTimer;

async function createDispatchWorker() {
  workerConnection = createRedisConnection();
  await connectRedis(workerConnection);
  await recoverPendingOfferTimeouts();
  recoveryTimer = setInterval(() => {
    recoverPendingOfferTimeouts().catch((error) => {
      console.error('Pending offer timeout recovery failed', {
        code: error.code || 'OFFER_RECOVERY_FAILED',
      });
    });
  }, Number(process.env.OFFER_RECOVERY_INTERVAL_MS || 10000));
  recoveryTimer.unref();
  worker = new Worker(DISPATCH_QUEUE_NAME, dispatchWorkerHandler, {
    connection: workerConnection,
    concurrency: Number(process.env.DISPATCH_WORKER_CONCURRENCY || 5),
    settings: {
      backoffStrategy: (attemptsMade, type) =>
        type === 'bounded-exponential' ? retryDelayMs(attemptsMade) : -1,
    },
  });

  worker.on('completed', (job) => {
    console.log('Dispatch job completed', {
      jobId: job.id,
      eventType: job.data?.eventType,
    });
  });
  worker.on('failed', (job, error) => {
    console.error('Dispatch job failed', {
      jobId: job?.id,
      attemptsMade: job?.attemptsMade,
      code: error.code || 'DISPATCH_JOB_FAILED',
    });
  });
  worker.on('error', (error) => {
    console.error('Dispatch worker error', {
      code: error.code || 'DISPATCH_WORKER_ERROR',
    });
  });
  return worker;
}

async function closeDispatchWorker() {
  if (recoveryTimer) {
    clearInterval(recoveryTimer);
    recoveryTimer = null;
  }
  if (worker) {
    await worker.close();
    worker = null;
  }
  if (workerConnection) {
    await workerConnection.quit();
    workerConnection = null;
  }
}

module.exports = {
  createDispatchWorker,
  closeDispatchWorker,
};
