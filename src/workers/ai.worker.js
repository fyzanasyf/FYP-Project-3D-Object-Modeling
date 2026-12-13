// Camera capture AI pipeline (runs in a Web Worker with transformers.js / ONNX Runtime Web):
//   1. Monocular depth estimation  – Depth Anything V2 Small   (camera substitute for LiDAR depth)
//   2. Semantic segmentation       – SegFormer-B0 trained on ADE20K (150 indoor/outdoor classes)  → M11
//   3. Object detection            – DETR ResNet-50 trained on COCO (80 classes)                   → M12
// The 2D results are lifted to 3D with the depth map (see lib/ai/lift.js).
import { RawImage } from '@huggingface/transformers';
import { loadModel } from '../lib/ai/models.js';
import { buildDepthCloud, masksToLabelMap, liftDetections } from '../lib/ai/lift.js';
import { cleanMask, morph } from '../lib/orbit/geometry.js';

const post = (msg, transfer) => self.postMessage(msg, transfer || []);
const load = (kind, device) => loadModel(kind, device, post);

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

    // Object mode: AI background removal keeps only the object's pixels, so nothing behind it is modelled
    let keepMask = null;
    if (options.cutout) {
      post({ type: 'stage', key: 'build', status: 'running', message: 'Cutting out the object' });
      const matte = await load('matteFast', device);
      models.matte = matte.model;
      const mask = cleanMask(await matte.run(rgb), image.width, image.height);
      keepMask = morph(mask, image.width, image.height, -1);
      let area = 0;
      for (let i = 0; i < keepMask.length; i++) area += keepMask[i];
      if (area < keepMask.length * 0.005) throw new Error('No clear object was found in the photo. Fill the frame with the object against a plain background.');
    }
    post({ type: 'stage', key: 'build', status: 'running', message: 'Building 3D points' });
    const cloud = buildDepthCloud({
      depth, width: image.width, height: image.height, rgba: image.data,
      fovDeg: options.fovDeg, subjectDistance: options.subjectDistance, depthRatio: options.depthRatio,
      maxGrid: options.maxGrid || 256, labelMap, keepMask,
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
