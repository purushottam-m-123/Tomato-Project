const { createHmac, timingSafeEqual } = require('node:crypto');
const { z } = require('zod');
const service = require('./payment.service');

const SIGNATURE_TOLERANCE_SECONDS = 300;

const eventSchema = z
  .object({
    id: z.string().min(1).max(255),
    type: z.literal('payment.succeeded'),
    data: z
      .object({
        order_id: z.string().min(1).max(64),
        amount: z
          .number()
          .finite()
          .min(0)
          .max(10000000)
          .refine((amount) => Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-8),
      })
      .strict(),
  })
  .strict();

class PaymentRequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'PaymentRequestError';
    this.status = status;
    this.code = code;
  }
}

function verifySignature(rawBody, signatureHeader, now = Date.now()) {
  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw new PaymentRequestError(
      503,
      'WEBHOOK_UNAVAILABLE',
      'Payment webhook is not configured',
    );
  }
  if (!Buffer.isBuffer(rawBody)) {
    throw new PaymentRequestError(
      400,
      'INVALID_WEBHOOK_BODY',
      'A raw JSON request body is required',
    );
  }
  if (typeof signatureHeader !== 'string') {
    throw new PaymentRequestError(
      401,
      'INVALID_SIGNATURE',
      'Webhook signature is invalid',
    );
  }

  const match = /^t=(\d{1,12}),v1=([a-f\d]{64})$/i.exec(signatureHeader);
  if (!match) {
    throw new PaymentRequestError(
      401,
      'INVALID_SIGNATURE',
      'Webhook signature is invalid',
    );
  }

  const timestampText = match[1];
  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp)) {
    throw new PaymentRequestError(
      401,
      'INVALID_SIGNATURE',
      'Webhook signature is invalid',
    );
  }

  const currentTimestamp = Math.floor(now / 1000);
  if (Math.abs(currentTimestamp - timestamp) > SIGNATURE_TOLERANCE_SECONDS) {
    throw new PaymentRequestError(
      401,
      'STALE_SIGNATURE',
      'Webhook signature timestamp is outside the allowed window',
    );
  }

  const expected = createHmac('sha256', secret)
    .update(timestampText)
    .update('.')
    .update(rawBody)
    .digest();
  const received = Buffer.from(match[2], 'hex');
  if (received.length !== expected.length || !timingSafeEqual(expected, received)) {
    throw new PaymentRequestError(
      401,
      'INVALID_SIGNATURE',
      'Webhook signature is invalid',
    );
  }
}

function validateEvent(body) {
  let parsedBody;
  try {
    parsedBody = JSON.parse(body.toString('utf8'));
  } catch {
    throw new PaymentRequestError(
      400,
      'INVALID_JSON',
      'Webhook body must contain valid JSON',
    );
  }

  const parsedEvent = eventSchema.safeParse(parsedBody);
  if (!parsedEvent.success) {
    throw new PaymentRequestError(
      400,
      'INVALID_WEBHOOK_EVENT',
      'Webhook event is invalid',
    );
  }
  return parsedEvent.data;
}

async function webhook(req, res, next) {
  try {
    verifySignature(req.body, req.get('X-Signature'));
    const event = validateEvent(req.body);
    const result = await service.processPaymentSucceeded(event);
    return res.status(200).json({ data: result });
  } catch (error) {
    return next(error);
  }
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }
  if (error instanceof PaymentRequestError || error instanceof service.PaymentWebhookError) {
    return res.status(error.status).json({
      error: { code: error.code, message: error.message },
    });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body is too large' },
    });
  }

  console.error('Payment webhook failed:', error.name);
  return res.status(500).json({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
  });
}

module.exports = { errorHandler, verifySignature, webhook };
