import { Router } from 'express';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import Scan from '../models/Scan.js';
import ScanFile, { FILE_KINDS } from '../models/ScanFile.js';
import Measurement from '../models/Measurement.js';
import ProcessingJob from '../models/ProcessingJob.js';
import { ah, httpError, pick } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { isAllowedFileUrl, deleteStoredFiles, readStoredFile } from '../lib/storage.js';
import {
  validateMetadata, validatePlyHeader, validateChecksum, allPassed, ALLOWED_SOURCES,
} from '../../shared/validation.js';

const r = Router();
r.use(requireAuth);

const isId = (id) => mongoose.isValidObjectId(id);

async function ownScan(req) {
  if (!isId(req.params.id)) throw httpError(404, 'Scan not found.');
  const scan = await Scan.findOne({ _id: req.params.id, owner: req.userId });
  if (!scan) throw httpError(404, 'Scan not found.');
  return scan;
}

function cleanFileInput(f) {
  if (!f || typeof f !== 'object') throw httpError(400, 'File details are missing.');
  const storage = f.storage === 'local' ? 'local' : 'blob';
  if (!isAllowedFileUrl(f.url, storage)) throw httpError(400, 'File URL is not from this app\'s storage.');
  return {
    url: f.url,
    pathname: String(f.pathname || ''),
    storage,
    size: Number(f.size) || 0,
    contentType: String(f.contentType || 'application/octet-stream'),
    checksum: String(f.checksum || ''),
  };
}

async function recomputeStorage(scanId) {
  const files = await ScanFile.find({ scan: scanId }, 'size');
  const total = files.reduce((s, f) => s + (f.size || 0), 0);
  await Scan.updateOne({ _id: scanId }, { storageBytes: total });
  return total;
}

// ---------- Scans ----------

