const express = require('express');
const authMiddleware = require('../../middlewares/auth.middleware');
const allowRoles = require('../../middlewares/role.middleware');
const controller = require('./eval.controller');

const router = express.Router();

router.post(
  '/actors',
  controller.requireEvalEnabled,
  express.json(),
  controller.createActors,
);

router.get(
  '/restaurants/:id/menu',
  controller.requireEvalEnabled,
  authMiddleware,
  allowRoles('customer'),
  controller.getRestaurantMenu,
);

router.use((error, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }
  if (error.name === 'EvalActorConflictError') {
    return res.status(409).json({
      error: {
        code: 'EVAL_ACTOR_CONFLICT',
        message: 'An evaluation actor email is already in use',
      },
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
