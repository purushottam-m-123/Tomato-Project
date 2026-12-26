const mongoose = require('mongoose');
const { z } = require('zod');
const service = require('./order.service');

const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i, 'Must be a valid ID');
const createOrderSchema = z
  .object({
    restaurantId: objectIdSchema,
    deliveryLocation: z
      .object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
      })
      .strict()
      .optional(),
    items: z
      .array(
        z
          .object({
            menuItemId: objectIdSchema,
            quantity: z.number().int().min(1).max(100),
          })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
const statusSchema = z
  .object({
    status: z.enum(['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  })
  .strict();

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

function getIdempotencyKey(req) {
  const key = req.get('Idempotency-Key');
  if (typeof key !== 'string' || key.length < 1 || key.length > 200) {
    return null;
  }
  return key;
}

async function create(req, res, next) {
  const parsed = createOrderSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(res, parsed.error);
  }
  const idempotencyKey = getIdempotencyKey(req);
  if (idempotencyKey === null) {
    return res.status(400).json({
      error: {
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'A valid Idempotency-Key header is required',
      },
    });
  }

  try {
    const result = await service.createOrder({
      customerId: new mongoose.Types.ObjectId(req.user.userId),
      idempotencyKey,
      ...parsed.data,
      items: parsed.data.items.map((item) => ({
        ...item,
        menuItemId: new mongoose.Types.ObjectId(item.menuItemId),
      })),
    });
    return res.status(result.replayed ? 200 : 201).json({
      data: { order: result.order },
      meta: { replayed: result.replayed },
    });
  } catch (error) {
    return next(error);
  }
}

async function getById(req, res, next) {
  const id = objectIdSchema.safeParse(req.params.id);
  if (!id.success) {
    return validationError(res, id.error);
  }
  try {
    const order = await service.getOrder({
      orderId: id.data,
      actor: req.user,
    });
    return res.status(200).json({ data: { order } });
  } catch (error) {
    return next(error);
  }
}

async function updateStatus(req, res, next) {
  const id = objectIdSchema.safeParse(req.params.id);
  if (!id.success) {
    return validationError(res, id.error);
  }
  const parsed = statusSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(res, parsed.error);
  }
  try {
    const order = await service.updateOrderStatus({
      orderId: id.data,
      nextStatus: parsed.data.status,
      actor: req.user,
    });
    return res.status(200).json({ data: { order } });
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
  if (error instanceof service.OrderError) {
    return res.status(error.status).json({
      error: { code: error.code, message: error.message },
    });
  }
  if (error.name === 'ValidationError') {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Request data is invalid' },
    });
  }

  console.error(error);
  return res.status(500).json({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
  });
}

module.exports = { create, errorHandler, getById, updateStatus };
