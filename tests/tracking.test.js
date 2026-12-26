const assert = require('node:assert/strict');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const calculateETA = require('../src/utils/calculateETA');
const trackingRoutes = require('../src/modules/tracking/tracking.routes');

test('ETA uses haversine distance, speed, and optional delay buffer', () => {
  const from = { lat: 22.7196, lng: 75.8577 };
  const to = { type: 'Point', coordinates: [75.87, 22.73] };
  const distance = calculateETA.haversineDistanceKm(from, to);
  assert.ok(distance > 1 && distance < 2);
  assert.equal(
    calculateETA(from, to, { averageSpeedKmh: 30, delayBufferMinutes: 0 }),
    Math.ceil((distance / 30) * 60),
  );
  assert.equal(
    calculateETA(from, to, { averageSpeedKmh: 30, delayBufferMinutes: 5 }),
    Math.ceil((distance / 30) * 60 + 5),
  );
});

test('ETA reports unavailable coordinates and rejects invalid speed settings', () => {
  assert.equal(calculateETA(null, { lat: 22, lng: 75 }), null);
  assert.equal(
    calculateETA({ lat: 91, lng: 75 }, { lat: 22, lng: 75 }),
    null,
  );
  assert.throws(
    () =>
      calculateETA(
        { lat: 22, lng: 75 },
        { lat: 22.1, lng: 75.1 },
        { averageSpeedKmh: 0 },
      ),
    RangeError,
  );
});

test('tracking requires customer authentication before opening an SSE stream', async () => {
  const app = express();
  app.use('/api/orders', trackingRoutes);
  const response = await request(app).get(
    `/api/orders/${new mongoose.Types.ObjectId()}/track`,
  );
  expect(response.status).toBe(401);
  expect(response.body.error.code).toBe('AUTHENTICATION_REQUIRED');
});
