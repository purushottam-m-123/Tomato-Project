const jwt = require('jsonwebtoken');

const roles = new Set(['customer', 'restaurant', 'rider', 'admin']);

function getJwtSecret() {
  const secret = process.env.JWT_SECRET;
  if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
    const error = new Error('JWT_SECRET must be configured with at least 32 bytes');
    error.name = 'TokenConfigurationError';
    throw error;
  }
  return secret;
}

function generateToken(user) {
  const userId = String(user._id || user.id || '');
  if (!userId || !roles.has(user.role)) {
    throw new TypeError('A valid user ID and role are required to create a token');
  }

  return jwt.sign(
    { userId, role: user.role },
    getJwtSecret(),
    {
      algorithm: 'HS256',
      expiresIn: process.env.JWT_EXPIRES_IN || '1h',
      subject: userId,
    },
  );
}

module.exports = { generateToken, getJwtSecret };
