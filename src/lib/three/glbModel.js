// Turns a textured GLB (from the AI image-to-3D service or a demo scan) into what a Voxa scan needs:
// the textured mesh, normalised to stand on the ground at the origin, and a coloured point cloud
// sampled from its surface (for the PLY raw file, the points view, measurement and processing).
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * @param {ArrayBuffer} buffer  GLB bytes
 * @param {{ unitHeight?: boolean, points?: number }} [o]
 *   unitHeight: scale the model to a height of 1 (AI output has no real size; the user enters it)
 * @returns {Promise<{ object: THREE.Group, size: {x,y,z}, positions: Float32Array, colors: Uint8Array }>}
 */
export async function loadGlbModel(buffer, { unitHeight = false, points = 60000 } = {}) {
  const gltf = await new GLTFLoader().parseAsync(buffer, '');
  const content = gltf.scene;
  const inner = new THREE.Group();
  inner.add(content);
  const object = new THREE.Group();
  object.name = 'voxa-mesh';
  object.add(inner);
  object.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(content);
  const size = box.getSize(new THREE.Vector3());
  const s = unitHeight ? 1 / (size.y || 1) : 1;
  // stand on y = 0, centred on x / z
  inner.position.set(-(box.min.x + box.max.x) / 2, -box.min.y, -(box.min.z + box.max.z) / 2);
  inner.scale.setScalar(1);
  object.scale.setScalar(s);
  object.updateMatrixWorld(true);
  content.traverse((o) => { if (o.isMesh) { o.material.side = THREE.DoubleSide; o.castShadow = false; } });
  const { positions, colors } = sampleSurface(object, points);
  return { object, size: { x: size.x * s, y: size.y * s, z: size.z * s }, positions, colors };
}

/** Area-weighted random points on every mesh, coloured from the base-colour texture (sRGB bytes). */
export function sampleSurface(root, count) {
  root.updateMatrixWorld(true);
  const tris = [];
  let total = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  root.traverse((o) => {
    if (!o.isMesh) return;
    const g = o.geometry, pos = g.getAttribute('position');
    if (!pos) return;
    const idx = g.index ? g.index.array : null;
    const n = idx ? idx.length / 3 : pos.count / 3;
    const tex = textureSampler(o.material);
    for (let t = 0; t < n; t++) {
      const i0 = idx ? idx[t * 3] : t * 3, i1 = idx ? idx[t * 3 + 1] : t * 3 + 1, i2 = idx ? idx[t * 3 + 2] : t * 3 + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(o.matrixWorld);
      b.fromBufferAttribute(pos, i1).applyMatrix4(o.matrixWorld);
      c.fromBufferAttribute(pos, i2).applyMatrix4(o.matrixWorld);
      const area = b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
      if (!(area > 0)) continue;
      total += area;
      tris.push({ mesh: o, i: [i0, i1, i2], p: [a.clone(), b.clone(), c.clone()], cum: total, tex });
    }
  });
  const positions = new Float32Array(count * 3), colors = new Uint8Array(count * 3);
  if (!tris.length) return { positions: new Float32Array(0), colors: new Uint8Array(0) };
  let seed = 9;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  for (let k = 0; k < count; k++) {
    // binary search the cumulative area
    const r = rnd() * total;
    let lo = 0, hi = tris.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tris[mid].cum < r) lo = mid + 1; else hi = mid; }
    const tri = tris[lo];
    let u = rnd(), v = rnd();
    if (u + v > 1) { u = 1 - u; v = 1 - v; }
    const w = 1 - u - v;
    const [p0, p1, p2] = tri.p;
    positions[k * 3] = p0.x * w + p1.x * u + p2.x * v;
    positions[k * 3 + 1] = p0.y * w + p1.y * u + p2.y * v;
    positions[k * 3 + 2] = p0.z * w + p1.z * u + p2.z * v;
    const col = tri.tex(tri.mesh.geometry, tri.i, w, u, v);
    colors[k * 3] = col[0]; colors[k * 3 + 1] = col[1]; colors[k * 3 + 2] = col[2];
  }
  return { positions, colors };
}

/** Returns (geometry, [i0,i1,i2], w0, w1, w2) → sRGB colour for a material. */
function textureSampler(material) {
  const m = Array.isArray(material) ? material[0] : material;
  const base = m?.color ? m.color.clone().convertLinearToSRGB() : new THREE.Color(0.8, 0.8, 0.8);
  const tint = [base.r, base.g, base.b];
  const img = m?.map?.image;
  let data = null, W = 0, H = 0;
  if (img && (img.width || img.videoWidth)) {
    try {
      W = img.width; H = img.height;
      const s = Math.min(1, 1024 / Math.max(W, H));
      const cw = Math.max(1, Math.round(W * s)), ch = Math.max(1, Math.round(H * s));
      const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(cw, ch) : Object.assign(document.createElement('canvas'), { width: cw, height: ch });
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, cw, ch);
      data = ctx.getImageData(0, 0, cw, ch).data;
      W = cw; H = ch;
    } catch { data = null; }
  }
  const flipY = m?.map ? m.map.flipY : false;
  return (g, [i0, i1, i2], w0, w1, w2) => {
    const uv = g.getAttribute('uv');
    if (data && uv) {
      let u = uv.getX(i0) * w0 + uv.getX(i1) * w1 + uv.getX(i2) * w2;
      let v = uv.getY(i0) * w0 + uv.getY(i1) * w1 + uv.getY(i2) * w2;
      u -= Math.floor(u); v -= Math.floor(v);
      if (flipY) v = 1 - v;
      const x = Math.min(W - 1, Math.floor(u * W)), y = Math.min(H - 1, Math.floor(v * H));
      const p = (y * W + x) * 4;
      return [data[p] * tint[0], data[p + 1] * tint[1], data[p + 2] * tint[2]];
    }
    const col = g.getAttribute('color');
    if (col) { // getX/Y/Z return 0–1 for normalised and float colours alike
      const mix = (f) => (f.call(col, i0) * w0 + f.call(col, i1) * w1 + f.call(col, i2) * w2) * 255;
      return [mix(col.getX), mix(col.getY), mix(col.getZ)];
    }
    return [tint[0] * 255, tint[1] * 255, tint[2] * 255];
  };
}
