import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { del } from '@vercel/blob';

// Two storage drivers:
//  - "blob":  Vercel Blob (production). Browsers upload straight to Blob with a short-lived token,
//             which avoids the 4.5 MB request limit of Vercel Functions.
//  - "local": files on disk in .data/uploads (local development only, when no Blob token is set).

export const LOCAL_DIR = path.resolve(process.cwd(), '.data', 'uploads');

/**
 * Finds the Vercel Blob token. Vercel names it BLOB_READ_WRITE_TOKEN by default, but if a custom
 * prefix was chosen when connecting the store it becomes e.g. VOXA_FILES_READ_WRITE_TOKEN.
 */
export function blobToken() {
  if (process.env.BLOB_READ_WRITE_TOKEN) return process.env.BLOB_READ_WRITE_TOKEN.trim();
  const found = Object.entries(process.env).find(
    ([k, v]) => k.endsWith('READ_WRITE_TOKEN') && String(v || '').trim().startsWith('vercel_blob_rw_')
  );
  return found ? String(found[1]).trim() : null;
}

export function blobTokenName() {
  if (process.env.BLOB_READ_WRITE_TOKEN) return 'BLOB_READ_WRITE_TOKEN';
  const found = Object.entries(process.env).find(
    ([k, v]) => k.endsWith('READ_WRITE_TOKEN') && String(v || '').trim().startsWith('vercel_blob_rw_')
  );
  return found ? found[0] : null;
}

export function storageMode() {
  if (blobToken()) return 'blob';
  if (!process.env.VERCEL) return 'local';
  return 'none';
}

export function isAllowedFileUrl(url, storage) {
  if (storage === 'local') return typeof url === 'string' && url.startsWith('/api/files/local/');
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.blob.vercel-storage.com');
  } catch {
    return false;
  }
}

export async function saveLocal(userId, name, buffer) {
  const safe = String(name || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);
  const rel = path.join(String(userId), `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${safe}`);
  const full = path.join(LOCAL_DIR, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, buffer);
  return { url: '/api/files/local/' + rel.split(path.sep).join('/'), pathname: rel, size: buffer.length, storage: 'local' };
}

export function localPathFromUrl(url) {
  const rel = decodeURIComponent(url.replace('/api/files/local/', ''));
  const full = path.resolve(LOCAL_DIR, rel);
  if (!full.startsWith(LOCAL_DIR)) throw new Error('Invalid path');
  return full;
}

export async function readStoredFile(file) {
  if (file.storage === 'local') return fs.readFile(localPathFromUrl(file.url));
  const res = await fetch(file.url);
  if (!res.ok) throw new Error(`Storage returned ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

export async function deleteStoredFiles(files) {
  const blobUrls = files.filter((f) => f.storage === 'blob').map((f) => f.url);
  if (blobUrls.length && blobToken()) {
    try { await del(blobUrls, { token: blobToken() }); } catch (e) { console.warn('Blob delete failed:', e.message); }
  }
  for (const f of files.filter((x) => x.storage === 'local')) {
    try { await fs.unlink(localPathFromUrl(f.url)); } catch { /* already gone */ }
  }
}