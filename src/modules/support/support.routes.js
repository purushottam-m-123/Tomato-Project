const express = require('express');
const authMiddleware = require('../../middlewares/auth.middleware');
const allowRoles = require('../../middlewares/role.middleware');
const controller = require('./support.controller');

const router = express.Router();

router.post(
  '/ask',
  express.json({ limit: '8kb' }),
  authMiddleware,
  allowRoles('customer'),
  controller.ask,
);
router.get(
  '/orders/:id/delay-classification',
  authMiddleware,
  allowRoles('admin'),
  controller.inspectDelay,
);
router.use(controller.errorHandler);

module.exports = router;
