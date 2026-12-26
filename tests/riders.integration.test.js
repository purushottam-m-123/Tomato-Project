const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Rider = require('../models/Rider');
const RiderLocation = require('../models/RiderLocation');
const riderRoutes = require('../src/modules/riders/rider.routes');
const service = require('../src/modules/riders/rider.service');
const { generateToken } = require('../src/utils/generateToken');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const secret = 'riders-test-secret-with-at-least-32-bytes';

async function withServer(callback) {
  const app = express();
  app.use('/api/riders', riderRoutes);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

test('rider location route validates coordinates and rejects unauthenticated updates', async () => {
  const previousSecret = process.env.JWT_SECRET;
  try {
    process.env.JWT_SECRET = secret;
    await withServer(async (baseUrl) => {
      const riderId = new mongoose.Types.ObjectId();
      const unauthenticated = await fetch(
        `${baseUrl}/api/riders/${riderId}/location`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ lat: 22.7196, lng: 75.8577 }),
        },
      );
      assert.equal(unauthenticated.status, 401);

      const user = new User({
        _id: new mongoose.Types.ObjectId(),
        name: 'Coordinate Rider',
        email: 'rider-coordinates@example.test',
        password: 'hash',
        role: 'rider',
      });
      const token = generateToken(user);
      const invalid = await fetch(
        `${baseUrl}/api/riders/${riderId}/location`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ lat: 91, lng: 75 }),
        },
      );
      assert.equal(invalid.status, 400);
      assert.equal((await invalid.json()).error.code, 'VALIDATION_ERROR');
    });
  } finally {
    if (previousSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previousSecret;
    }
  }
});

