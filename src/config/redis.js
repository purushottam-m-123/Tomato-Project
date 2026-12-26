const IORedis = require('ioredis');

function getRedisUrl() {
  return process.env.REDIS_URL || 'redis://127.0.0.1:6379';
}

function createRedisConnection(options = {}) {
  const connection = new IORedis(getRedisUrl(), {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
    lazyConnect: true,
    ...options,
  });
  connection.on('error', (error) => {
    console.error('Redis connection error', {
      code: error.code || 'REDIS_ERROR',
    });
  });
  return connection;
}

async function connectRedis(connection) {
  if (connection.status === 'wait') {
    await connection.connect();
  }
  return connection;
}

module.exports = {
  getRedisUrl,
  createRedisConnection,
  connectRedis,
};
