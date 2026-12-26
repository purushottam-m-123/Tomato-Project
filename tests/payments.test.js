const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const WebhookEvent = require('../models/WebhookEvent');
const paymentRoutes = require('../src/modules/payments/payment.routes');
const { verifySignature } = require('../src/modules/payments/payment.controller');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const secret = 'whsec_aiopen_r2_test';

function signatureFor(rawBody, timestamp) {
  const digest = createHmac('sha256', secret)
    .update(String(timestamp))
    .update('.')
    .update(rawBody)
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

async function withServer(callback) {
  const app = express();
  app.use('/api/payments', paymentRoutes);
  await callback(app);
}

async function postWebhook(app, event, options = {}) {
  const rawBody = options.rawBody || Buffer.from(JSON.stringify(event));
  const timestamp =
    options.timestamp === undefined
      ? Math.floor(Date.now() / 1000)
      : options.timestamp;
  const signature =
    options.signature === undefined
      ? signatureFor(rawBody, timestamp)
      : options.signature;

  return request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signature)
    .send(rawBody.toString('utf8'));
}

test('valid HMAC signature is verified against the exact raw request bytes', () => {
  const previousSecret = process.env.PAYMENT_WEBHOOK_SECRET;
  process.env.PAYMENT_WEBHOOK_SECRET = secret;
  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const rawBody = Buffer.from('{\n  "type": "payment.succeeded"\n}');
    assert.doesNotThrow(() =>
      verifySignature(rawBody, signatureFor(rawBody, timestamp)),
    );
    assert.throws(
      () =>
        verifySignature(
          Buffer.from('{"type":"payment.succeeded"}'),
          signatureFor(rawBody, timestamp),
        ),
      { code: 'INVALID_SIGNATURE' },
    );
  } finally {
    if (previousSecret === undefined) {
      delete process.env.PAYMENT_WEBHOOK_SECRET;
    } else {
      process.env.PAYMENT_WEBHOOK_SECRET = previousSecret;
    }
  }
});

test('endpoint rejects forged and stale signatures before database access', async () => {
  const previousSecret = process.env.PAYMENT_WEBHOOK_SECRET;
  process.env.PAYMENT_WEBHOOK_SECRET = secret;
  const event = {
    id: 'evt_signature_test',
    type: 'payment.succeeded',
    data: { order_id: new mongoose.Types.ObjectId().toString(), amount: 500 },
  };

  try {
    await withServer(async (app) => {
      const forged = await postWebhook(app, event, {
        signature: `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`,
      });
      assert.equal(forged.status, 401);
      assert.equal(forged.body.error.code, 'INVALID_SIGNATURE');

      const staleTimestamp = Math.floor(Date.now() / 1000) - 600;
      const stale = await postWebhook(app, event, {
        timestamp: staleTimestamp,
      });
      assert.equal(stale.status, 401);
      assert.equal(stale.body.error.code, 'STALE_SIGNATURE');

      const unsupported = await postWebhook(app, {
        ...event,
        type: 'payment.failed',
      });
      assert.equal(unsupported.status, 400);
      assert.equal(unsupported.body.error.code, 'INVALID_WEBHOOK_EVENT');
    });
  } finally {
    if (previousSecret === undefined) {
      delete process.env.PAYMENT_WEBHOOK_SECRET;
    } else {
      process.env.PAYMENT_WEBHOOK_SECRET = previousSecret;
    }
  }
});

const paymentIntegrationTest = process.env.MONGODB_URI ? test : test.skip;

