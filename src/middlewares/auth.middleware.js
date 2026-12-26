const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('../utils/generateToken');

const roles = new Set(['customer', 'restaurant', 'rider', 'admin']);

function unauthorized(res, code, message) {
  return res.status(401).json({ error: { code, message } });
}

function authMiddleware(req, res, next) {
  const authorization = req.get('authorization');
  const match = typeof authorization === 'string'
    ? authorization.match(/^Bearer\s+(\S+)$/i)
    : null;

  if (!match) {
    return unauthorized(res, 'AUTHENTICATION_REQUIRED', 'A bearer token is required');
  }

  try {
    const payload = jwt.verify(match[1], getJwtSecret(), {
      algorithms: ['HS256'],
    });
    if (
      typeof payload === 'string' ||
      typeof payload.userId !== 'string' ||
      !/^[a-f\d]{24}$/i.test(payload.userId) ||
      typeof payload.role !== 'string' ||
      !roles.has(payload.role) ||
      payload.sub !== payload.userId
    ) {
      return unauthorized(res, 'INVALID_TOKEN', 'The authentication token is invalid');
    }

    req.user = { userId: payload.userId, role: payload.role };
    return next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return unauthorized(res, 'TOKEN_EXPIRED', 'The authentication token has expired');
    }
    if (error.name === 'JsonWebTokenError' || error.name === 'NotBeforeError') {
      return unauthorized(res, 'INVALID_TOKEN', 'The authentication token is invalid');
    }
    return next(error);
  }
}

module.exports = authMiddleware;
