import { Router } from 'express';
import bcrypt from 'bcryptjs';
import User from '../models/User.js';
import { ah, httpError } from '../lib/http.js';
import { requireAuth, signToken } from '../lib/auth.js';

const r = Router();
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

r.post('/register', ah(async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || String(name).trim().length < 2) throw httpError(400, 'Enter your name (at least 2 characters).');
  if (!EMAIL.test(email || '')) throw httpError(400, 'Enter a valid email address.');
  if (!password || String(password).length < 8) throw httpError(400, 'Use a password with at least 8 characters.');
  const exists = await User.findOne({ email: String(email).toLowerCase() });
  if (exists) throw httpError(409, 'An account with this email already exists. Sign in instead.');
  const user = await User.create({ name: String(name).trim(), email, passwordHash: await bcrypt.hash(String(password), 10) });
  res.status(201).json({ token: signToken(user), user });
}));

r.post('/login', ah(async (req, res) => {
  const { email, password } = req.body || {};
  const user = await User.findOne({ email: String(email || '').toLowerCase() });
  if (!user || !(await bcrypt.compare(String(password || ''), user.passwordHash))) {
    throw httpError(401, 'Email or password is incorrect.');
  }
  res.json({ token: signToken(user), user });
}));

r.get('/me', requireAuth, ah(async (req, res) => {
  const user = await User.findById(req.userId);
  if (!user) throw httpError(401, 'Account not found. Sign in again.');
  res.json({ user });
}));

r.patch('/me', requireAuth, ah(async (req, res) => {
  const user = await User.findById(req.userId);
  if (!user) throw httpError(404, 'Account not found.');
  const { name, preferences } = req.body || {};
  if (name !== undefined) {
    if (String(name).trim().length < 2) throw httpError(400, 'Name must be at least 2 characters.');
    user.name = String(name).trim();
  }
  if (preferences && typeof preferences === 'object') {
    for (const k of ['maxPoints', 'units', 'aiDevice']) if (preferences[k] !== undefined) user.preferences[k] = preferences[k];
  }
  await user.save();
  res.json({ user });
}));

export default r;
