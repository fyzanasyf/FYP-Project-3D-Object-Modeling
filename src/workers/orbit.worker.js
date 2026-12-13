// 360° object capture pipeline (Web Worker):
//   1. Background removal    – ISNet or U²-Net-p cut the object out of every view (silhouettes)
//   2. Reconstruction        – pose solve/refinement, visual hull, then (only if that worked) monocular
//                              depth (Depth Anything V2 Small) on every view for depth carving, surface, colour
//   3. Object recognition    – DETR (COCO) on three views names the object
//                              (pure JS in lib/orbit/geometry.js, unit-tested in scripts/test-orbit.mjs)
import { RawImage } from '@huggingface/transformers';
import { loadModel } from '../lib/ai/models.js';
import { reconstructObject, cleanMask, downsampleMask, orientedBox } from '../lib/orbit/geometry.js';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);
const stage = (key, progress, message, status) => post({ type: 'stage', key, progress, message, status: status || (progress >= 1 ? 'done' : 'running') });

self.onmessage = async (e) => {
  const { type, frames, options = {} } = e.data;
  if (type === 'recognise') { recogniseOnly(frames, options); return; }
  if (type !== 'run') return;
  const t0 = performance.now();
  try {
    const device = options.device === 'webgpu' && self.navigator?.gpu ? 'webgpu' : 'wasm';
    const models = {};
    const views = frames.map((f) => ({
      width: f.width, height: f.height, rgba: new Uint8ClampedArray(f.data.buffer || f.data), pose: f.pose || null,
    }));
    const W = views[0].width, H = views[0].height;
    const images = views.map((v) => new RawImage(v.rgba, W, H, 4).rgb());

    // 1. Silhouettes
    const matteKind = options.matte === 'isnet' || (options.matte !== 'fast' && device === 'webgpu') ? 'matte' : 'matteFast';
    stage('matte', 0, 'Loading background removal model');
    let matte;
    try { matte = await loadModel(matteKind, device, post); }
    catch (err) { matte = await loadModel(matteKind === 'matte' ? 'matteFast' : 'matte', device, post); }
    models.matte = matte.model;
    const thumbs = [];
    let empty = 0;
    for (let i = 0; i < views.length; i++) {
      stage('matte', i / views.length, `Cutting out view ${i + 1} of ${views.length}`);
      const alpha = await matte.run(images[i]);
      views[i].mask = cleanMask(alpha, W, H);
      let area = 0;
      for (let p = 0; p < W * H; p++) area += views[i].mask[p];
      if (area < W * H * 0.002) empty++;
      thumbs.push(downsampleMask(views[i].mask, W, H, 96 / Math.max(W, H)));
    }
    if (empty > views.length / 3) throw new Error(`No clear object was found in ${empty} of ${views.length} views. Use a plain background, good light, and keep the object in the centre.`);
    stage('matte', 1, `${matte.model.split('/')[1]} on ${matte.device}`);

    // 2. Reconstruction. Depth maps are loaded lazily, only once the outlines have produced a shape, so a
    //    capture whose views do not agree fails in seconds instead of after the slow depth step.
    const loadDepth = async (vs) => {
      stage('depth', 0, 'Loading depth model');
      const depthM = await loadModel('depth', device, post);
      models.depth = depthM.model;
      // Depth carving only needs coarse depth: a smaller network input (multiple of the 14 px ViT patch)
      // is about 3× faster than the default 518 px. Falls back to the default size if the model refuses it.
      const proc = depthM.pipe.processor?.image_processor;
      const defaultSize = proc?.size;
      if (proc && options.depthSize) proc.size = { width: options.depthSize, height: options.depthSize };
      const estimate = async (img) => {
        try { return await depthM.pipe(img); } catch (err) {
          if (!proc || proc.size === defaultSize) throw err;
          proc.size = defaultSize;
          return depthM.pipe(img);
        }
      };
      for (let i = 0; i < vs.length; i++) {
        stage('depth', i / vs.length, `Depth for view ${i + 1} of ${vs.length}`);
        const out = await estimate(images[i]);
        const pd = out.predicted_depth;
        const [dh, dw] = pd.dims.slice(-2);
        const src = pd.data instanceof Float32Array ? pd.data : Float32Array.from(pd.data);
        if (dw === W && dh === H) vs[i].depth = src;
        else {
          const d = new Float32Array(W * H);
          for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) d[y * W + x] = src[Math.floor((y * dh) / H) * dw + Math.floor((x * dw) / W)];
          vs[i].depth = d;
        }
      }
      if (proc) proc.size = defaultSize;
      stage('depth', 1, `${depthM.model.split('/')[1]} on ${depthM.device}`);
    };
    if (!options.depthCarve) stage('depth', 1, 'Off', 'skipped');
    const result = await reconstructObject({ views }, {
      fovDeg: options.fovDeg, distance: options.distance, poseSource: options.poseSource,
      arcs: options.arcs, resolution: options.resolution, depthCarve: !!options.depthCarve,
      flatBase: options.flatBase !== false, loadDepth: options.depthCarve ? loadDepth : null,
    }, (key, progress, message) => stage(key, progress, message));

    // 3. Recognition: DETR boxes that overlap the silhouette vote for a label
    let detection = null;
    if (options.recognise) {
      stage('recognise', 0, 'Loading detection model');
      const detM = await loadModel('detect', device, post);
      models.detect = detM.model;
      const votes = new Map();
      const picks = [0, Math.floor(views.length / 3), Math.floor((2 * views.length) / 3)];
      for (let n = 0; n < picks.length; n++) {
        const i = picks[n];
        stage('recognise', n / picks.length, `Looking at view ${i + 1}`);
        const dets = await detM.pipe(images[i], { threshold: 0.5, percentage: false });
        const mb = maskBox(views[i].mask, W, H);
        for (const d of dets) {
          const iou = boxIoU(mb, d.box);
          if (iou < 0.3) continue;
          votes.set(d.label, (votes.get(d.label) || 0) + d.score * iou);
        }
      }
      const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
      if (top) detection = { label: top[0], score: Math.min(0.999, top[1] / picks.length) };
      stage('recognise', 1, detection ? `Looks like a ${detection.label}` : 'Not a COCO object; labelled “object”');
    } else stage('recognise', 1, 'Off', 'skipped');

    const label = detection?.label || 'object';
    const detections = [orientedBox(result.positions, label, detection?.score ?? 1)];
    const n = result.positions.length / 3;
    const labels = new Uint8Array(n).fill(1);
    const transfer = [result.positions.buffer, result.colors.buffer, result.indices.buffer, labels.buffer, ...thumbs.map((t) => t.mask.buffer)];
    post({
      type: 'result',
      positions: result.positions, colors: result.colors, indices: result.indices,
      labels, classes: ['unlabelled', label], detections,
      cameras: result.cameras, info: result.info, models,
      thumbs: thumbs.map((t) => ({ mask: t.mask, w: t.w, h: t.h })),
      ms: Math.round(performance.now() - t0),
    }, transfer);
  } catch (err) {
    post({ type: 'error', message: err.message || String(err) });
  }
};

