const mongoose = require('mongoose');
const Order = require('../../../models/Order');
const Payment = require('../../../models/Payment');
const WebhookEvent = require('../../../models/WebhookEvent');

const ORDER_ID_PATTERN = /^[a-f\d]{24}$/i;

class PaymentWebhookError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'PaymentWebhookError';
    this.status = status;
    this.code = code;
  }
}

function toCents(amount) {
  return Math.round(amount * 100);
}

async function processPaymentSucceeded(event) {
  const session = await Order.db.startSession();
  let processedOrderId;
  const amountCents = toCents(event.data.amount);

  try {
    await session.withTransaction(async () => {
      const replay = await WebhookEvent.findOne({ eventId: event.id }).session(session);
      if (replay) {
        throw new PaymentWebhookError(
          409,
          'WEBHOOK_EVENT_REPLAYED',
          'This webhook event has already been processed',
        );
      }

      if (!ORDER_ID_PATTERN.test(event.data.order_id)) {
        throw new PaymentWebhookError(404, 'ORDER_NOT_FOUND', 'Order was not found');
      }

      const order = await Order.findById(
        new mongoose.Types.ObjectId(event.data.order_id),
      ).session(session);
      if (!order) {
        throw new PaymentWebhookError(404, 'ORDER_NOT_FOUND', 'Order was not found');
      }

      if (toCents(order.total) !== amountCents) {
        throw new PaymentWebhookError(
          409,
          'PAYMENT_AMOUNT_MISMATCH',
          'Webhook amount does not match the order total',
        );
      }
      if (order.paymentStatus === 'REFUNDED') {
        throw new PaymentWebhookError(
          409,
          'PAYMENT_STATE_CONFLICT',
          'A refunded order cannot be marked as paid',
        );
      }

      const payment = await Payment.findOne({ orderId: order._id })
        .sort({ createdAt: -1 })
        .session(session);
      if (payment && toCents(payment.amount) !== amountCents) {
        throw new PaymentWebhookError(
          409,
          'PAYMENT_RECORD_MISMATCH',
          'Stored payment amount does not match the order total',
        );
      }
      if (payment && payment.status === 'REFUNDED') {
        throw new PaymentWebhookError(
          409,
          'PAYMENT_STATE_CONFLICT',
          'A refunded payment cannot be marked as succeeded',
        );
      }

      const processedAt = new Date();
      await WebhookEvent.create(
        [
          {
            eventId: event.id,
            type: event.type,
            processedAt,
          },
        ],
        { session },
      );

      if (payment) {
        const paymentUpdate = await Payment.updateOne(
          {
            _id: payment._id,
            status: payment.status,
          },
          {
            $set: {
              status: 'SUCCEEDED',
              providerEventId: event.id,
            },
          },
          { runValidators: true, session },
        );
        if (paymentUpdate.matchedCount !== 1) {
          throw new PaymentWebhookError(
            409,
            'PAYMENT_STATE_CONFLICT',
            'Payment state changed while this webhook was being processed',
          );
        }
      } else {
        await Payment.create(
          [
            {
              orderId: order._id,
              amount: order.total,
              status: 'SUCCEEDED',
              providerEventId: event.id,
            },
          ],
          { session },
        );
      }

      if (order.paymentStatus !== 'PAID') {
        const orderUpdate = await Order.updateOne(
          {
            _id: order._id,
            paymentStatus: order.paymentStatus,
          },
          { $set: { paymentStatus: 'PAID' } },
          { runValidators: true, session },
        );
        if (orderUpdate.matchedCount !== 1) {
          throw new PaymentWebhookError(
            409,
            'PAYMENT_STATE_CONFLICT',
            'Order payment state changed while this webhook was being processed',
          );
        }
      }

      processedOrderId = order._id;
    });

    return {
      eventId: event.id,
      orderId: String(processedOrderId),
      paymentStatus: 'PAID',
    };
  } catch (error) {
    if (error.code === 11000) {
      const duplicateEvent = await WebhookEvent.findOne({ eventId: event.id });
      if (duplicateEvent) {
        throw new PaymentWebhookError(
          409,
          'WEBHOOK_EVENT_REPLAYED',
          'This webhook event has already been processed',
        );
      }
    }
    throw error;
  } finally {
    await session.endSession();
  }
}

module.exports = { PaymentWebhookError, processPaymentSucceeded };
