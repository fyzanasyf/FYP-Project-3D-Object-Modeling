import jwt from 'jsonwebtoken';
import { httpError } from './http.js';

export function jwtSecret() {
  const s = process.env.JWT_SECRET;
  if (s && s.length >= 16) return s;
  if (process.env.VERCEL) throw httpError(500, 'JWT_SECRET is missing or shorter than 16 characters. Set it in Vercel environment variables.');
  return 'voxa-local-development-secret';
}

export function signToken(user) {
  return jwt.sign({ sub: String(user._id), name: user.name }, jwtSecret(), { expiresIn: '30d' });
}

export function requireAuth(req, _res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return next(httpError(401, 'Sign in to continue.'));
  try {
    const payload = jwt.verify(token, jwtSecret());
    req.userId = payload.sub;
    next();
  } catch (e) {
    if (e.status) return next(e);
    next(httpError(401, 'Your session has expired. Sign in again.'));
  }
}
