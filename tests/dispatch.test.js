const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const Order = require('../models/Order');
const Rider = require('../models/Rider');
const RiderLocation = require('../models/RiderLocation');
const Offer = require('../models/Offer');
const offerRoutes = require('../src/modules/dispatch/offer.routes');
const dispatchService = require('../src/modules/dispatch/dispatch.service');
const {
  getDispatchQueue,
  closeDispatchQueue,
} = require('../src/queues/dispatch.queue');
const { generateToken } = require('../src/utils/generateToken');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

const jwtSecret = 'dispatch-jest-secret-with-at-least-32-bytes';
const hasIntegrationServices =
  Boolean(process.env.MONGODB_URI) && Boolean(process.env.REDIS_URL);
const integrationTest = hasIntegrationServices ? test : test.skip;

function createApp() {
  const app = express();
  app.use('/api/riders', offerRoutes);
  return app;
}

describe('dispatch and rider offers', () => {
  const app = createApp();

  test('offer endpoints require an authenticated rider', async () => {
    const response = await request(app).get(
      `/api/riders/${new mongoose.Types.ObjectId()}/offers`,
    );
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('AUTHENTICATION_REQUIRED');
  });

  integrationTest(
    'reserves nearest eligible capacity, returns the exact offer contract, and accepts once',
    async () => {
      const previousSecret = process.env.JWT_SECRET;
      let queue;
      const ownedOrderIds = new Set();
      const ownedOfferIds = new Set();
      try {
        process.env.JWT_SECRET = jwtSecret;
        await connectReplicaSet('tomato_dispatch_jest');
        await Promise.all([
          User.init(),
          Restaurant.init(),
          Order.init(),
          Rider.init(),
          RiderLocation.init(),
          Offer.init(),
        ]);
        queue = getDispatchQueue();
        await queue.waitUntilReady();

        const suffix = `${process.pid}-${Date.now()}`;
        const [restaurantUser, fullUser, offlineUser, inactiveUser, eligibleUser] =
          await User.create([
            {
              name: 'Dispatch Restaurant',
              email: `dispatch-rest-${suffix}@example.test`,
              password: 'hash',
              role: 'restaurant',
            },
            {
              name: 'Full Rider',
              email: `dispatch-full-${suffix}@example.test`,
              password: 'hash',
              role: 'rider',
            },
            {
              name: 'Offline Rider',
              email: `dispatch-offline-${suffix}@example.test`,
              password: 'hash',
              role: 'rider',
            },
            {
              name: 'Inactive Rider',
              email: `dispatch-inactive-${suffix}@example.test`,
              password: 'hash',
              role: 'rider',
            },
            {
              name: 'Eligible Rider',
              email: `dispatch-eligible-${suffix}@example.test`,
              password: 'hash',
              role: 'rider',
            },
          ]);
        const restaurant = await Restaurant.create({
          userId: restaurantUser._id,
          name: 'Dispatch Test Restaurant',
          address: '1 Dispatch Street',
          location: { type: 'Point', coordinates: [75.8577, 22.7196] },
        });

        async function createRider(user, {
          lng,
          capacity = 1,
          activeOrderCount = 0,
          isActive = true,
          lastSeenAt = new Date(),
        }) {
          const rider = await Rider.create({
            userId: user._id,
            capacity,
            activeOrderCount,
            isActive,
          });
          await RiderLocation.create({
            riderId: rider._id,
            location: { type: 'Point', coordinates: [lng, 22.7196] },
            lastSeenAt,
          });
          return rider;
        }

        await createRider(fullUser, {
          lng: 75.85771,
          activeOrderCount: 1,
        });
        await createRider(offlineUser, {
          lng: 75.85772,
          lastSeenAt: new Date(Date.now() - 61_000),
        });
        await createRider(inactiveUser, {
          lng: 75.85773,
          isActive: false,
        });
        const eligibleRider = await createRider(eligibleUser, { lng: 75.85775 });

        const customer = await User.create({
          name: 'Dispatch Customer',
          email: `dispatch-customer-${suffix}@example.test`,
          password: 'hash',
          role: 'customer',
        });
        const order = await Order.create({
          customerId: customer._id,
          restaurantId: restaurant._id,
          items: [{
            menuItemId: new mongoose.Types.ObjectId(),
            name: 'Dispatch meal',
            quantity: 1,
            unitPrice: 10,
          }],
          total: 10,
          status: 'READY',
          paymentStatus: 'PAID',
          dispatchState: 'READY',
        });
        ownedOrderIds.add(String(order._id));

        const dispatch = await dispatchService.dispatchOrder({
          orderId: String(order._id),
        });
        expect(dispatch.kind).toBe('offer');
        expect(String(dispatch.offer.riderId)).toBe(String(eligibleRider._id));
        ownedOfferIds.add(String(dispatch.offer._id));
        expect((await Rider.findById(eligibleRider._id)).reservedOfferCount).toBe(1);
        expect(dispatch.offer.expiresAt.getTime() - dispatch.offer.createdAt.getTime())
          .toBeLessThanOrEqual(dispatchService.OFFER_TTL_MS);
        expect(await queue.getJob(`offer-timeout-${dispatch.offer._id}-0`)).toBeTruthy();

        const token = generateToken(eligibleUser);
        const offers = await request(app)
          .get(`/api/riders/${eligibleRider._id}/offers`)
          .set('Authorization', `Bearer ${token}`);
        expect(offers.status).toBe(200);
        expect(offers.body).toEqual({
          offers: [{
            offer_id: String(dispatch.offer._id),
            order_id: String(order._id),
          }],
        });

        const accepted = await request(app)
          .post(`/api/riders/${eligibleRider._id}/offers/${dispatch.offer._id}/accept`)
          .set('Authorization', `Bearer ${token}`);
        expect(accepted.status).toBe(200);
        const assignedOrder = await Order.findById(order._id);
        expect(String(assignedOrder.assignedRiderId)).toBe(String(eligibleRider._id));
        expect(assignedOrder.dispatchState).toBe('ASSIGNED');
        const acceptedRider = await Rider.findById(eligibleRider._id);
        expect(acceptedRider.reservedOfferCount).toBe(0);
        expect(acceptedRider.activeOrderCount).toBe(1);

        const duplicateAcceptance = await request(app)
          .post(`/api/riders/${eligibleRider._id}/offers/${dispatch.offer._id}/accept`)
          .set('Authorization', `Bearer ${token}`);
        expect(duplicateAcceptance.status).toBe(409);
      } finally {
        if (queue) {
          const jobs = await queue.getJobs(
            ['waiting', 'delayed', 'active', 'completed', 'failed', 'waiting-children'],
            0,
            -1,
          );
          for (const job of jobs) {
            const orderId = job.data?.orderId || job.data?.payload?.orderId;
            const offerId = job.data?.offerId;
            if (
              ownedOrderIds.has(String(orderId)) ||
              ownedOfferIds.has(String(offerId)) ||
              [...ownedOfferIds].some((id) => String(job.id).startsWith(`offer-timeout-${id}-`))
            ) {
              await job.remove();
            }
          }
        }
        await closeTestDatabase();
        await closeDispatchQueue();
        if (previousSecret === undefined) delete process.env.JWT_SECRET;
        else process.env.JWT_SECRET = previousSecret;
      }
    },
    180000,
  );
});
