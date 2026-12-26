const mongoose = require('mongoose');

const offerSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
    },
    riderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Rider',
      required: true,
    },
    status: {
      type: String,
      enum: ['PENDING', 'ACCEPTED', 'EXPIRED', 'REJECTED'],
      required: true,
      default: 'PENDING',
    },
    expiresAt: { type: Date, required: true },
    respondedAt: { type: Date, default: null },
    dispatchAttempt: {
      type: Number,
      min: 0,
      default: 0,
      required: true,
      validate: Number.isInteger,
    },
    timeoutAttempt: {
      type: Number,
      min: 0,
      default: 0,
      required: true,
      validate: Number.isInteger,
    },
  },
  { timestamps: true },
);

offerSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
  },
);
offerSchema.index({ orderId: 1, status: 1 });
offerSchema.index({ riderId: 1, status: 1, expiresAt: 1 });
offerSchema.index({ status: 1, expiresAt: 1 });

module.exports = mongoose.models.Offer || mongoose.model('Offer', offerSchema);
