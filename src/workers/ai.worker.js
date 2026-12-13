// Camera capture AI pipeline (runs in a Web Worker with transformers.js / ONNX Runtime Web):
//   1. Monocular depth estimation  – Depth Anything V2 Small   (camera substitute for LiDAR depth)
//   2. Semantic segmentation       – SegFormer-B0 trained on ADE20K (150 indoor/outdoor classes)  → M11
//   3. Object detection            – DETR ResNet-50 trained on COCO (80 classes)                   → M12
// The 2D results are lifted to 3D with the depth map (see lib/ai/lift.js).
import { pipeline, env, RawImage } from '@huggingface/transformers';
import { buildDepthCloud, masksToLabelMap, liftDetections } from '../lib/ai/lift.js';

env.allowLocalModels = false; // never look for /models on our own server
env.useBrowserCache = true; // models are cached after the first download

export const MODELS = {
  depth: ['onnx-community/depth-anything-v2-small', 'Xenova/depth-anything-small-hf'],
  segment: ['Xenova/segformer-b0-finetuned-ade-512-512'],
  detect: ['Xenova/detr-resnet-50', 'Xenova/yolos-tiny'],
};
const TASKS = { depth: 'depth-estimation', segment: 'image-segmentation', detect: 'object-detection' };
const cache = {};

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

async function load(kind, device) {
  if (cache[kind]) return cache[kind];
  let lastErr;
  for (const model of MODELS[kind]) {
    for (const dev of device === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm']) {
      try {
        const files = {};
        const p = await pipeline(TASKS[kind], model, {
          device: dev,
          dtype: dev === 'webgpu' ? 'fp32' : 'q8',
          progress_callback: (ev) => {
            if (ev.status === 'progress' && ev.total) {
              files[ev.file] = { loaded: ev.loaded, total: ev.total };
              const all = Object.values(files);
              const loaded = all.reduce((s, f) => s + f.loaded, 0), total = all.reduce((s, f) => s + f.total, 0);
              post({ type: 'download', kind, model, loaded, total });
            }
          },
        });
        cache[kind] = { pipe: p, model, device: dev };
        return cache[kind];
      } catch (e) {
        lastErr = e;
        console.warn(`[ai] ${model} on ${dev} failed:`, e);
      }
    }
  }
  throw new Error(`Could not load the ${kind} model: ${lastErr?.message || lastErr}`);
}

self.onmessage = async (e) => {
  const { type, image, options = {} } = e.data;
  if (type !== 'run') return;
  const t0 = performance.now();
  try {
    const device = options.device === 'webgpu' && self.navigator?.gpu ? 'webgpu' : 'wasm';
    const img = new RawImage(new Uint8ClampedArray(image.data), image.width, image.height, 4);
    const rgb = img.rgb();
    const models = {};

    post({ type: 'stage', key: 'depth', status: 'running', message: 'Loading depth model' });
    const depthM = await load('depth', device);
    models.depth = depthM.model;
    post({ type: 'stage', key: 'depth', status: 'running', message: 'Estimating depth' });
    const depthOut = await depthM.pipe(rgb);
    const pd = depthOut.predicted_depth;
    const [dh, dw] = pd.dims.slice(-2);
    let depth = pd.data instanceof Float32Array ? pd.data : Float32Array.from(pd.data);
    if (dw !== image.width || dh !== image.height) {
      // resample nearest to image size (pipeline normally returns the original size already)
      const out = new Float32Array(image.width * image.height);
      for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
        out[y * image.width + x] = depth[Math.floor((y * dh) / image.height) * dw + Math.floor((x * dw) / image.width)];
      }
      depth = out;
    }
    post({ type: 'stage', key: 'depth', status: 'done', message: `${depthM.model.split('/')[1]} on ${depthM.device}` });

    let labelMap = null, classes = null;
    if (options.segment) {
      post({ type: 'stage', key: 'segment', status: 'running', message: 'Loading segmentation model' });
      const segM = await load('segment', device);
      models.segment = segM.model;
      post({ type: 'stage', key: 'segment', status: 'running', message: 'Labelling pixels' });
      const segs = await segM.pipe(rgb);
      ({ labelMap, classes } = masksToLabelMap(segs, image.width, image.height));
      post({ type: 'stage', key: 'segment', status: 'done', message: `${classes.length - 1} classes found` });
    } else post({ type: 'stage', key: 'segment', status: 'skipped' });

    post({ type: 'stage', key: 'build', status: 'running', message: 'Building 3D points' });
    const cloud = buildDepthCloud({
      depth, width: image.width, height: image.height, rgba: image.data,
      fovDeg: options.fovDeg, subjectDistance: options.subjectDistance, depthRatio: options.depthRatio,
      maxGrid: options.maxGrid || 256, labelMap,
    });
    post({ type: 'stage', key: 'build', status: 'done', message: `${(cloud.positions.length / 3).toLocaleString()} points` });

    let detections = [];
    if (options.detect) {
      post({ type: 'stage', key: 'detect', status: 'running', message: 'Loading detection model' });
      const detM = await load('detect', device);
      models.detect = detM.model;
      post({ type: 'stage', key: 'detect', status: 'running', message: 'Detecting objects' });
      const dets = await detM.pipe(rgb, { threshold: options.detectThreshold ?? 0.8, percentage: false });
      detections = liftDetections(dets, cloud);
      post({ type: 'stage', key: 'detect', status: 'done', message: `${detections.length} object${detections.length === 1 ? '' : 's'}` });
    } else post({ type: 'stage', key: 'detect', status: 'skipped' });

    const transfer = [cloud.positions.buffer, cloud.colors.buffer, cloud.uvs.buffer, cloud.indices.buffer];
    if (cloud.labels) transfer.push(cloud.labels.buffer);
    post({
      type: 'result',
      positions: cloud.positions, colors: cloud.colors, uvs: cloud.uvs, indices: cloud.indices,
      labels: cloud.labels, classes, detections, camera: cloud.camera, models,
      ms: Math.round(performance.now() - t0),
    }, transfer);
  } catch (err) {
    post({ type: 'error', message: err.message || String(err) });
  }
};