function maskBox(m, W, H) {
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (m[y * W + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { xmin: x0, ymin: y0, xmax: x1, ymax: y1 };
}

function boxIoU(a, b) {
  const ix = Math.max(0, Math.min(a.xmax, b.xmax) - Math.max(a.xmin, b.xmin));
  const iy = Math.max(0, Math.min(a.ymax, b.ymax) - Math.max(a.ymin, b.ymin));
  const inter = ix * iy;
  const ua = (a.xmax - a.xmin) * (a.ymax - a.ymin) + (b.xmax - b.xmin) * (b.ymax - b.ymin) - inter;
  return ua > 0 ? inter / ua : 0;
}

/**
 * Names the object in a few photos without reconstructing it (used for AI-cloud models): the biggest
 * confident DETR box near the middle of each photo votes for its label.
 */
async function recogniseOnly(frames, options) {
  try {
    const device = options.device === 'webgpu' && self.navigator?.gpu ? 'webgpu' : 'wasm';
    const detM = await loadModel('detect', device, post);
    const votes = new Map();
    for (const f of frames) {
      const img = new RawImage(new Uint8ClampedArray(f.data.buffer || f.data), f.width, f.height, 4).rgb();
      const dets = await detM.pipe(img, { threshold: 0.5, percentage: false });
      for (const d of dets) {
        const { xmin, ymin, xmax, ymax } = d.box;
        const area = ((xmax - xmin) * (ymax - ymin)) / (f.width * f.height);
        const cx = (xmin + xmax) / 2 / f.width - 0.5, cy = (ymin + ymax) / 2 / f.height - 0.5;
        const central = Math.max(0, 1 - Math.hypot(cx, cy) * 2);
        votes.set(d.label, (votes.get(d.label) || 0) + d.score * Math.sqrt(area) * central);
      }
    }
    const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
    post({ type: 'label', label: top ? top[0] : null, model: detM.model });
  } catch (err) {
    post({ type: 'label', label: null, error: err.message || String(err) });
  }
}
