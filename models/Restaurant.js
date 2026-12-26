const mongoose = require('mongoose');
const geoPointSchema = require('./geoPoint');

const menuItemSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 160 },
    price: {
      type: Number,
      required: true,
      min: 0,
      max: 10000000,
      validate: {
        validator(price) {
          return (
            Number.isFinite(price) &&
            Math.abs(price * 100 - Math.round(price * 100)) < 1e-8
          );
        },
        message: 'Menu item price must have at most two decimal places',
      },
    },
    isAvailable: { type: Boolean, required: true, default: true },
  },
  { timestamps: true },
);

const restaurantSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
    },
    name: { type: String, required: true, trim: true, maxlength: 160 },
    address: { type: String, required: true, trim: true, maxlength: 500 },
    location: { type: geoPointSchema, required: true },
    menuItems: { type: [menuItemSchema], default: [] },
    isActive: { type: Boolean, default: true, required: true },
  },
  { timestamps: true },
);

module.exports =
  mongoose.models.Restaurant || mongoose.model('Restaurant', restaurantSchema);
