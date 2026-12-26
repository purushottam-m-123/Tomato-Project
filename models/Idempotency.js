const mongoose = require('mongoose');

const idempotencySchema = new mongoose.Schema(
  {
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    key: { type: String, required: true, minlength: 1, maxlength: 200 },
    requestHash: { type: String, required: true, trim: true },
    orderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      required: true,
    },
  },
  { timestamps: true },
);

idempotencySchema.index({ customerId: 1, key: 1 }, { unique: true });

module.exports =
  mongoose.models.Idempotency ||
  mongoose.model('Idempotency', idempotencySchema);
