const mongoose = require('mongoose');
const {
  startOutboxProcessor,
  stopOutboxProcessor,
} = require('./modules/dispatch/dispatch.service');
const { closeDispatchQueue } = require('./queues/dispatch.queue');
const { closeTrackingConnections } = require('./modules/tracking/tracking.service');

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log('Outbox processor shutdown started', { signal });
  await stopOutboxProcessor();
  await closeDispatchQueue();
  await closeTrackingConnections();
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  console.log('Outbox processor shutdown complete');
  process.exit(0);
}

async function main() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required');
  }
  await mongoose.connect(process.env.MONGODB_URI);
  startOutboxProcessor();
  console.log('Outbox processor started');
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

main().catch((error) => {
  console.error('Outbox processor startup failed', {
    code: error.code || 'OUTBOX_STARTUP_FAILED',
  });
  process.exit(1);
});
