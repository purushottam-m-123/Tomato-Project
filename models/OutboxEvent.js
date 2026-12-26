const mongoose = require('mongoose');

const outboxEventSchema = new mongoose.Schema(
  {
    eventType: { type: String, required: true, trim: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    processedAt: { type: Date, default: null },
    attempts: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
      validate: Number.isInteger,
    },
    lastAttemptAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    lastError: { type: String, trim: true, maxlength: 2000, default: null },
  },
  { timestamps: true },
);

outboxEventSchema.index({ processedAt: 1, createdAt: 1 });
outboxEventSchema.index({ processedAt: 1, nextAttemptAt: 1, createdAt: 1 });

module.exports =
  mongoose.models.OutboxEvent || mongoose.model('OutboxEvent', outboxEventSchema);