paymentIntegrationTest(
  'payment webhook updates payment/order atomically and rejects duplicates and mismatches',
  async () => {
    const previousSecret = process.env.PAYMENT_WEBHOOK_SECRET;
    const testDatabase = `tomato_payments_test_${process.pid}_${Date.now()}`;
    process.env.PAYMENT_WEBHOOK_SECRET = secret;

    try {
      await connectReplicaSet(testDatabase);
      await Promise.all([Order.init(), Payment.init(), WebhookEvent.init()]);

      const customerId = new mongoose.Types.ObjectId();
      const restaurantId = new mongoose.Types.ObjectId();
      const makeOrder = async () =>
        Order.create({
          customerId,
          restaurantId,
          items: [
            {
              menuItemId: new mongoose.Types.ObjectId(),
              name: 'Paid item',
              quantity: 1,
              unitPrice: 500,
            },
          ],
          total: 500,
          status: 'PLACED',
          paymentStatus: 'PENDING',
          assignedRiderId: null,
        });

      const orderWithExistingPayment = await makeOrder();
      await Payment.create({
        orderId: orderWithExistingPayment._id,
        amount: 500,
        status: 'PENDING',
      });
      const concurrentOrder = await makeOrder();
      const unknownOrderId = new mongoose.Types.ObjectId().toString();

      await withServer(async (app) => {
        const validEvent = {
          id: 'evt_valid_payment',
          type: 'payment.succeeded',
          data: {
            order_id: orderWithExistingPayment._id.toString(),
            amount: 500,
          },
        };
        const valid = await postWebhook(app, validEvent, {
          rawBody: Buffer.from(
            '{\n  "id": "evt_valid_payment",\n  "type": "payment.succeeded",\n  "data": { "order_id": "' +
              orderWithExistingPayment._id.toString() +
              '", "amount": 500 }\n}',
          ),
        });
        assert.equal(valid.status, 200);
        assert.deepEqual(valid.body, {
          data: {
            eventId: 'evt_valid_payment',
            orderId: orderWithExistingPayment._id.toString(),
            paymentStatus: 'PAID',
          },
        });
        assert.equal(
          (await Order.findById(orderWithExistingPayment._id)).paymentStatus,
          'PAID',
        );
        const updatedPayment = await Payment.findOne({
          orderId: orderWithExistingPayment._id,
        });
        assert.equal(updatedPayment.status, 'SUCCEEDED');
        assert.equal(updatedPayment.providerEventId, 'evt_valid_payment');
        assert.ok(
          (await WebhookEvent.findOne({ eventId: 'evt_valid_payment' })).processedAt,
        );

        const duplicate = await postWebhook(app, validEvent);
        assert.equal(duplicate.status, 409);
        assert.equal(duplicate.body.error.code, 'WEBHOOK_EVENT_REPLAYED');

        const wrongAmount = await postWebhook(app, {
          id: 'evt_wrong_amount',
          type: 'payment.succeeded',
          data: {
            order_id: orderWithExistingPayment._id.toString(),
            amount: 499,
          },
        });
        assert.equal(wrongAmount.status, 409);
        assert.equal(wrongAmount.body.error.code, 'PAYMENT_AMOUNT_MISMATCH');
        assert.equal(await WebhookEvent.countDocuments({ eventId: 'evt_wrong_amount' }), 0);

        const unknownOrder = await postWebhook(app, {
          id: 'evt_unknown_order',
          type: 'payment.succeeded',
          data: { order_id: unknownOrderId, amount: 500 },
        });
        assert.equal(unknownOrder.status, 404);
        assert.equal(unknownOrder.body.error.code, 'ORDER_NOT_FOUND');

        const concurrentEvent = {
          id: 'evt_concurrent_delivery',
          type: 'payment.succeeded',
          data: { order_id: concurrentOrder._id.toString(), amount: 500 },
        };
        const concurrentResponses = await Promise.all([
          postWebhook(app, concurrentEvent),
          postWebhook(app, concurrentEvent),
        ]);
        assert.deepEqual(
          concurrentResponses.map((response) => response.status).sort(),
          [200, 409],
        );
        assert.equal(
          await WebhookEvent.countDocuments({ eventId: concurrentEvent.id }),
          1,
        );
        assert.equal(
          await Payment.countDocuments({ orderId: concurrentOrder._id }),
          1,
        );
        assert.equal((await Order.findById(concurrentOrder._id)).paymentStatus, 'PAID');
      });
    } finally {
      await closeTestDatabase();
      if (previousSecret === undefined) {
        delete process.env.PAYMENT_WEBHOOK_SECRET;
      } else {
        process.env.PAYMENT_WEBHOOK_SECRET = previousSecret;
      }
    }
  },
  120000,
);
