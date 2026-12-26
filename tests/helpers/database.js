const mongoose = require('mongoose');

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const TEST_DATABASE_NAME = /(^|[-_])(dev(elopment)?|test(ing)?|sim(ulator)?|eval(uation)?)([-_]|$)/i;

function assertSafeTestMongoUri(uri) {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Integration tests cannot connect while NODE_ENV=production');
  }

  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error('Integration tests require a valid test MongoDB URI');
  }
  if (!['mongodb:', 'mongodb+srv:'].includes(parsed.protocol)) {
    throw new Error('Integration tests require a MongoDB URI');
  }

  const databaseName = decodeURIComponent(parsed.pathname.slice(1).split('/')[0] || '');
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  const remoteTestOptIn =
    process.env.ALLOW_REMOTE_TEST_DATABASES === 'true' &&
    TEST_DATABASE_NAME.test(databaseName);
  if (!isLoopback && !remoteTestOptIn) {
    throw new Error(
      'Remote integration databases require ALLOW_REMOTE_TEST_DATABASES=true and a test-marked database name',
    );
  }
  return true;
}

async function connectReplicaSet(prefix) {
  assertSafeTestMongoUri(process.env.MONGODB_URI);
  const databaseName = `${prefix}_test_${process.pid}_${Date.now()}`;
  await mongoose.connect(process.env.MONGODB_URI, { dbName: databaseName });
  const hello = await mongoose.connection.db.admin().command({ hello: 1 });
  if (!hello.setName && hello.msg !== 'isdbgrid') {
    throw new Error('Integration tests require a MongoDB replica set');
  }
  return databaseName;
}

async function closeTestDatabase() {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
}

module.exports = {
  assertSafeTestMongoUri,
  closeTestDatabase,
  connectReplicaSet,
};
