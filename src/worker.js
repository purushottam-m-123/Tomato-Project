const mongoose = require('mongoose');
const {
  createDispatchWorker,
  closeDispatchWorker,
} = require('./modules/dispatch/dispatch.worker');

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log('Worker shutdown started', { signal });
  await closeDispatchWorker();
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  console.log('Worker shutdown complete');
  process.exit(0);
}

async function main() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required');
  }
  await mongoose.connect(process.env.MONGODB_URI);
  await createDispatchWorker();
  console.log('Dispatch worker started', {
    queue: 'order-dispatch',
  });
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

main().catch((error) => {
  console.error('Dispatch worker startup failed', {
    code: error.code || 'WORKER_STARTUP_FAILED',
  });
  process.exit(1);
});
