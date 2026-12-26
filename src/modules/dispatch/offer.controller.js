const mongoose = require('mongoose');
const service = require('./dispatch.service');

async function getOffers(req, res, next) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Rider ID must be valid' },
    });
  }
  try {
    const offers = await service.getRiderOffers({
      riderId: req.params.id,
      userId: req.user.userId,
    });
    return res.status(200).json({ offers });
  } catch (error) {
    return next(error);
  }
}

async function acceptOffer(req, res, next) {
  if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.offerId)) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Rider and offer IDs must be valid' },
    });
  }
  try {
    const result = await service.acceptOffer({
      riderId: req.params.id,
      offerId: req.params.offerId,
      userId: req.user.userId,
    });
    return res.status(200).json({ data: result });
  } catch (error) {
    return next(error);
  }
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) {
    return next(error);
  }
  if (error instanceof service.DispatchError) {
    return res.status(error.status).json({
      error: { code: error.code, message: error.message },
    });
  }
  console.error('Rider offer request failed', {
    code: error.code || 'OFFER_REQUEST_FAILED',
  });
  return res.status(500).json({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
  });
}

module.exports = { getOffers, acceptOffer, errorHandler };
