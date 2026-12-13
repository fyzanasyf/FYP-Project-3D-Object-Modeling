import { Router } from 'express';
import express from 'express';
import fs from 'node:fs';
import { handleUpload } from '@vercel/blob/client';
import { ah, httpError } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { storageMode, saveLocal, localPathFromUrl, blobToken } from '../lib/storage.js';
import { MAX_UPLOAD_MB } from '../../shared/validation.js';

const r = Router();

export const ALLOWED_CONTENT_TYPES = [
  'application/octet-stream', 'application/x-ply', 'application/ply', 'text/plain',
  'application/json', 'model/gltf-binary', 'model/vnd.usdz+zip', 'image/jpeg', 'image/png', 'image/webp',
];

// M2 – Vercel Blob client-upload token endpoint. The browser (or the iOS app) calls this first,
// then uploads the file directly to Blob storage.
r.post('/token', requireAuth, ah(async (req, res) => {
  if (storageMode() !== 'blob') throw httpError(400, 'Vercel Blob is not connected to this deployment. Connect a Blob store in Vercel → Storage, then redeploy.');
  const userId = req.userId;
  const result = await handleUpload({
    token: blobToken(),
    body: req.body,
    request: req,
    onBeforeGenerateToken: async (pathname) => {
      if (!pathname.startsWith(`scans/${userId}/`)) throw new Error('Upload path is not allowed for this account.');
      return {
        allowedContentTypes: ALLOWED_CONTENT_TYPES,
        maximumSizeInBytes: MAX_UPLOAD_MB * 1024 * 1024,
        addRandomSuffix: true,
        tokenPayload: JSON.stringify({ userId }),
      };
    },
  });
  res.json(result);
}));

// Local development driver: raw body upload saved to .data/uploads
r.post('/local', requireAuth, express.raw({ type: () => true, limit: `${MAX_UPLOAD_MB}mb` }), ah(async (req, res) => {
  if (storageMode() !== 'local') throw httpError(400, 'Local uploads are only available in development.');
  if (!req.body || !req.body.length) throw httpError(400, 'Upload body is empty.');
  const saved = await saveLocal(req.userId, req.query.name, req.body);
  res.status(201).json({ ...saved, contentType: req.headers['content-type'] || 'application/octet-stream' });
}));

export const localFiles = Router();
localFiles.get('/*', (req, res, next) => {
  if (storageMode() !== 'local') return next(httpError(404, 'Not found'));
  try {
    const full = localPathFromUrl('/api/files/local/' + req.params[0]);
    if (!fs.existsSync(full)) return next(httpError(404, 'File not found'));
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.sendFile(full);
  } catch (e) {
    next(httpError(400, e.message));
  }
});

export default r;