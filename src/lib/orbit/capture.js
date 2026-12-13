// Browser-side helpers for 360° capture: motion sensors, frame grabbing and video import.
import { axesFromDeviceOrientation, anglesFromAxes } from './geometry.js';

export const FRAME_SIDE = 512; // long side of every view fed to the AI and the reconstruction
export const RING_SEGMENTS = 24; // one view every 15°
export const MIN_VIEWS = 8;

/**
 * Asks for motion-sensor access. iOS Safari requires this to be called from a tap, before any await.
 * Resolves to true when orientation events may be delivered.
 */
export function requestMotionPermission() {
  const D = typeof window !== 'undefined' ? window.DeviceOrientationEvent : undefined;
  if (!D) return Promise.resolve(false);
  if (typeof D.requestPermission === 'function') {
    return D.requestPermission().then((r) => r === 'granted').catch(() => false);
  }
  return Promise.resolve(true);
}

const screenAngle = () => (screen.orientation && typeof screen.orientation.angle === 'number' ? screen.orientation.angle : Number(window.orientation) || 0);

/**
 * Listens to device orientation and reports the rear camera's yaw / pitch / roll (degrees) in the
 * reconstruction frame, plus its angular speed. Returns a stop function.
 */
export function watchCameraPose(onPose) {
  let last = null;
  const handler = (e) => {
    if (e.alpha == null || e.beta == null || e.gamma == null) return;
    const [right, , forward] = axesFromDeviceOrientation(e.alpha, e.beta, e.gamma, screenAngle());
    const pose = anglesFromAxes(right, forward);
    const t = performance.now();
    let speed = 0;
    if (last) {
      const dt = Math.max(1, t - last.t) / 1000;
      const dot = Math.max(-1, Math.min(1, forward[0] * last.f[0] + forward[1] * last.f[1] + forward[2] * last.f[2]));
      speed = (Math.acos(dot) * 180) / Math.PI / dt;
      speed = last.speed * 0.6 + speed * 0.4; // smooth
    }
    last = { t, f: forward, speed };
    onPose({ ...pose, speed, t });
  };
  window.addEventListener('deviceorientation', handler);
  return () => window.removeEventListener('deviceorientation', handler);
}

/** Draws a source (video, image) into a canvas whose long side is at most maxSide. */
export function grabFrame(source, w, h, maxSide = FRAME_SIDE) {
  const s = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}

export const AI_SIDE = 1280; // long side of the photos sent to the AI image-to-3D service

/** A JPEG of the source at most `side` pixels on the long side (kept for the AI, which wants detail). */
export function jpegOf(source, w, h, side = AI_SIDE) {
  const c = grabFrame(source, w, h, side);
  return new Promise((res) => c.toBlob(res, 'image/jpeg', 0.9));
}

/** Scales a canvas so every view has the same size as the first one (needed by the reconstruction). */
export function conformFrame(canvas, width, height) {
  if (canvas.width === width && canvas.height === height) return canvas;
  const c = document.createElement('canvas');
  c.width = width; c.height = height;
  const ctx = c.getContext('2d');
  // centre-crop to the target aspect ratio, then scale
  const sa = canvas.width / canvas.height, ta = width / height;
  let sw = canvas.width, sh = canvas.height, sx = 0, sy = 0;
  if (sa > ta) { sw = canvas.height * ta; sx = (canvas.width - sw) / 2; } else { sh = canvas.width / ta; sy = (canvas.height - sh) / 2; }
  ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, width, height);
  return c;
}

/** Loads image files as frames ({ canvas, hi }), in file-name order (phones name photos in shooting order). */
export async function framesFromImages(files) {
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const out = [];
  for (const f of sorted) {
    const url = URL.createObjectURL(f);
    try {
      const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error(`${f.name} could not be opened.`)); i.src = url; });
      out.push({ canvas: grabFrame(img, img.naturalWidth, img.naturalHeight), hi: await jpegOf(img, img.naturalWidth, img.naturalHeight) });
    } finally { URL.revokeObjectURL(url); }
  }
  return out;
}

/** Extracts `count` evenly spaced frames ({ canvas, hi }) from a video of one slow circle around the object. */
export async function framesFromVideo(file, count, onProgress = () => {}) {
  const url = URL.createObjectURL(file);
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.setAttribute('playsinline', ''); v.setAttribute('muted', '');
  v.src = url;
  try {
    await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('This video could not be opened. Try an MP4 or MOV file.')); });
    if (!Number.isFinite(v.duration) || v.duration < 2) throw new Error('The video is too short. Record one slow circle of at least 10 seconds.');
    // iOS only decodes frames after playback has started once
    try { await v.play(); v.pause(); } catch { /* not needed on most browsers */ }
    const frames = [];
    const span = v.duration - 0.2;
    for (let i = 0; i < count; i++) {
      const t = 0.05 + (span * i) / count;
      await new Promise((res, rej) => {
        const done = () => { v.removeEventListener('seeked', done); res(); };
        v.addEventListener('seeked', done);
        v.onerror = () => rej(new Error('Could not read a frame from the video.'));
        v.currentTime = t;
      });
      frames.push({ canvas: grabFrame(v, v.videoWidth, v.videoHeight), hi: await jpegOf(v, v.videoWidth, v.videoHeight) });
      onProgress((i + 1) / count);
    }
    return frames;
  } finally {
    v.removeAttribute('src'); v.load();
    URL.revokeObjectURL(url);
  }
}

/** Ring segment (0..segments-1) for a yaw relative to the first view. */
export function segmentOf(relYaw, segments = RING_SEGMENTS) {
  const step = 360 / segments;
  return Math.floor((((relYaw % 360) + 360 + step / 2) % 360) / step) % segments;
}

/** Signed angular difference a − b in degrees, in (−180, 180]. */
export const angleDiff = (a, b) => { let d = (a - b) % 360; if (d > 180) d -= 360; if (d <= -180) d += 360; return d; };
