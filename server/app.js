import express from 'express';
import cors from 'cors';
import { connectDB, dbState } from './db.js';
import { HttpError } from './lib/http.js';
import { storageMode, blobTokenName } from './lib/storage.js';
import authRoutes from './routes/auth.js';
import uploadRoutes, { localFiles } from './routes/uploads.js';
import scanRoutes from './routes/scans.js';
import ai3dRoutes, { ai3dProvider } from './routes/ai3d.js';
import { MAX_UPLOAD_MB } from '../shared/validation.js';

// M6 – Backend/API Module (Express REST API). Runs as one Vercel Function (api/index.js)
// and inside the Vite dev server during local development.
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(cors({ origin: true }));

// Endpoints that work without the database
app.get('/api/health', async (_req, res) => {
  let db = dbState();
  let dbError = null;
  try { await connectDB(); db = dbState(); } catch (e) { dbError = e.message; }
  res.json({
    ok: !dbError && storageMode() !== 'none',
    api: 'up', db, dbError, storage: storageMode(),
    // which settings this deployment can see (names only, never values)
    env: {
      MONGODB_URI: !!process.env.MONGODB_URI,
      JWT_SECRET: !!process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 16,
      blobToken: blobTokenName() || 'missing',
      FAL_KEY: !!(process.env.FAL_KEY || process.env.FAL_API_KEY),
      onVercel: !!process.env.VERCEL,
      deployment: process.env.VERCEL_ENV || 'local',
    },
    time: new Date().toISOString(), version: '1.0.1',
  });
});

app.get('/api/config', (_req, res) => {
  res.json({ storage: storageMode(), maxUploadMB: MAX_UPLOAD_MB, ai3d: ai3dProvider() });
});

app.use('/api/files/local', localFiles);

// Everything below needs MongoDB
app.use('/api', async (_req, _res, next) => {
  try { await connectDB(); next(); } catch (e) { next(e); }
});

// Raw-body local upload must be registered before the JSON parser
app.use('/api/uploads', (req, res, next) => (req.path === '/local' ? uploadRoutes(req, res, next) : next()));
app.use(express.json({ limit: '4mb' }));
app.use('/api/auth', authRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api', ai3dRoutes);
app.use('/api', scanRoutes);

app.use('/api', (_req, _res, next) => next(new HttpError(404, 'API route not found.')));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[api]', err);
  const body = { error: err.message || 'Something went wrong.' };
  if (err.details) body.details = err.details;
  if (err.name === 'ValidationError') { body.error = Object.values(err.errors).map((e) => e.message).join(' '); }
  res.status(err.name === 'ValidationError' ? 400 : status).json(body);
});

export default app;