const express = require('express');
const controller = require('./payment.controller');

const router = express.Router();

router.post(
  '/webhook',
  express.raw({ type: 'application/json', limit: '32kb' }),
  controller.webhook,
);

router.use(controller.errorHandler);

module.exports = router;
