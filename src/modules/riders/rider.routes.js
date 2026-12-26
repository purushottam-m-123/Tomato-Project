const express = require('express');
const authMiddleware = require('../../middlewares/auth.middleware');
const allowRoles = require('../../middlewares/role.middleware');
const controller = require('./rider.controller');

const router = express.Router();

router.use(express.json({ limit: '64kb' }));
router.use(authMiddleware);

router.get('/nearby', allowRoles('admin'), controller.nearby);
router.get('/nearby/search', allowRoles('admin'), controller.nearby);
router.get('/search/nearby', allowRoles('admin'), controller.nearby);
router.get('/:id/location', allowRoles('rider', 'admin'), controller.getLocation);
router.post('/:id/location', allowRoles('rider'), controller.updateLocation);

router.use(controller.errorHandler);

module.exports = router;
