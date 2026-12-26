const bcrypt = require('bcryptjs');
const User = require('../../../models/User');

const SALT_ROUNDS = 12;

class AuthenticationError extends Error {
  constructor() {
    super('Email or password is incorrect');
    this.name = 'AuthenticationError';
    this.code = 'INVALID_CREDENTIALS';
  }
}

async function registerUser({ name, email, password }) {
  const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  return User.create({
    name,
    email,
    password: passwordHash,
    role: 'customer',
  });
}

async function loginUser({ email, password }) {
  const user = await User.findOne({ email }).select('+password');
  if (!user || !(await bcrypt.compare(password, user.password))) {
    throw new AuthenticationError();
  }
  return user;
}

async function findUserById(userId) {
  return User.findById(userId);
}

module.exports = {
  AuthenticationError,
  findUserById,
  loginUser,
  registerUser,
};
