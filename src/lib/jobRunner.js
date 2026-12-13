// Orchestrates one processing job for a scan: downloads the raw PLY, runs the worker pipeline,
// exports GLB results, uploads them and reports progress to the ProcessingJob document.
import { api } from './api.js';
import { uploadFile, downloadFile } from './storage.js';
import { takeBuffer } from './scanCache.js';
import { pointsObject, meshObject, exportGLB, renderThumbnail, loadGLB } from './three/build.js';

export const STAGES = [
  { key: 'download', label: 'Load raw scan' },
  { key: 'parse', label: 'Parse PLY' },
  { key: 'clean', label: 'Clean and normalise' },
  { key: 'downsample', label: 'Downsample' },
  { key: 'outliers', label: 'Remove outliers' },
  { key: 'stats', label: 'Compute statistics' },
  { key: 'segment', label: 'Semantic segmentation' },
  { key: 'detect', label: '3D object detection' },
  { key: 'suggest', label: 'Dimension suggestions' },
  { key: 'export', label: 'Build GLB model' },
  { key: 'upload', label: 'Save results' },
  { key: 'thumbnail', label: 'Thumbnail' },
];
const WEIGHTS = { download: 8, parse: 10, clean: 5, downsample: 10, outliers: 5, stats: 2, segment: 20, detect: 4, suggest: 2, export: 10, upload: 18, thumbnail: 6 };
const TOTAL = Object.values(WEIGHTS).reduce((a, b) => a + b, 0);

