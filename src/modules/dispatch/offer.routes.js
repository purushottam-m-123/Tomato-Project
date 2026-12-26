const express = require('express');
const authMiddleware = require('../../middlewares/auth.middleware');
const allowRoles = require('../../middlewares/role.middleware');
const controller = require('./offer.controller');

const router = express.Router();

router.use(authMiddleware, allowRoles('rider'));
router.get('/:id/offers', controller.getOffers);
router.post('/:id/offers/:offerId/accept', controller.acceptOffer);
router.use(controller.errorHandler);

module.exports = router;
