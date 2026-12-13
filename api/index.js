// Vercel Function entry point. vercel.json rewrites every /api/* request here,
// and Express routes it using the original URL.
import app from '../server/app.js';

export default app;
