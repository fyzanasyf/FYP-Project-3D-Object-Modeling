// AI image-to-3D through fal.ai (TRELLIS). The API key stays on the server (FAL_KEY); the browser sends
// small JPEG data URIs, gets a job id back and polls it. Each call to this function is short, so it fits
// Vercel's function limits even though generation takes 30–90 s on fal's GPUs.
import { Router } from 'express';
import { ah, httpError } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import AiJob from '../models/AiJob.js';

const r = Router();
const QUEUE = 'https://queue.fal.run/';
const MAX_IMAGE_BYTES = 1.4 * 1024 * 1024; // per data URI; the whole request must stay under 4 MB
export const falKey = () => process.env.FAL_KEY || process.env.FAL_API_KEY || '';
export const ai3dProvider = () => (falKey() ? 'fal' : 'huggingface');
const dailyLimit = () => Math.max(1, parseInt(process.env.AI3D_DAILY_LIMIT, 10) || 25);

async function falFetch(url, init = {}) {
  const res = await fetch(url, { ...init, headers: { Authorization: `Key ${falKey()}`, 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text.slice(0, 300) }; }
  return { ok: res.ok, status: res.status, data };
}

const detailOf = (data) => {
  const d = data?.detail;
  if (Array.isArray(d)) return d.map((x) => x.msg || JSON.stringify(x)).join('; ');
  return typeof d === 'string' ? d : data?.error || data?.message || '';
};

r.post('/ai3d/jobs', requireAuth, ah(async (req, res) => {
  if (!falKey()) throw httpError(501, 'No AI 3D key is set on the server (FAL_KEY).');
  const images = Array.isArray(req.body?.images) ? req.body.images.slice(0, 8) : [];
  if (!images.length) throw httpError(400, 'Send at least one photo.');
  for (const img of images) {
    if (typeof img !== 'string' || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) throw httpError(400, 'Photos must be JPEG, PNG or WebP data URIs.');
    if (img.length > MAX_IMAGE_BYTES) throw httpError(413, 'A photo is too large. Send it at most 1600 px on the long side.');
  }
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const used = await AiJob.countDocuments({ owner: req.userId, createdAt: { $gte: since } });
  if (used >= dailyLimit()) throw httpError(429, `You have built ${used} AI models in the last 24 hours, the daily limit on this server. Try again tomorrow.`);

  const multi = images.length > 1;
  const model = multi ? 'fal-ai/trellis/multi' : 'fal-ai/trellis';
  const input = multi ? { image_urls: images, multiimage_algo: 'stochastic' } : { image_url: images[0] };
  const sub = await falFetch(QUEUE + model, { method: 'POST', body: JSON.stringify(input) });
  if (!sub.ok || !sub.data?.request_id) {
    const why = detailOf(sub.data) || `status ${sub.status}`;
    if (sub.status === 401 || sub.status === 403) throw httpError(502, `The AI provider rejected the server's key (${why}). Check FAL_KEY in Vercel.`);
    if (sub.status === 402 || /balance|credit|billing/i.test(why)) throw httpError(402, `The AI provider account has no credit left (${why}). Add credit at fal.ai.`);
    throw httpError(502, `The AI provider could not start the job: ${why}`);
  }
  const job = await AiJob.create({
    owner: req.userId, provider: 'fal', model, views: images.length,
    requestId: sub.data.request_id,
    statusUrl: sub.data.status_url || `${QUEUE}fal-ai/trellis/requests/${sub.data.request_id}/status`,
    responseUrl: sub.data.response_url || `${QUEUE}fal-ai/trellis/requests/${sub.data.request_id}`,
  });
  res.status(201).json({ id: job._id, provider: 'fal', model, remaining: dailyLimit() - used - 1 });
}));

r.get('/ai3d/jobs/:id', requireAuth, ah(async (req, res) => {
  const job = await AiJob.findOne({ _id: req.params.id, owner: req.userId });
  if (!job) throw httpError(404, 'AI job not found.');
  if (job.status === 'completed') return res.json({ status: 'completed', meshUrl: job.meshUrl });
  if (job.status === 'failed') return res.json({ status: 'failed', error: job.error });
  const st = await falFetch(job.statusUrl, { method: 'GET' });
  if (!st.ok) throw httpError(502, `Could not read the AI job status (${detailOf(st.data) || st.status}).`);
  const s = st.data?.status;
  if (s === 'COMPLETED') {
    const out = await falFetch(job.responseUrl, { method: 'GET' });
    const meshUrl = out.data?.model_mesh?.url;
    if (!out.ok || !meshUrl) {
      job.status = 'failed';
      job.error = detailOf(out.data) || 'The AI provider returned no model.';
      await job.save();
      return res.json({ status: 'failed', error: job.error });
    }
    job.status = 'completed'; job.meshUrl = meshUrl;
    await job.save();
    return res.json({ status: 'completed', meshUrl });
  }
  const status = s === 'IN_QUEUE' ? 'queued' : 'running';
  if (job.status !== status) { job.status = status; await job.save(); }
  res.json({ status, position: st.data?.queue_position ?? null });
}));

export default r;
