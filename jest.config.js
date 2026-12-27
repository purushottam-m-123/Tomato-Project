module.exports = {
  clearMocks: true,
  restoreMocks: true,
  testEnvironment: 'node',
  testMatch: [
    '<rootDir>/tests/auth.test.js',
    '<rootDir>/tests/orders.test.js',
    '<rootDir>/tests/payments.test.js',
    '<rootDir>/tests/dispatch.test.js',
    '<rootDir>/tests/tracking.test.js',
    '<rootDir>/tests/support.test.js',
    '<rootDir>/tests/simulator.test.js',
    '<rootDir>/tests/swagger.test.js',
    '<rootDir>/tests/free.test.js',
    '<rootDir>/tests/dispatch.recovery.test.js',
    '<rootDir>/tests/redis.test.js',
  ],
};
