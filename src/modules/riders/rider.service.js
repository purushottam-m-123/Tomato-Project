const { EventEmitter } = require('node:events');
const mongoose = require('mongoose');
const Rider = require('../../../models/Rider');
const RiderLocation = require('../../../models/RiderLocation');
const Order = require('../../../models/Order');
const tracking = require('../tracking/tracking.service');

const STALE_LOCATION_MS = 60 * 1000;
const LOCATION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SEARCH_RADIUS_METERS = 5000;
const locationEvents = new EventEmitter();
locationEvents.setMaxListeners(100);

class RiderLocationError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RiderLocationError';
    this.status = status;
    this.code = code;
  }
}

function getStaleLocationCutoff(now = new Date()) {
  return new Date(now.getTime() - STALE_LOCATION_MS);
}

function getSearchRadiusMeters() {
  const configured = Number(process.env.RIDER_SEARCH_RADIUS_METERS);
  if (Number.isFinite(configured) && configured > 0) {
    return configured;
  }
  return DEFAULT_SEARCH_RADIUS_METERS;
}

async function verifyRiderOwnership(riderId, actor, { allowAdmin = false } = {}) {
  if (!mongoose.isValidObjectId(riderId)) {
    throw new RiderLocationError(404, 'RIDER_NOT_FOUND', 'Rider was not found');
  }
  const rider = await Rider.findById(riderId);
  if (!rider) {
    throw new RiderLocationError(404, 'RIDER_NOT_FOUND', 'Rider was not found');
  }
  const isAllowedAdminRead = allowAdmin && actor.role === 'admin';
  if (!isAllowedAdminRead && String(rider.userId) !== String(actor.userId)) {
    throw new RiderLocationError(
      403,
      'FORBIDDEN',
      'You are not allowed to update this rider location',
    );
  }
  return rider;
}

async function publishAssignedOrderLocation(riderId, location, lastSeenAt) {
  const activeOrders = await Order.find(
    {
      assignedRiderId: riderId,
      dispatchState: 'ASSIGNED',
      status: { $nin: ['DELIVERED', 'CANCELLED'] },
    },
    { _id: 1, deliveryLocation: 1 },
  ).lean();

  for (const order of activeOrders) {
    locationEvents.emit('rider.location.updated', {
      riderId: String(riderId),
      orderId: String(order._id),
      location,
      lastSeenAt,
    });
    await tracking.publishRiderLocation({
      orderId: order._id,
      location,
      destinationLocation: order.deliveryLocation,
    });
  }
}

async function updateRiderLocation({ riderId, actor, lat, lng }) {
  const rider = await verifyRiderOwnership(riderId, actor);
  const now = new Date();
  const location = {
    type: 'Point',
    coordinates: [lng, lat],
  };

  const updated = await RiderLocation.findOneAndUpdate(
    { riderId: rider._id },
    {
      $set: {
        location,
        lastSeenAt: now,
        expireAt: new Date(now.getTime() + LOCATION_TTL_MS),
      },
      $setOnInsert: { riderId: rider._id },
    },
    {
      new: true,
      upsert: true,
      runValidators: true,
      setDefaultsOnInsert: true,
    },
  );

  await publishAssignedOrderLocation(rider._id, location, now);

  return {
    riderId: String(rider._id),
    location: updated.location.toObject
      ? updated.location.toObject()
      : updated.location,
    lastSeenAt: updated.lastSeenAt,
  };
}

async function getRiderLocation({ riderId, actor }) {
  await verifyRiderOwnership(riderId, actor, { allowAdmin: true });
  const location = await RiderLocation.findOne({ riderId }).lean();
  if (!location) {
    throw new RiderLocationError(
      404,
      'RIDER_LOCATION_NOT_FOUND',
      'Rider location was not found',
    );
  }
  return {
    riderId: String(riderId),
    location: location.location,
    lastSeenAt: location.lastSeenAt,
    isStale: location.lastSeenAt < getStaleLocationCutoff(),
  };
}

async function findNearbyRiders({
  lat,
  lng,
  radiusMeters = getSearchRadiusMeters(),
  limit = 20,
  now = new Date(),
}) {
  const numericLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
  const cutoff = getStaleLocationCutoff(now);

  const nearby = await RiderLocation.aggregate([
    {
      $geoNear: {
        near: { type: 'Point', coordinates: [lng, lat] },
        distanceField: 'distanceMeters',
        spherical: true,
        maxDistance: radiusMeters,
        query: { lastSeenAt: { $gte: cutoff } },
      },
    },
    {
      $lookup: {
        from: Rider.collection.name,
        localField: 'riderId',
        foreignField: '_id',
        as: 'rider',
      },
    },
    { $unwind: '$rider' },
    { $match: { 'rider.isActive': true } },
    { $sort: { distanceMeters: 1 } },
    { $limit: numericLimit },
    { $project: { rider: 0 } },
  ]);
  return nearby.map((entry) => ({
    riderId: String(entry.riderId),
    location: entry.location,
    lastSeenAt: entry.lastSeenAt,
    distanceMeters: entry.distanceMeters,
  }));
}

async function searchNearbyRiders(options) {
  return findNearbyRiders(options);
}

function subscribeToLocationUpdates(listener) {
  locationEvents.on('rider.location.updated', listener);
  return () =>
    locationEvents.removeListener('rider.location.updated', listener);
}

module.exports = {
  STALE_LOCATION_MS,
  RiderLocationError,
  updateRiderLocation,
  getRiderLocation,
  findNearbyRiders,
  searchNearbyRiders,
  getSearchRadiusMeters,
  getStaleLocationCutoff,
  subscribeToLocationUpdates,
};
