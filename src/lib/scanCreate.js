// Shared flow for every scan source: validate (M3) → upload (M2) → register with the API (M6/M7).
import {
  extractPlyHeaderText, validatePlyHeader, validateMetadata, validateFileBasics, allPassed,
} from '../../shared/validation.js';
import { sha256Hex } from './sha256.js';
import { uploadFile } from './storage.js';
import { api } from './api.js';
import { putBuffer } from './scanCache.js';

/** Runs every browser-side check. Returns { checks, passed, header, checksum }. */
export async function validateScanFile(buffer, { name, metadata }) {
  const checks = [...validateFileBasics(name, buffer.byteLength)];
  const bytes = new Uint8Array(buffer);
  const h = extractPlyHeaderText(bytes);
  let headerText = '', headerByteLength = 0;
  if (!h) {
    checks.push({ key: 'ply-magic', label: 'PLY header is readable', ok: false, message: 'No "end_header" line found. Is this really a PLY file?' });
  } else {
    headerText = h.text; headerByteLength = h.byteLength;
    checks.push(...validatePlyHeader(h.text, { fileSize: buffer.byteLength, headerByteLength }).checks);
  }
  checks.push(...validateMetadata(metadata));
  const value = await sha256Hex(bytes);
  checks.push({ key: 'checksum', label: 'SHA-256 checksum computed', ok: true, message: value.slice(0, 16) + '…' });
  return { checks, passed: allPassed(checks), headerText, headerByteLength, checksum: { algorithm: 'SHA-256', value } };
}

/**
 * Uploads a validated PLY plus optional extra files, then registers the scan.
 * @param {object} p
 * @param {ArrayBuffer} p.buffer
 * @param {object} p.validation  result of validateScanFile
 * @param {object} p.user
 * @param {object} p.form        { title, description, source, metadata, tags }
 * @param {Array<{kind, data:Blob|ArrayBuffer, name, contentType}>} [p.extras]
 * @param {object} [p.ai]        pre-computed AI results (camera capture)
 * @param {(pct:number, label:string)=>void} [p.onProgress]
 */
export async function uploadAndRegister({ buffer, validation, user, form, extras = [], ai = null, onProgress = () => {} }) {
  const fileName = form.fileName || `${(form.title || 'scan').replace(/\s+/g, '-').toLowerCase()}.ply`;
  const raw = await uploadFile(buffer, {
    name: fileName, userId: user._id, contentType: 'application/octet-stream',
    onProgress: (p) => onProgress(p * (extras.length ? 0.8 : 1), 'Uploading scan'),
  });
  const extraFiles = [];
  for (let i = 0; i < extras.length; i++) {
    const ex = extras[i];
    onProgress(80 + (i / extras.length) * 20, `Uploading ${ex.kind}`);
    const up = await uploadFile(ex.data, { name: ex.name, userId: user._id, contentType: ex.contentType });
    extraFiles.push({ ...up, kind: ex.kind });
  }
  const { scan } = await api('/api/scans', {
    method: 'POST',
    body: {
      title: form.title, description: form.description, source: form.source, tags: form.tags || [],
      metadata: form.metadata,
      header: validation.headerText, headerByteLength: validation.headerByteLength,
      checksum: validation.checksum,
      clientChecks: validation.checks,
      file: { ...raw, checksum: validation.checksum.value },
      extraFiles,
      ai,
    },
  });
  putBuffer(scan._id, buffer);
  // Server-side checksum verification of the stored copy (non-blocking for the user)
  api(`/api/scans/${scan._id}/verify`, { method: 'POST' }).catch(() => {});
  onProgress(100, 'Registered');
  return scan;
}