test('admin can read rider location through the admin-authorized endpoint', async () => {
  const previousSecret = process.env.JWT_SECRET;
  const originalFindById = Rider.findById;
  const originalFindOne = RiderLocation.findOne;
  const riderId = new mongoose.Types.ObjectId();
  const ownerId = new mongoose.Types.ObjectId();
  const adminId = new mongoose.Types.ObjectId();
  const location = {
    location: { type: 'Point', coordinates: [75.8577, 22.7196] },
    lastSeenAt: new Date(),
  };
  process.env.JWT_SECRET = secret;
  Rider.findById = async () => ({ _id: riderId, userId: ownerId });
  RiderLocation.findOne = () => ({ lean: async () => location });

  try {
    await withServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/riders/${riderId}/location`,
        {
          headers: {
            authorization: `Bearer ${generateToken({
              _id: adminId,
              role: 'admin',
            })}`,
          },
        },
      );
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data.location.location, location.location);
    });
  } finally {
    Rider.findById = originalFindById;
    RiderLocation.findOne = originalFindOne;
    if (previousSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previousSecret;
    }
  }
});

test('customers cannot enumerate nearby riders and their live coordinates', async () => {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = secret;
  const customer = new User({
    _id: new mongoose.Types.ObjectId(),
    name: 'Nearby Search Customer',
    role: 'customer',
  });

  try {
    await withServer(async (baseUrl) => {
      const response = await fetch(
        `${baseUrl}/api/riders/nearby?lat=22.7196&lng=75.8577`,
        {
          headers: {
            authorization: `Bearer ${generateToken(customer)}`,
          },
        },
      );
      assert.equal(response.status, 403);
      assert.equal((await response.json()).error.code, 'FORBIDDEN');
    });
  } finally {
    if (previousSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previousSecret;
    }
  }
});

test('nearby search applies active-rider filtering before its result limit', async () => {
  const originalAggregate = RiderLocation.aggregate;
  const activeRiderId = new mongoose.Types.ObjectId();
  const now = new Date();
  let pipeline;
  RiderLocation.aggregate = async (stages) => {
    pipeline = stages;
    return [{
      riderId: activeRiderId,
      location: { type: 'Point', coordinates: [75.8578, 22.7197] },
      lastSeenAt: now,
      distanceMeters: 12,
    }];
  };

  try {
    const nearby = await service.findNearbyRiders({
      lat: 22.7196,
      lng: 75.8577,
      limit: 1,
      now,
    });
    const activeMatch = pipeline.findIndex(
      (stage) => stage.$match?.['rider.isActive'] === true,
    );
    const resultLimit = pipeline.findIndex((stage) => stage.$limit === 1);
    assert.ok(activeMatch > pipeline.findIndex((stage) => stage.$lookup));
    assert.ok(resultLimit > activeMatch);
    assert.equal(nearby.length, 1);
    assert.equal(nearby[0].riderId, String(activeRiderId));
  } finally {
    RiderLocation.aggregate = originalAggregate;
  }
});

test(
  'rider location updates latest location and filters stale nearby riders',
  { skip: !process.env.MONGODB_URI, timeout: 120000 },
  async () => {
    const previousSecret = process.env.JWT_SECRET;

    try {
      process.env.JWT_SECRET = secret;
      await connectReplicaSet('tomato_riders');
      await Promise.all([User.init(), Rider.init(), RiderLocation.init()]);

      const users = await User.create([
        { name: 'Rider One', email: 'rider-location-one@example.test', password: 'hash', role: 'rider' },
        { name: 'Rider Two', email: 'rider-location-two@example.test', password: 'hash', role: 'rider' },
        { name: 'Other Rider', email: 'rider-location-other@example.test', password: 'hash', role: 'rider' },
        { name: 'Inactive Rider', email: 'rider-location-inactive@example.test', password: 'hash', role: 'rider' },
      ]);
      const riders = await Rider.create([
        { userId: users[0]._id, capacity: 2, isActive: true },
        { userId: users[1]._id, capacity: 2, isActive: true },
        { userId: users[2]._id, capacity: 2, isActive: true },
        { userId: users[3]._id, capacity: 2, isActive: false },
      ]);

      await withServer(async (baseUrl) => {
        const tokenOne = generateToken(users[0]);
        const tokenTwo = generateToken(users[1]);

        const first = await fetch(
          `${baseUrl}/api/riders/${riders[0]._id}/location`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokenOne}`,
            },
            body: JSON.stringify({ lat: 22.7196, lng: 75.8577 }),
          },
        );
        assert.equal(first.status, 200);

        const second = await fetch(
          `${baseUrl}/api/riders/${riders[0]._id}/location`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokenOne}`,
            },
            body: JSON.stringify({ lat: 22.7200, lng: 75.8580 }),
          },
        );
        assert.equal(second.status, 200);
        assert.equal(await RiderLocation.countDocuments({ riderId: riders[0]._id }), 1);

        const latest = await RiderLocation.findOne({ riderId: riders[0]._id });
        assert.deepEqual(latest.location.coordinates, [75.8580, 22.7200]);

        const unauthorized = await fetch(
          `${baseUrl}/api/riders/${riders[0]._id}/location`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${tokenTwo}`,
            },
            body: JSON.stringify({ lat: 22.7196, lng: 75.8577 }),
          },
        );
        assert.equal(unauthorized.status, 403);

        await RiderLocation.create({
          riderId: riders[1]._id,
          location: { type: 'Point', coordinates: [75.8578, 22.7197] },
          lastSeenAt: new Date(),
        });
        await RiderLocation.create({
          riderId: riders[2]._id,
          location: { type: 'Point', coordinates: [75.8579, 22.7198] },
          lastSeenAt: new Date(Date.now() - 61 * 1000),
        });
        await RiderLocation.create({
          riderId: riders[3]._id,
          location: { type: 'Point', coordinates: [75.8577, 22.7196] },
          lastSeenAt: new Date(),
        });

        const nearby = await service.findNearbyRiders({
          lat: 22.7196,
          lng: 75.8577,
          radiusMeters: 5000,
        });
        assert.ok(nearby.length >= 2);
        assert.ok(
          nearby.every((entry) =>
            String(entry.riderId) !== String(riders[2]._id),
          ),
        );
        for (let index = 1; index < nearby.length; index += 1) {
          assert.ok(nearby[index - 1].distanceMeters <= nearby[index].distanceMeters);
        }
        const nearestEligible = await service.findNearbyRiders({
          lat: 22.7196,
          lng: 75.8577,
          radiusMeters: 5000,
          limit: 1,
        });
        assert.equal(nearestEligible.length, 1);
        assert.equal(String(nearestEligible[0].riderId), String(riders[1]._id));

        const retrieved = await fetch(
          `${baseUrl}/api/riders/${riders[0]._id}/location`,
          {
            headers: { authorization: `Bearer ${tokenOne}` },
          },
        );
        assert.equal(retrieved.status, 200);
        const retrievedBody = await retrieved.json();
        assert.deepEqual(
          retrievedBody.data.location.location.coordinates,
          [75.8580, 22.7200],
        );
      });
    } finally {
      await closeTestDatabase();
      if (previousSecret === undefined) {
        delete process.env.JWT_SECRET;
      } else {
        process.env.JWT_SECRET = previousSecret;
      }
    }
  },
);
