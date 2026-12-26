const mongoose = require('mongoose');

const orderEventSchema = new mongoose.Schema({
  orderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Order',
    required: true,
  },
  actorId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    required: true,
  },
  fromStatus: { type: String, required: true, trim: true },
  toStatus: { type: String, required: true, trim: true },
  createdAt: { type: Date, required: true, default: Date.now },
});

orderEventSchema.index({ orderId: 1, createdAt: 1 });

module.exports =
  mongoose.models.OrderEvent || mongoose.model('OrderEvent', orderEventSchema);
