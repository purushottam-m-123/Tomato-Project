const roles = new Set(['customer', 'restaurant', 'rider', 'admin']);

function allowRoles(...allowedRoles) {
  if (
    allowedRoles.length === 0 ||
    allowedRoles.some((role) => !roles.has(role))
  ) {
    throw new TypeError('allowRoles requires one or more valid user roles');
  }

  return function roleMiddleware(req, res, next) {
    if (!req.user) {
      return res.status(401).json({
        error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required' },
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: { code: 'FORBIDDEN', message: 'You do not have permission to access this resource' },
      });
    }

    return next();
  };
}

module.exports = allowRoles;
