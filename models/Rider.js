const mongoose = require('mongoose');

const riderSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },
    capacity: { type: Number, required: true, min: 1, validate: Number.isInteger },
    activeOrderCount: {
      type: Number,
      default: 0,
      required: true,
      min: 0,
      validate: Number.isInteger,
    },
    reservedOfferCount: {
      type: Number,
      default: 0,
      required: true,
      min: 0,
      validate: Number.isInteger,
    },
    isActive: { type: Boolean, default: true, required: true },
  },
  { timestamps: true },
);

module.exports = mongoose.models.Rider || mongoose.model('Rider', riderSchema);
