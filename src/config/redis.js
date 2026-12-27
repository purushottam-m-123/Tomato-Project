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
  if (connection.status === 'ready') {
    return connection;
  }
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      connection.removeListener('ready', onReady);
      connection.removeListener('end', onEnd);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('Redis connection ended before becoming ready'));
    };
    connection.once('ready', onReady);
    connection.once('end', onEnd);
    if (connection.status === 'ready') {
      onReady();
    } else if (connection.status === 'end') {
      onEnd();
    }
  });
  return connection;
}

module.exports = {
  getRedisUrl,
  createRedisConnection,
  connectRedis,
};
