const mongoose = require('mongoose');
const { z } = require('zod');
const service = require('./support.service');
const { SupportToolError } = require('./support.tools');

const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i);
const askSchema = z
  .object({
    question: z.string().trim().min(1).max(2000),
    order_id: objectIdSchema.optional(),
    orderId: objectIdSchema.optional(),
  })
  .strict()
  .refine(
    (value) => Boolean(value.order_id || value.orderId) && !(value.order_id && value.orderId),
    { message: 'Provide exactly one order_id', path: ['order_id'] },
  );

function validationError(res, error) {
  return res.status(400).json({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request data is invalid',
      details: error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    },
  });
}

async function ask(req, res, next) {
  const parsed = askSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(res, parsed.error);
  }
  try {
    const result = await service.answerSupportQuestion({
      orderId: parsed.data.order_id || parsed.data.orderId,
      question: parsed.data.question,
      customerId: req.user.userId,
    });
    return res.status(200).json({
      order_id: parsed.data.order_id || parsed.data.orderId,
      answer: result.answer,
    });
  } catch (error) {
    return next(error);
  }
}

async function inspectDelay(req, res, next) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Order ID must be valid' },
    });
  }
  try {
    const result = await service.inspectDelayClassification({
      orderId: req.params.id,
      actorRole: req.user.role,
    });
    if (!result.available) {
      return res.status(404).json({
        error: { code: 'ORDER_NOT_FOUND', message: 'Order was not found' },
      });
    }
    return res.status(200).json(result);
  } catch (error) {
    return next(error);
  }
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }
  if (error.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: { code: 'INVALID_JSON', message: 'Request body must contain valid JSON' },
    });
  }
  if (error.type === 'entity.too.large') {
    return res.status(413).json({
      error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' },
    });
  }
  if (
    error instanceof service.SupportServiceError ||
    error instanceof SupportToolError
  ) {
    return res.status(error.status).json({
      error: { code: error.code, message: error.message },
    });
  }
  console.error('Support request failed', {
    code: error.code || 'SUPPORT_REQUEST_FAILED',
  });
  return res.status(500).json({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
  });
}

module.exports = { ask, inspectDelay, errorHandler };
