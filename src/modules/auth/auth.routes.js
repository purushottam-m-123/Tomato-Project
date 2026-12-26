const express = require('express');
const authMiddleware = require('../../middlewares/auth.middleware');
const controller = require('./auth.controller');

const router = express.Router();

router.use(express.json());

router.post('/register', controller.register);
router.post('/login', controller.login);
router.get('/me', authMiddleware, controller.me);

router.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  if (error.name === 'AuthenticationError') {
    return res.status(401).json({
      error: { code: error.code, message: error.message },
    });
  }
  if (error.code === 11000) {
    return res.status(409).json({
      error: { code: 'EMAIL_ALREADY_REGISTERED', message: 'An account with this email already exists' },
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
});

module.exports = router;
