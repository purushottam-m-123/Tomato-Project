const { z } = require('zod');
const service = require('./rider.service');

const objectIdSchema = z.string().regex(/^[a-f\d]{24}$/i);
const locationSchema = z
  .object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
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

async function updateLocation(req, res, next) {
  const id = objectIdSchema.safeParse(req.params.id);
  if (!id.success) {
    return validationError(res, id.error);
  }
  const parsed = locationSchema.safeParse(req.body);
  if (!parsed.success) {
    return validationError(res, parsed.error);
  }
  try {
    const location = await service.updateRiderLocation({
      riderId: id.data,
      actor: req.user,
      ...parsed.data,
    });
    return res.status(200).json({ data: { location } });
  } catch (error) {
    return next(error);
  }
}

async function getLocation(req, res, next) {
  const id = objectIdSchema.safeParse(req.params.id);
  if (!id.success) {
    return validationError(res, id.error);
  }
  try {
    const location = await service.getRiderLocation({
      riderId: id.data,
      actor: req.user,
    });
    return res.status(200).json({ data: { location } });
  } catch (error) {
    return next(error);
  }
}

async function nearby(req, res, next) {
  const schema = z
    .object({
      lat: z.coerce.number().finite().min(-90).max(90),
      lng: z.coerce.number().finite().min(-180).max(180),
      radiusMeters: z.coerce.number().finite().positive().max(1000000).optional(),
      radius: z.coerce.number().finite().positive().max(1000000).optional(),
      maxDistance: z.coerce.number().finite().positive().max(1000000).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    })
    .passthrough();
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) {
    return validationError(res, parsed.error);
  }
  try {
    const riders = await service.findNearbyRiders({
      ...parsed.data,
      radiusMeters:
        parsed.data.radiusMeters ??
        parsed.data.radius ??
        parsed.data.maxDistance,
    });
    return res.status(200).json({ data: { riders } });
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
  if (error instanceof service.RiderLocationError) {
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

module.exports = { updateLocation, getLocation, nearby, errorHandler };
