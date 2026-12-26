const mongoose = require('mongoose');
const geoPointSchema = require('./geoPoint');

const itemSchema = new mongoose.Schema(
  {
    menuItemId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    quantity: {
      type: Number,
      required: true,
      min: 1,
      validate: Number.isInteger,
    },
    unitPrice: { type: Number, required: true, min: 0 },
  },
  { _id: false },
);

const orderSchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    restaurantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Restaurant',
      required: true,
    },
    items: {
      type: [itemSchema],
      required: true,
      validate: [(items) => items.length > 0, 'Order must contain at least one item'],
    },
    total: { type: Number, required: true, min: 0 },
    deliveryLocation: {
      type: geoPointSchema,
      default: undefined,
    },
    status: {
      type: String,
      enum: [
        'PLACED',
        'ACCEPTED',
        'READY',
        'PICKED_UP',
        'DELIVERED',
        'CANCELLED',
      ],
      required: true,
      default: 'PLACED',
    },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'PROCESSING', 'PAID', 'FAILED', 'REFUNDED'],
      required: true,
      default: 'PENDING',
    },
    assignedRiderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Rider',
      default: null,
    },
    dispatchState: {
      type: String,
      enum: [
        'NOT_READY',
        'READY',
        'OFFER_PENDING',
        'ASSIGNED',
        'RETRY_WAIT',
        'NO_RIDER_AVAILABLE',
        'CLOSED',
      ],
      required: true,
      default: 'NOT_READY',
    },
    activeOfferId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Offer',
      default: null,
    },
  },
  { timestamps: true },
);

orderSchema.pre('validate', function validateDispatchState() {
  if (this.dispatchState === 'OFFER_PENDING' && !this.activeOfferId) {
    this.invalidate('activeOfferId', 'An order with a pending offer must reference it');
  }
  if (this.dispatchState !== 'OFFER_PENDING' && this.activeOfferId) {
    this.invalidate('activeOfferId', 'Only an order with a pending offer may reference it');
  }
  if (this.dispatchState === 'ASSIGNED' && !this.assignedRiderId) {
    this.invalidate('assignedRiderId', 'An assigned order must reference its rider');
  }
});

orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, createdAt: -1 });
orderSchema.index({ status: 1, createdAt: -1 });
orderSchema.index({ dispatchState: 1, createdAt: 1 });
orderSchema.index({ assignedRiderId: 1, status: 1 });

module.exports = mongoose.models.Order || mongoose.model('Order', orderSchema);