r.get('/scans', ah(async (req, res) => {
  const { q, status, source, sort = 'new' } = req.query;
  const limit = Math.min(parseInt(req.query.limit, 10) || 24, 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const filter = { owner: req.userId };
  if (status) filter.status = status;
  if (source) filter.source = source;
  if (q) filter.title = { $regex: String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const sorts = { new: { createdAt: -1 }, old: { createdAt: 1 }, name: { title: 1 }, size: { storageBytes: -1 } };
  const [items, total] = await Promise.all([
    Scan.find(filter).sort(sorts[sort] || sorts.new).skip((page - 1) * limit).limit(limit).lean(),
    Scan.countDocuments(filter),
  ]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));

// M2 + M3: register an uploaded scan package. The server re-runs the shared validation rules.
r.post('/scans', ah(async (req, res) => {
  const body = req.body || {};
  const source = ALLOWED_SOURCES.includes(body.source) ? body.source : 'upload';
  const metadata = body.metadata || {};
  const file = cleanFileInput(body.file);

  const checks = [];
  checks.push(...validateMetadata(metadata));
  const { checks: plyChecks, header } = validatePlyHeader(String(body.header || ''), {
    fileSize: file.size,
    headerByteLength: body.headerByteLength,
  });
  checks.push(...plyChecks);
  checks.push(...validateChecksum(body.checksum));
  const passed = allPassed(checks);
  if (!passed) {
    throw httpError(422, 'The scan did not pass validation.', { checks });
  }

  const vertex = header.elements.find((e) => e.name === 'vertex');
  const names = vertex.properties.map((p) => p.name);
  const title = String(body.title || '').trim() || `Scan ${new Date().toLocaleDateString('en-GB')}`;

  const scan = await Scan.create({
    owner: req.userId,
    title: title.slice(0, 120),
    description: String(body.description || '').slice(0, 2000),
    tags: Array.isArray(body.tags) ? body.tags.slice(0, 12).map(String) : [],
    source,
    status: 'validated',
    metadata: {
      ...pick(metadata, ['device', 'units', 'upAxis', 'captureMode', 'scaleSource', 'fovDeg', 'subjectDistance']),
      capturedAt: metadata.capturedAt ? new Date(metadata.capturedAt) : new Date(),
      originalPointCount: vertex.count,
      hasColor: ['red', 'green', 'blue'].every((n) => names.includes(n)),
      hasFaces: header.elements.some((e) => e.name === 'face' && e.count > 0),
      hasLabels: names.includes('label'),
      format: header.format,
      extra: metadata.extra || null,
    },
    validation: {
      passed,
      checks: [...checks, ...(Array.isArray(body.clientChecks) ? body.clientChecks.filter((c) => c && c.key).slice(0, 30) : [])]
        .filter((c, i, arr) => arr.findIndex((x) => x.key === c.key) === i),
      checksum: { algorithm: 'SHA-256', value: body.checksum.value, verified: false },
      validatedAt: new Date(),
    },
    ai: body.ai && typeof body.ai === 'object' ? body.ai : null,
  });

  await ScanFile.create({ ...file, checksum: body.checksum.value, scan: scan._id, owner: req.userId, kind: 'raw' });
  const extra = Array.isArray(body.extraFiles) ? body.extraFiles.slice(0, 6) : [];
  for (const ef of extra) {
    if (!FILE_KINDS.includes(ef.kind) || ef.kind === 'raw') continue;
    await ScanFile.create({ ...cleanFileInput(ef), scan: scan._id, owner: req.userId, kind: ef.kind });
  }
  scan.storageBytes = await recomputeStorage(scan._id);
  res.status(201).json({ scan });
}));

r.get('/scans/:id', ah(async (req, res) => {
  const scan = await ownScan(req);
  const [files, measurementCount, job] = await Promise.all([
    ScanFile.find({ scan: scan._id }).sort({ createdAt: 1 }).lean(),
    Measurement.countDocuments({ scan: scan._id }),
    scan.lastJob ? ProcessingJob.findById(scan.lastJob).lean() : null,
  ]);
  res.json({ scan, files, measurementCount, job });
}));

r.patch('/scans/:id', ah(async (req, res) => {
  const scan = await ownScan(req);
  const b = req.body || {};
  if (b.title !== undefined) {
    const t = String(b.title).trim();
    if (!t) throw httpError(400, 'Title cannot be empty.');
    scan.title = t.slice(0, 120);
  }
  if (b.description !== undefined) scan.description = String(b.description).slice(0, 2000);
  if (Array.isArray(b.tags)) scan.tags = b.tags.slice(0, 12).map((t) => String(t).slice(0, 40));
  if (b.scaleFactor !== undefined) {
    const s = Number(b.scaleFactor);
    if (!(s > 0 && s < 1e6)) throw httpError(400, 'Scale factor must be a positive number.');
    scan.scaleFactor = s;
  }
  if (b.status !== undefined) {
    if (!['uploaded', 'validated', 'processing', 'ready', 'failed'].includes(b.status)) throw httpError(400, 'Unknown status.');
    scan.status = b.status;
  }
  if (b.stats !== undefined) { scan.stats = b.stats; scan.markModified('stats'); }
  if (b.ai !== undefined) { scan.ai = b.ai; scan.markModified('ai'); }
  if (b.thumbnailUrl !== undefined) scan.thumbnailUrl = String(b.thumbnailUrl).slice(0, 600);
  if (b.metadataExtra !== undefined) { scan.metadata.extra = b.metadataExtra; scan.markModified('metadata.extra'); }
  await scan.save();
  res.json({ scan });
}));

r.delete('/scans/:id', ah(async (req, res) => {
  const scan = await ownScan(req);
  const files = await ScanFile.find({ scan: scan._id }).lean();
  await deleteStoredFiles(files);
  await Promise.all([
    ScanFile.deleteMany({ scan: scan._id }),
    Measurement.deleteMany({ scan: scan._id }),
    ProcessingJob.deleteMany({ scan: scan._id }),
    Scan.deleteOne({ _id: scan._id }),
  ]);
  res.json({ ok: true, deletedFiles: files.length });
}));

// ---------- Files ----------

r.post('/scans/:id/files', ah(async (req, res) => {
  const scan = await ownScan(req);
  const kind = req.body?.kind;
  if (!FILE_KINDS.includes(kind) || kind === 'raw') throw httpError(400, 'Unknown file kind.');
  const data = cleanFileInput(req.body);
  const old = await ScanFile.find({ scan: scan._id, kind }).lean();
  if (old.length) {
    await deleteStoredFiles(old);
    await ScanFile.deleteMany({ _id: { $in: old.map((o) => o._id) } });
  }
  const file = await ScanFile.create({ ...data, scan: scan._id, owner: req.userId, kind });
  await recomputeStorage(scan._id);
  res.status(201).json({ file });
}));

// M3: server-side checksum verification of the stored raw file
r.post('/scans/:id/verify', ah(async (req, res) => {
  const scan = await ownScan(req);
  const raw = await ScanFile.findOne({ scan: scan._id, kind: 'raw' });
  if (!raw) throw httpError(404, 'Raw scan file not found.');
  if (raw.size > 120 * 1024 * 1024) {
    return res.json({ verified: null, message: 'File is too large to verify on the server; the browser checksum is kept.' });
  }
  const buf = await readStoredFile(raw);
  const value = crypto.createHash('sha256').update(buf).digest('hex');
  const verified = value === scan.validation.checksum.value;
  scan.validation.checksum.verified = verified;
  scan.validation.checksum.verifiedAt = new Date();
  const idx = scan.validation.checks.findIndex((c) => c.key === 'checksum-server');
  const entry = {
    key: 'checksum-server', label: 'Checksum matches stored file', ok: verified,
    message: verified ? 'Server SHA-256 matches the upload' : 'Stored file differs from the upload. Upload it again.',
  };
  if (idx >= 0) scan.validation.checks[idx] = entry; else scan.validation.checks.push(entry);
  if (!verified) { scan.validation.passed = false; scan.status = 'failed'; }
  await scan.save();
  res.json({ verified, value, scan });
}));

// ---------- Processing jobs ----------

r.get('/scans/:id/jobs', ah(async (req, res) => {
  const scan = await ownScan(req);
  const jobs = await ProcessingJob.find({ scan: scan._id }).sort({ createdAt: -1 }).limit(20).lean();
  res.json({ jobs });
}));

r.post('/scans/:id/jobs', ah(async (req, res) => {
  const scan = await ownScan(req);
  const stages = Array.isArray(req.body?.stages) ? req.body.stages.slice(0, 20).map((s) => ({ key: String(s.key), label: String(s.label), status: 'pending' })) : [];
  const job = await ProcessingJob.create({
    scan: scan._id, owner: req.userId, status: 'running', stages,
    options: req.body?.options || {}, startedAt: new Date(), log: [{ msg: 'Job created in browser worker' }],
  });
  scan.lastJob = job._id;
  scan.status = 'processing';
  await scan.save();
  res.status(201).json({ job });
}));

r.patch('/jobs/:jobId', ah(async (req, res) => {
  if (!isId(req.params.jobId)) throw httpError(404, 'Job not found.');
  const job = await ProcessingJob.findOne({ _id: req.params.jobId, owner: req.userId });
  if (!job) throw httpError(404, 'Job not found.');
  const b = req.body || {};
  if (b.status && ['queued', 'running', 'completed', 'failed', 'cancelled'].includes(b.status)) {
    job.status = b.status;
    if (['completed', 'failed', 'cancelled'].includes(b.status)) job.finishedAt = new Date();
  }
  if (b.stage !== undefined) job.stage = String(b.stage);
  if (b.progress !== undefined) job.progress = Math.max(0, Math.min(100, Number(b.progress) || 0));
  if (Array.isArray(b.stages)) job.stages = b.stages.slice(0, 20);
  if (b.error !== undefined) job.error = String(b.error).slice(0, 2000);
  if (b.log) job.log.push(...[].concat(b.log).slice(0, 20).map((m) => ({ msg: String(m).slice(0, 400) })));
  if (job.log.length > 200) job.log = job.log.slice(-200);
  await job.save();
  if (job.status === 'failed') await Scan.updateOne({ _id: job.scan }, { status: 'failed' });
  res.json({ job });
}));

// ---------- Measurements (M10, M13) ----------

r.get('/scans/:id/measurements', ah(async (req, res) => {
  const scan = await ownScan(req);
  const items = await Measurement.find({ scan: scan._id }).sort({ createdAt: -1 }).lean();
  res.json({ items });
}));

const isPoint = (p) => p && ['x', 'y', 'z'].every((k) => Number.isFinite(Number(p[k])));

r.post('/scans/:id/measurements', ah(async (req, res) => {
  const scan = await ownScan(req);
  const b = req.body || {};
  if (!isPoint(b.a) || !isPoint(b.b)) throw httpError(400, 'Pick two points on the model first.');
  const a = { x: +b.a.x, y: +b.a.y, z: +b.a.z };
  const p = { x: +b.b.x, y: +b.b.y, z: +b.b.z };
  const rawDistance = Math.hypot(a.x - p.x, a.y - p.y, a.z - p.z);
  const item = await Measurement.create({
    scan: scan._id, owner: req.userId, a, b: p, rawDistance,
    distance: rawDistance * (scan.scaleFactor || 1),
    label: String(b.label || 'Distance').slice(0, 80),
    source: b.source === 'ai' ? 'ai' : 'manual',
    note: String(b.note || '').slice(0, 400),
  });
  res.status(201).json({ item });
}));

r.patch('/measurements/:mid', ah(async (req, res) => {
  if (!isId(req.params.mid)) throw httpError(404, 'Measurement not found.');
  const item = await Measurement.findOne({ _id: req.params.mid, owner: req.userId });
  if (!item) throw httpError(404, 'Measurement not found.');
  if (req.body?.label !== undefined) item.label = String(req.body.label).slice(0, 80);
  if (req.body?.note !== undefined) item.note = String(req.body.note).slice(0, 400);
  await item.save();
  res.json({ item });
}));

r.delete('/measurements/:mid', ah(async (req, res) => {
  if (!isId(req.params.mid)) throw httpError(404, 'Measurement not found.');
  const out = await Measurement.deleteOne({ _id: req.params.mid, owner: req.userId });
  if (!out.deletedCount) throw httpError(404, 'Measurement not found.');
  res.json({ ok: true });
}));

// ---------- Dashboard stats ----------

r.get('/stats', ah(async (req, res) => {
  const owner = new mongoose.Types.ObjectId(req.userId);
  const [byStatus, totals, measurements, recent] = await Promise.all([
    Scan.aggregate([{ $match: { owner } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Scan.aggregate([{ $match: { owner } }, {
      $group: {
        _id: null, scans: { $sum: 1 }, bytes: { $sum: '$storageBytes' },
        points: { $sum: { $ifNull: ['$metadata.originalPointCount', 0] } },
      },
    }]),
    Measurement.countDocuments({ owner }),
    Scan.find({ owner }).sort({ createdAt: -1 }).limit(6).lean(),
  ]);
  const status = Object.fromEntries(byStatus.map((s) => [s._id, s.n]));
  res.json({
    scans: totals[0]?.scans || 0,
    storageBytes: totals[0]?.bytes || 0,
    points: totals[0]?.points || 0,
    ready: status.ready || 0,
    status,
    measurements,
    recent,
  });
}));

export default r;
