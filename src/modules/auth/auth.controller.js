const { z } = require('zod');
const { generateToken, getJwtSecret } = require('../../utils/generateToken');
const {
  findUserById,
  loginUser,
  registerUser,
} = require('./auth.service');

const passwordSchema = z
  .string()
  .min(8)
  .max(72)
  .refine((password) => Buffer.byteLength(password, 'utf8') <= 72, {
    message: 'Password must be at most 72 bytes',
  });

const registerSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
    password: passwordSchema,
  })
  .strict();

const loginSchema = z
  .object({
    email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()),
    password: passwordSchema,
  })
  .strict();

function validationError(res, error) {
  return res.status(400).json({
    error: {
      code: 'VALIDATION_ERROR',
      message: 'Request data is invalid',
      details: error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
    },
  });
}

function toPublicUser(user) {
  const record = typeof user.toObject === 'function' ? user.toObject() : user;
  return {
    id: String(record._id || record.id),
    name: record.name,
    email: record.email,
    role: record.role,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

async function register(req, res, next) {
  const result = registerSchema.safeParse(req.body);
  if (!result.success) {
    return validationError(res, result.error);
  }

  try {
    getJwtSecret();
    const user = await registerUser(result.data);
    return res.status(201).json({
      token: generateToken(user),
      user: toPublicUser(user),
    });
  } catch (error) {
    return next(error);
  }
}

async function login(req, res, next) {
  const result = loginSchema.safeParse(req.body);
  if (!result.success) {
    return validationError(res, result.error);
  }

  try {
    getJwtSecret();
    const user = await loginUser(result.data);
    return res.status(200).json({
      token: generateToken(user),
      user: toPublicUser(user),
    });
  } catch (error) {
    return next(error);
  }
}

async function me(req, res, next) {
  try {
    const user = await findUserById(req.user.userId);
    if (!user) {
      return res.status(404).json({
        error: { code: 'USER_NOT_FOUND', message: 'User account was not found' },
      });
    }
    return res.status(200).json({ user: toPublicUser(user) });
  } catch (error) {
    return next(error);
  }
}

module.exports = { login, me, register };