export async function runProcessing({ scan, files, user, options = {}, onUpdate = () => {} }) {
  const stages = STAGES.map((s) => ({ ...s, status: 'pending', progress: 0, message: '' }));
  const byKey = Object.fromEntries(stages.map((s) => [s.key, s]));
  let current = null;
  let lastSent = 0;
  const { job } = await api(`/api/scans/${scan._id}/jobs`, { method: 'POST', body: { stages: STAGES, options } });

  const overall = () => Math.round(stages.reduce((sum, s) => sum + WEIGHTS[s.key] * (s.status === 'done' || s.status === 'skipped' ? 1 : s.progress), 0) / TOTAL * 100);
  const serialise = () => stages.map(({ key, label, status, startedAt, finishedAt, message }) => ({ key, label, status, startedAt, finishedAt, message }));
  const sync = (force, extra = {}) => {
    const now = Date.now();
    if (!force && now - lastSent < 1500) return;
    lastSent = now;
    api(`/api/jobs/${job._id}`, { method: 'PATCH', body: { stage: current, progress: overall(), stages: serialise(), ...extra } }).catch(() => {});
  };
  const set = (key, progress, message) => {
    const s = byKey[key];
    if (!s) return;
    if (current && current !== key && byKey[current].status === 'running') {
      byKey[current].status = 'done'; byKey[current].progress = 1; byKey[current].finishedAt = new Date().toISOString();
    }
    if (s.status === 'pending') { s.status = 'running'; s.startedAt = new Date().toISOString(); }
    current = key;
    s.progress = Math.max(s.progress, Math.min(1, progress));
    if (message) s.message = message;
    onUpdate({ stages: [...stages], progress: overall(), jobId: job._id });
    sync(false);
  };
  const finish = (key, message, status = 'done') => {
    const s = byKey[key];
    s.status = status; s.progress = 1; s.finishedAt = new Date().toISOString();
    if (message) s.message = message;
    onUpdate({ stages: [...stages], progress: overall(), jobId: job._id });
    sync(true);
  };

  try {
    // 1. Raw file
    set('download', 0, 'Fetching raw PLY');
    let buffer = takeBuffer(scan._id);
    const raw = files.find((f) => f.kind === 'raw');
    if (!buffer) {
      if (!raw) throw new Error('This scan has no raw file.');
      buffer = await downloadFile(raw.url, (p) => set('download', p));
    }
    finish('download', `${(buffer.byteLength / 1048576).toFixed(2)} MB`);

    // 2–8. Worker pipeline
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('../workers/process.worker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'stage') {
          set(m.key, m.progress, m.message);
          if (m.progress >= 1) finish(m.key, m.message);
        } else if (m.type === 'result') { worker.terminate(); resolve(m); }
        else if (m.type === 'error') { worker.terminate(); reject(new Error(m.message)); }
      };
      worker.onerror = (e) => { worker.terminate(); reject(new Error(e.message || 'Processing worker crashed.')); };
      worker.postMessage({
        buffer, metadata: scan.metadata,
        options: { ...options, existingDetections: scan.ai?.detections || [] },
      }, [buffer]);
    });

    if (!result.positions || result.positions.length < 30) {
      throw new Error('Processing removed every point of this scan. Try again with outlier removal switched off, or capture the object again.');
    }

    // 9. Export GLB
    set('export', 0.1, 'Exporting point cloud');
    const pts = pointsObject(result.positions, result.colors);
    const glb = await exportGLB(pts);
    let meshGlb = null;
    const hasMeshFile = files.some((f) => f.kind === 'mesh');
    if (result.mesh && !hasMeshFile) {
      set('export', 0.6, 'Exporting mesh');
      meshGlb = await exportGLB(meshObject(result.mesh));
    }
    finish('export', `${(glb.byteLength / 1048576).toFixed(2)} MB GLB`);

    // 10. Upload results
    set('upload', 0.02, 'Uploading model');
    const up = await uploadFile(glb, { name: 'processed.glb', userId: user._id, contentType: 'model/gltf-binary', onProgress: (p) => set('upload', p / 100 * 0.6) });
    await api(`/api/scans/${scan._id}/files`, { method: 'POST', body: { ...up, kind: 'processed' } });
    let labelsUrl = null;
    if (result.labels) {
      set('upload', 0.65, 'Uploading labels');
      const lu = await uploadFile(result.labels, { name: 'labels.bin', userId: user._id, contentType: 'application/octet-stream' });
      await api(`/api/scans/${scan._id}/files`, { method: 'POST', body: { ...lu, kind: 'labels' } });
      labelsUrl = lu.url;
    }
    if (meshGlb) {
      set('upload', 0.8, 'Uploading mesh');
      const mu = await uploadFile(meshGlb, { name: 'mesh.glb', userId: user._id, contentType: 'model/gltf-binary' });
      await api(`/api/scans/${scan._id}/files`, { method: 'POST', body: { ...mu, kind: 'mesh' } });
    }
    const ai = {
      ...(scan.ai || {}),
      segmentation: result.segmentation ? { ...result.segmentation, labelsUrl } : null,
      detections: result.detections,
      suggestions: result.suggestions,
      ranAt: new Date().toISOString(),
    };
    await api(`/api/scans/${scan._id}`, { method: 'PATCH', body: { stats: result.stats, ai } });
    finish('upload', 'Model, labels and results saved');

    // 11. Thumbnail
    set('thumbnail', 0.2, 'Rendering');
    let thumbnailUrl = '';
    try {
      // A surface mesh (360° captures, meshed PLY files) makes a far clearer thumbnail than points.
      const meshFile = files.find((f) => f.kind === 'mesh');
      let subject = null;
      if (meshFile) subject = await loadGLB(meshFile.url).catch(() => null);
      else if (meshGlb) subject = meshObject(result.mesh);
      const blob = await renderThumbnail(subject || pointsObject(result.positions, result.colors));
      const tu = await uploadFile(blob, { name: 'thumb.jpg', userId: user._id, contentType: 'image/jpeg' });
      await api(`/api/scans/${scan._id}/files`, { method: 'POST', body: { ...tu, kind: 'thumbnail' } });
      thumbnailUrl = tu.url;
      finish('thumbnail', 'Saved');
    } catch (e) {
      finish('thumbnail', 'Skipped: ' + e.message, 'skipped');
    }

    const { scan: updated } = await api(`/api/scans/${scan._id}`, { method: 'PATCH', body: { status: 'ready', thumbnailUrl } });
    sync(true, { status: 'completed', progress: 100, log: `Completed in ${Math.round(result.stats.processingMs / 100) / 10}s of compute` });
    return { scan: updated, result };
  } catch (err) {
    if (current) finish(current, err.message, 'failed');
    await api(`/api/jobs/${job._id}`, { method: 'PATCH', body: { status: 'failed', error: err.message, stages: serialise() } }).catch(() => {});
    throw err;
  }
}
