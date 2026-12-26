const express = require('express');
const mongoose = require('mongoose');
const authRoutes = require('./modules/auth/auth.routes');
const orderRoutes = require('./modules/orders/order.routes');
const paymentRoutes = require('./modules/payments/payment.routes');
const riderRoutes = require('./modules/riders/rider.routes');
const offerRoutes = require('./modules/dispatch/offer.routes');
const trackingRoutes = require('./modules/tracking/tracking.routes');
const supportRoutes = require('./modules/support/support.routes');
const evalRoutes = require('./modules/eval/eval.routes');
const swaggerDocs = require('./docs/swagger');

const app = express();
app.get('/health', (_req, res) => {
  return res.status(200).json({ status: 'ok' });
});
app.use('/docs', swaggerDocs.serve, swaggerDocs.setup);
app.use('/api/auth', authRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/orders', trackingRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/riders', riderRoutes);
app.use('/api/riders', offerRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/eval', evalRoutes);

async function main() {
  if (!process.env.MONGODB_URI) {
    throw new Error('MONGODB_URI is required');
  }
  await mongoose.connect(process.env.MONGODB_URI);
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => {
    console.log('API server started', { port });
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error('API startup failed', {
      code: error.code || 'API_STARTUP_FAILED',
    });
    process.exit(1);
  });
}

module.exports = app;
