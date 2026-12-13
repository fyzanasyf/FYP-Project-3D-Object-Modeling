// Shared model loading for the AI workers (transformers.js / ONNX Runtime Web).
// Every kind lists fallbacks: the first model / device that loads is cached for the worker's lifetime,
// and the browser caches the downloaded weights, so later captures start immediately.
import { pipeline, AutoModel, Tensor, RawImage, env } from '@huggingface/transformers';

env.allowLocalModels = false; // never look for /models on our own server
env.useBrowserCache = true;

export const MODELS = {
  depth: ['onnx-community/depth-anything-v2-small', 'Xenova/depth-anything-small-hf'],
  segment: ['Xenova/segformer-b0-finetuned-ade-512-512'],
  detect: ['Xenova/detr-resnet-50', 'Xenova/yolos-tiny'],
  // Salient-object background removal for 360° captures:
  //   ISNet (DIS, 1024 px, ~42 MB q8 / 84 MB fp16): best edges, fast on WebGPU, slow on WebAssembly.
  //   U²-Net-p (320 px, 4.4 MB): about 10× faster, used when speed matters.
  matte: ['onnx-community/ISNet-ONNX'],
  matteFast: ['BritishWerewolf/U-2-Netp'],
};
const TASKS = { depth: 'depth-estimation', segment: 'image-segmentation', detect: 'object-detection', matte: 'background-removal' };
const DTYPES = {
  matte: { webgpu: 'fp16', wasm: 'q8' },
  matteFast: { webgpu: 'fp32', wasm: 'fp32' },
};
const cache = {};

function progressReporter(kind, model, post) {
  const files = {};
  return (ev) => {
    if (ev.status === 'progress' && ev.total) {
      files[ev.file] = { loaded: ev.loaded, total: ev.total };
      const all = Object.values(files);
      const loaded = all.reduce((s, f) => s + f.loaded, 0), total = all.reduce((s, f) => s + f.total, 0);
      post({ type: 'download', kind, model, loaded, total });
    }
  };
}

/**
 * Loads a model of the given kind, trying each model and device in order.
 * Returns { pipe, model, device } for pipeline kinds, or { run, model, device } for custom ones.
 */
export async function loadModel(kind, device, post = () => {}) {
  if (cache[kind]) return cache[kind];
  let lastErr;
  for (const model of MODELS[kind]) {
    for (const dev of device === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm']) {
      try {
        const dtype = DTYPES[kind]?.[dev] || (dev === 'webgpu' ? 'fp32' : 'q8');
        const progress_callback = progressReporter(kind, model, post);
        if (kind === 'matteFast') {
          const m = await AutoModel.from_pretrained(model, { device: dev, dtype, progress_callback });
          cache[kind] = { run: (img) => runU2Net(m, img), model, device: dev };
        } else {
          const p = await pipeline(TASKS[kind], model, { device: dev, dtype, progress_callback });
          cache[kind] = kind === 'matte'
            ? { run: async (img) => alphaOf(await p(img), img.width, img.height), model, device: dev }
            : { pipe: p, model, device: dev };
        }
        return cache[kind];
      } catch (e) {
        lastErr = e;
        console.warn(`[ai] ${model} on ${dev} failed:`, e);
      }
    }
  }
  throw new Error(`Could not load the ${kind} model: ${lastErr?.message || lastErr}`);
}

/** Alpha channel (0–255) of a background-removal result, at the input size. */
function alphaOf(out, W, H) {
  const img = Array.isArray(out) ? out[0] : out;
  const ch = img.channels;
  const a = new Uint8Array(W * H);
  if (img.width === W && img.height === H) {
    for (let i = 0; i < W * H; i++) a[i] = img.data[i * ch + ch - 1];
  } else {
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x * img.width) / W)), sy = Math.min(img.height - 1, Math.floor((y * img.height) / H));
      a[y * W + x] = img.data[(sy * img.width + sx) * ch + ch - 1];
    }
  }
  return a;
}

/**
 * U²-Net-p salient object detection (the model behind rembg's fast mode). Its processor is not part of
 * transformers.js, so pre/post-processing is done here: resize to 320×320, ImageNet normalisation,
 * min–max normalise the first (fused) output and resize it back bilinearly.
 */
async function runU2Net(model, img) {
  const S = 320, mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  const { width: W, height: H, data, channels: ch } = img;
  const input = new Float32Array(3 * S * S);
  for (let y = 0; y < S; y++) {
    const sy = Math.min(H - 1, Math.floor(((y + 0.5) * H) / S));
    for (let x = 0; x < S; x++) {
      const sx = Math.min(W - 1, Math.floor(((x + 0.5) * W) / S));
      const i = (sy * W + sx) * ch;
      for (let c = 0; c < 3; c++) input[c * S * S + y * S + x] = (data[i + c] / 255 - mean[c]) / std[c];
    }
  }
  const session = model.sessions.model;
  const out = await model({ [session.inputNames[0]]: new Tensor('float32', input, [1, 3, S, S]) });
  const d = out[session.outputNames[0]].data;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < d.length; i++) { if (d[i] < mn) mn = d[i]; if (d[i] > mx) mx = d[i]; }
  const span = mx - mn || 1;
  const a = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const fy = Math.min(S - 1.001, Math.max(0, ((y + 0.5) * S) / H - 0.5));
    const y0 = Math.floor(fy), ty = fy - y0;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(S - 1.001, Math.max(0, ((x + 0.5) * S) / W - 0.5));
      const x0 = Math.floor(fx), tx = fx - x0;
      const v = (d[y0 * S + x0] * (1 - tx) + d[y0 * S + x0 + 1] * tx) * (1 - ty) + (d[(y0 + 1) * S + x0] * (1 - tx) + d[(y0 + 1) * S + x0 + 1] * tx) * ty;
      a[y * W + x] = Math.round(((v - mn) / span) * 255);
    }
  }
  return a;
}

export { RawImage };
