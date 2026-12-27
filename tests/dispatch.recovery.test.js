function loadRecoveryService({ orders, offers = [], outboxEvents = [] }) {
  jest.resetModules();
  const enqueueRetryDispatch = jest.fn(async () => {});
  const enqueueOfferTimeout = jest.fn(async () => {});
  const orderQuery = {
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(orders),
  };
  const offerQuery = {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(offers),
  };
  const outboxQuery = {
    select: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(outboxEvents),
  };
  const Order = { find: jest.fn(() => orderQuery) };
  const Offer = { find: jest.fn(() => offerQuery) };
  const OutboxEvent = { find: jest.fn(() => outboxQuery) };

  jest.doMock('../models/Order', () => Order);
  jest.doMock('../models/Offer', () => Offer);
  jest.doMock('../models/OutboxEvent', () => OutboxEvent);
  jest.doMock('../models/Rider', () => ({}));
  jest.doMock('../models/RiderLocation', () => ({}));
  jest.doMock('../models/Restaurant', () => ({}));
  jest.doMock('../src/queues/dispatch.queue', () => ({
    enqueueDispatch: jest.fn(),
    enqueueOfferTimeout,
    enqueueRetryDispatch,
  }));
  const service = require('../src/modules/dispatch/dispatch.service');
  return {
    enqueueOfferTimeout,
    enqueueRetryDispatch,
    offerQuery,
    orderQuery,
    service,
  };
}

describe('dispatch startup recovery', () => {
  test('recovers only bounded READY orders without pending offers or outbox events', async () => {
    const harness = loadRecoveryService({
      orders: [{ _id: 'order-with-offer' }, { _id: 'order-with-outbox' }, { _id: 'recover-me' }],
      offers: [{ orderId: 'order-with-offer' }],
      outboxEvents: [{ payload: { orderId: 'order-with-outbox' } }],
    });

    await expect(harness.service.recoverReadyDispatchOrders()).resolves.toBe(1);

    expect(harness.orderQuery.limit).toHaveBeenCalledWith(100);
    expect(harness.enqueueRetryDispatch).toHaveBeenCalledTimes(1);
    expect(harness.enqueueRetryDispatch).toHaveBeenCalledWith('recover-me', 0, 0);
  });

  test('limits pending offer timeout recovery to one batch', async () => {
    const timeoutOffers = Array.from({ length: 105 }, (_, index) => ({
      _id: `offer-${index}`,
    }));
    jest.resetModules();
    const enqueueOfferTimeout = jest.fn(async () => {});
    const cursor = {
      async *[Symbol.asyncIterator]() {
        yield* timeoutOffers.slice(0, 100);
      },
    };
    const query = {
      sort: jest.fn().mockReturnThis(),
      select: jest.fn().mockReturnThis(),
      lean: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      cursor: jest.fn(() => cursor),
    };
    jest.doMock('../models/Order', () => ({}));
    jest.doMock('../models/Offer', () => ({ find: jest.fn(() => query) }));
    jest.doMock('../models/OutboxEvent', () => ({}));
    jest.doMock('../models/Rider', () => ({}));
    jest.doMock('../models/RiderLocation', () => ({}));
    jest.doMock('../models/Restaurant', () => ({}));
    jest.doMock('../src/queues/dispatch.queue', () => ({
      enqueueDispatch: jest.fn(),
      enqueueOfferTimeout,
      enqueueRetryDispatch: jest.fn(),
    }));
    const service = require('../src/modules/dispatch/dispatch.service');

    await expect(service.recoverPendingOfferTimeouts()).resolves.toBe(100);

    expect(query.limit).toHaveBeenCalledWith(100);
    expect(enqueueOfferTimeout).toHaveBeenCalledTimes(100);
  });
});
