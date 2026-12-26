const mongoose = require('mongoose');

const paymentSchema = new mongoose.Schema(
  {
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
    },
    amount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['PENDING', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
      required: true,
      default: 'PENDING',
    },
    providerEventId: { type: String, trim: true, default: undefined },
  },
  { timestamps: true },
);

paymentSchema.index({ orderId: 1, status: 1 });
paymentSchema.index(
  { providerEventId: 1 },
  { unique: true, sparse: true },
);

module.exports = mongoose.models.Payment || mongoose.model('Payment', paymentSchema);
