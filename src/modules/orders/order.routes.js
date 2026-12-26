const express = require('express');
const authMiddleware = require('../../middlewares/auth.middleware');
const allowRoles = require('../../middlewares/role.middleware');
const controller = require('./order.controller');

const router = express.Router();
const allRoles = allowRoles('customer', 'restaurant', 'rider', 'admin');

router.use(express.json({ limit: '64kb' }));

router.post(
  '/',
  authMiddleware,
  allowRoles('customer'),
  controller.create,
);
router.get('/:id', authMiddleware, allRoles, controller.getById);
router.post('/:id/status', authMiddleware, allRoles, controller.updateStatus);

router.use(controller.errorHandler);

module.exports = router;
