const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const request = require('supertest');
const User = require('../models/User');
const authMiddleware = require('../src/middlewares/auth.middleware');
const allowRoles = require('../src/middlewares/role.middleware');
const authRoutes = require('../src/modules/auth/auth.routes');

const jwtSecret = 'auth-test-secret-with-at-least-32-bytes';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRoutes);
  app.get('/admin-only', authMiddleware, allowRoles('admin'), (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

describe('authentication API', () => {
  const app = createApp();
  let originalSecret;

  beforeAll(() => {
    originalSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = jwtSecret;
  });

  afterAll(() => {
    if (originalSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalSecret;
  });

  test('registers customers by default and never returns password hashes', async () => {
    const create = jest.spyOn(User, 'create').mockImplementation(async (data) => new User(data));
    const response = await request(app).post('/api/auth/register').send({
      name: 'Test Customer',
      email: 'CUSTOMER@example.com',
      password: 'a-safe-password',
    });

    expect(response.status).toBe(201);
    expect(create.mock.calls[0][0].role).toBe('customer');
    expect(create.mock.calls[0][0].password).not.toBe('a-safe-password');
    expect(await bcrypt.compare('a-safe-password', create.mock.calls[0][0].password)).toBe(true);
    expect(response.body.user).toMatchObject({
      email: 'customer@example.com',
      role: 'customer',
    });
    expect(response.body.user).not.toHaveProperty('password');
    expect(jwt.verify(response.body.token, jwtSecret).role).toBe('customer');

    const elevatedRole = await request(app).post('/api/auth/register').send({
      name: 'Admin Attempt',
      email: 'admin@example.com',
      password: 'a-safe-password',
      role: 'admin',
    });
    expect(elevatedRole.status).toBe(400);
  });

  test('logs in with valid credentials and rejects an invalid password', async () => {
    const id = new mongoose.Types.ObjectId();
    const password = await bcrypt.hash('a-safe-password', 4);
    const user = new User({
      _id: id,
      name: 'Existing Rider',
      email: 'rider@example.com',
      password,
      role: 'rider',
    });
    jest.spyOn(User, 'findOne').mockReturnValue({ select: async () => user });
    const findById = jest.spyOn(User, 'findById').mockResolvedValue(user);

    const login = await request(app).post('/api/auth/login').send({
      email: 'RIDER@example.com',
      password: 'a-safe-password',
    });
    expect(login.status).toBe(200);
    expect(login.body.user.role).toBe('rider');
    expect(login.body.user).not.toHaveProperty('password');

    const invalid = await request(app).post('/api/auth/login').send({
      email: 'RIDER@example.com',
      password: 'wrong-password',
    });
    expect(invalid.status).toBe(401);
    expect(invalid.body.error.code).toBe('INVALID_CREDENTIALS');

    const me = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${login.body.token}`);
    expect(me.status).toBe(200);
    expect(findById).toHaveBeenCalledWith(id.toString());
    expect(me.body.user.id).toBe(id.toString());
    expect(me.body.user).not.toHaveProperty('password');
  });

  test.each([
    ['missing', undefined, 'AUTHENTICATION_REQUIRED'],
    ['invalid', 'Bearer invalid-token', 'INVALID_TOKEN'],
    [
      'expired',
      `Bearer ${jwt.sign(
        { userId: new mongoose.Types.ObjectId().toString(), role: 'customer' },
        jwtSecret,
        { algorithm: 'HS256', expiresIn: -1 },
      )}`,
      'TOKEN_EXPIRED',
    ],
  ])('rejects a %s JWT', async (_label, authorization, errorCode) => {
    const result = await request(app)
      .get('/api/auth/me')
      .set(authorization ? 'Authorization' : 'X-Test-Header', authorization || 'missing');
    expect(result.status).toBe(401);
    expect(result.body.error.code).toBe(errorCode);
  });

  test('rejects an authenticated customer from an admin-only route', async () => {
    const userId = new mongoose.Types.ObjectId().toString();
    const token = jwt.sign(
      { userId, role: 'customer' },
      jwtSecret,
      {
        algorithm: 'HS256',
        expiresIn: '1h',
        subject: userId,
      },
    );
    const response = await request(app)
      .get('/admin-only')
      .set('Authorization', `Bearer ${token}`);
    expect(response.status).toBe(403);
  });
});
