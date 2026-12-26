const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/User');
const Restaurant = require('../models/Restaurant');
const Order = require('../models/Order');
const OrderEvent = require('../models/OrderEvent');
const Rider = require('../models/Rider');
const RiderLocation = require('../models/RiderLocation');
const Payment = require('../models/Payment');
const Offer = require('../models/Offer');
const supportService = require('../src/modules/support/support.service');
const supportTools = require('../src/modules/support/support.tools');
const { closeTestDatabase, connectReplicaSet } = require('./helpers/database');

test(
  'support tool calls use owned MongoDB records and delay classification evidence',
  { skip: !process.env.MONGODB_URI, timeout: 120000 },
  async () => {
    try {
      await connectReplicaSet('tomato_support');
      await Promise.all([
        User.init(),
        Restaurant.init(),
        Order.init(),
        OrderEvent.init(),
        Rider.init(),
        RiderLocation.init(),
        Payment.init(),
        Offer.init(),
      ]);

      const suffix = `${process.pid}-${Date.now()}`;
      const [customer, otherCustomer, restaurantUser, riderUser] =
        await User.create([
          {
            name: 'Support Customer',
            email: `support-customer-${suffix}@example.test`,
            password: 'hash',
            role: 'customer',
          },
          {
            name: 'Other Support Customer',
            email: `support-other-${suffix}@example.test`,
            password: 'hash',
            role: 'customer',
          },
          {
            name: 'Support Restaurant',
            email: `support-restaurant-${suffix}@example.test`,
            password: 'hash',
            role: 'restaurant',
          },
          {
            name: 'Support Rider',
            email: `support-rider-${suffix}@example.test`,
            password: 'hash',
            role: 'rider',
          },
        ]);
      const restaurant = await Restaurant.create({
        userId: restaurantUser._id,
        name: 'Support Restaurant',
        address: '1 Support Road',
        location: { type: 'Point', coordinates: [75.8577, 22.7196] },
      });
      const rider = await Rider.create({
        userId: riderUser._id,
        capacity: 2,
        activeOrderCount: 1,
      });
      const now = new Date();
      await RiderLocation.create({
        riderId: rider._id,
        location: { type: 'Point', coordinates: [75.86, 22.72] },
        lastSeenAt: now,
      });

      async function createOrder({
        status = 'PICKED_UP',
        paymentStatus = 'PAID',
        dispatchState = 'ASSIGNED',
        assignedRiderId = rider._id,
      } = {}) {
        return Order.create({
          customerId: customer._id,
          restaurantId: restaurant._id,
          items: [{
            menuItemId: new mongoose.Types.ObjectId(),
            name: 'Support meal',
            quantity: 1,
            unitPrice: 15,
          }],
          total: 15,
          status,
          paymentStatus,
          dispatchState,
          assignedRiderId,
          deliveryLocation: {
            type: 'Point',
            coordinates: [75.87, 22.73],
          },
        });
      }

      const order = await createOrder();
      const status = await supportTools.getOrderStatus({
        orderId: String(order._id),
        customerId: String(customer._id),
      });
      assert.equal(status.available, true);
      assert.equal(status.status, 'PICKED_UP');

      const notOwned = await supportTools.getOrderStatus({
        orderId: String(order._id),
        customerId: String(otherCustomer._id),
      });
      assert.deepEqual(notOwned, { available: false, reason: 'ORDER_NOT_FOUND' });

      const location = await supportTools.getRiderLocation({
        orderId: String(order._id),
        customerId: String(customer._id),
      });
      assert.equal(location.available, true);
      assert.equal(location.lat, 22.72);
      assert.equal(location.lng, 75.86);

      const eta = await supportTools.calculateOrderEta({
        orderId: String(order._id),
        customerId: String(customer._id),
      });
      assert.equal(eta.available, true);
      assert.ok(eta.eta_minutes > 0);

      const unknownDelay = await supportTools.getDelayReason({
        orderId: String(order._id),
        customerId: String(customer._id),
      });
      assert.equal(unknownDelay.available, true);
      assert.equal(unknownDelay.reason, 'UNKNOWN');

      const mockedResponses = [
        {
          output: [{
            type: 'function_call',
            name: 'get_order_status',
            arguments: JSON.stringify({ order_id: String(order._id) }),
            call_id: 'db-status-call',
          }],
        },
        {
          output: [],
          output_text: 'The database shows that your order is PICKED_UP.',
        },
      ];
      const client = {
        responses: {
          create: async () => mockedResponses.shift(),
        },
      };
      const answer = await supportService.answerSupportQuestion({
        orderId: String(order._id),
        question: 'Where is my order?',
        customerId: String(customer._id),
        client,
      });
      assert.match(answer.answer, /PICKED_UP/);

      const paymentOrder = await createOrder({
        status: 'PLACED',
        paymentStatus: 'PENDING',
        dispatchState: 'NOT_READY',
        assignedRiderId: null,
      });
      await Payment.create({
        orderId: paymentOrder._id,
        amount: 15,
        status: 'FAILED',
        createdAt: new Date(now.getTime() - 10 * 60 * 1000),
        updatedAt: new Date(now.getTime() - 10 * 60 * 1000),
      });
      const paymentReason = await supportTools.classifyDelayReason({
        orderId: String(paymentOrder._id),
        actorRole: 'admin',
      });
      assert.equal(paymentReason.reason, 'PAYMENT_DELAY');

      const noRiderOrder = await createOrder({
        status: 'READY',
        dispatchState: 'NO_RIDER_AVAILABLE',
        assignedRiderId: null,
      });
      await Offer.create({
        orderId: noRiderOrder._id,
        riderId: rider._id,
        status: 'EXPIRED',
        expiresAt: new Date(now.getTime() - 60 * 1000),
        respondedAt: new Date(now.getTime() - 60 * 1000),
      });
      const noRiderReason = await supportTools.classifyDelayReason({
        orderId: String(noRiderOrder._id),
        actorRole: 'admin',
      });
      assert.equal(noRiderReason.reason, 'NO_RIDER_AVAILABLE');

      const preparationOrder = await createOrder({
        status: 'ACCEPTED',
        dispatchState: 'NOT_READY',
        assignedRiderId: null,
      });
      await OrderEvent.create({
        orderId: preparationOrder._id,
        actorId: restaurantUser._id,
        fromStatus: 'PLACED',
        toStatus: 'ACCEPTED',
        createdAt: new Date(now.getTime() - 30 * 60 * 1000),
      });
      const preparationReason = await supportTools.classifyDelayReason({
        orderId: String(preparationOrder._id),
        actorRole: 'admin',
      });
      assert.equal(preparationReason.reason, 'RESTAURANT_PREPARATION_DELAY');

      const riderDelayOrder = await createOrder();
      await OrderEvent.create([
        {
          orderId: riderDelayOrder._id,
          actorId: restaurantUser._id,
          fromStatus: 'PLACED',
          toStatus: 'ACCEPTED',
          createdAt: new Date(now.getTime() - 50 * 60 * 1000),
        },
        {
          orderId: riderDelayOrder._id,
          actorId: restaurantUser._id,
          fromStatus: 'ACCEPTED',
          toStatus: 'READY',
          createdAt: new Date(now.getTime() - 40 * 60 * 1000),
        },
        {
          orderId: riderDelayOrder._id,
          actorId: riderUser._id,
          fromStatus: 'READY',
          toStatus: 'PICKED_UP',
          createdAt: new Date(now.getTime() - 35 * 60 * 1000),
        },
      ]);
      const riderDelay = await supportTools.classifyDelayReason({
        orderId: String(riderDelayOrder._id),
        actorRole: 'admin',
      });
      assert.equal(riderDelay.reason, 'RIDER_DELAY');

      await RiderLocation.updateOne(
        { riderId: rider._id },
        { $set: { lastSeenAt: new Date(now.getTime() - 61 * 1000) } },
      );
      const locationMissing = await supportTools.classifyDelayReason({
        orderId: String(order._id),
        actorRole: 'admin',
      });
      assert.equal(locationMissing.reason, 'LOCATION_UPDATE_MISSING');

      await assert.rejects(
        supportService.inspectDelayClassification({
          orderId: String(order._id),
          actorRole: 'customer',
        }),
        { code: 'FORBIDDEN' },
      );
    } finally {
      await closeTestDatabase();
    }
  },
);
