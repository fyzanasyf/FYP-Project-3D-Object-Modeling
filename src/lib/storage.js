// M2 – Data Transfer Module (browser side). Uploads go straight to Vercel Blob over HTTPS with a
// short-lived token from /api/uploads/token, or to the local dev server when Blob is not configured.
import { upload } from '@vercel/blob/client';
import { getConfig, getToken } from './api.js';

const safeName = (n) => String(n || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-80);

/**
 * @param {Blob|File|ArrayBuffer} data
 * @param {{name:string, userId:string, contentType?:string, onProgress?:(pct:number)=>void}} o
 * @returns {Promise<{url, pathname, size, storage, contentType}>}
 */
export async function uploadFile(data, { name, userId, contentType = 'application/octet-stream', onProgress }) {
  const blob = data instanceof Blob ? data : new Blob([data], { type: contentType });
  const cfg = await getConfig();
  if (cfg.storage === 'blob') {
    const pathname = `scans/${userId}/${Date.now()}-${safeName(name)}`;
    const res = await upload(pathname, blob, {
      access: 'public',
      handleUploadUrl: '/api/uploads/token',
      headers: { Authorization: `Bearer ${getToken()}` },
      contentType,
      multipart: blob.size > 8 * 1024 * 1024,
      onUploadProgress: onProgress ? (e) => onProgress(e.percentage) : undefined,
    });
    return { url: res.url, pathname: res.pathname, size: blob.size, storage: 'blob', contentType };
  }
  if (cfg.storage === 'local') {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/uploads/local?name=${encodeURIComponent(safeName(name))}`);
      xhr.setRequestHeader('Authorization', `Bearer ${getToken()}`);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress && onProgress((e.loaded / e.total) * 100);
      xhr.onload = () => {
        try {
          const body = JSON.parse(xhr.responseText);
          if (xhr.status >= 300) reject(new Error(body.error || 'Upload failed'));
          else resolve({ ...body, contentType });
        } catch { reject(new Error('Upload failed')); }
      };
      xhr.onerror = () => reject(new Error('Upload failed. Check your connection.'));
      xhr.send(blob);
    });
  }
  throw new Error('File storage is not connected on the server. In Vercel open Storage → Blob, connect the store to this project for all environments, then redeploy. Open /api/health to check: "storage" should say "blob".');
}

/** Downloads a stored file as an ArrayBuffer with progress. */
export async function downloadFile(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download file (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || 0;
  if (!res.body || !total || !onProgress) return res.arrayBuffer();
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded / total);
  }
  const out = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out.buffer;
}