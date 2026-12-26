const mongoose = require('mongoose');

const webhookEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, trim: true, unique: true },
    type: { type: String, required: true, trim: true },
    processedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

module.exports =
  mongoose.models.WebhookEvent ||
  mongoose.model('WebhookEvent', webhookEventSchema);
