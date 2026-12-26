const express = require('express');
const mongoose = require('mongoose');
const authMiddleware = require('../../middlewares/auth.middleware');
const allowRoles = require('../../middlewares/role.middleware');
const service = require('./tracking.service');

const router = express.Router();

async function trackOrder(req, res, next) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({
      error: { code: 'VALIDATION_ERROR', message: 'Order ID must be valid' },
    });
  }
  try {
    const opened = await service.streamOrder({
      orderId: req.params.id,
      customerId: req.user.userId,
      req,
      res,
    });
    if (!opened && !res.headersSent) {
      return res.status(404).json({
        error: { code: 'ORDER_NOT_FOUND', message: 'Order was not found' },
      });
    }
    return undefined;
  } catch (error) {
    return next(error);
  }
}

router.get(
  '/:id/track',
  authMiddleware,
  allowRoles('customer'),
  trackOrder,
);

router.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }
  if (error instanceof service.TrackingUnavailableError) {
    return res.status(503).json({
      error: { code: error.code, message: error.message },
    });
  }
  console.error('Order tracking request failed', {
    code: error.code || 'TRACKING_REQUEST_FAILED',
  });
  return res.status(500).json({
    error: { code: 'INTERNAL_SERVER_ERROR', message: 'An unexpected error occurred' },
  });
});

module.exports = router;
