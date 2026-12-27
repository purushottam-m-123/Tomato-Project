const { EventEmitter } = require('node:events');
const { connectRedis } = require('../src/config/redis');

describe('Redis connection readiness', () => {
  test('waits for ready after a connection enters reconnecting state', async () => {
    const connection = new EventEmitter();
    connection.status = 'reconnecting';

    const ready = connectRedis(connection);
    await new Promise((resolve) => setImmediate(resolve));
    connection.status = 'ready';
    connection.emit('ready');

    await expect(ready).resolves.toBe(connection);
    expect(connection.listenerCount('ready')).toBe(0);
    expect(connection.listenerCount('end')).toBe(0);
  });

  test('rejects if Redis ends before reconnecting', async () => {
    const connection = new EventEmitter();
    connection.status = 'reconnecting';
    const ready = connectRedis(connection);
    connection.status = 'end';
    connection.emit('end');

    await expect(ready).rejects.toThrow(
      'Redis connection ended before becoming ready',
    );
    expect(connection.listenerCount('ready')).toBe(0);
    expect(connection.listenerCount('end')).toBe(0);
  });
});
