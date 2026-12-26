const mongoose = require('mongoose');
const geoPointSchema = require('./geoPoint');

const riderLocationSchema = new mongoose.Schema({
  riderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Rider',
    required: true,
    unique: true,
  },
  location: { type: geoPointSchema, required: true },
  lastSeenAt: { type: Date, required: true, default: Date.now },
  expireAt: {
    type: Date,
    required: true,
    default: () => new Date(Date.now() + 24 * 60 * 60 * 1000),
  },
});

riderLocationSchema.index({ location: '2dsphere' });
riderLocationSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports =
  mongoose.models.RiderLocation ||
  mongoose.model('RiderLocation', riderLocationSchema);
