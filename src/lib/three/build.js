// Three.js helpers: building objects from processed data, GLB / USDZ export, AR proxy meshes
// and thumbnails (M4 output, M8, M9).
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { USDZExporter } from 'three/examples/jsm/exporters/USDZExporter.js';

// Scan colours are stored as sRGB bytes; three.js expects linear vertex colours.
export const SRGB_TO_LINEAR = new Float32Array(256).map((_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
});

/** Replaces a byte sRGB colour attribute with a float linear one (for correct display). */
export function linearizeColors(geo) {
  const c = geo.getAttribute('color');
  if (!c || !(c.array instanceof Uint8Array)) return;
  const out = new Float32Array(c.array.length);
  for (let i = 0; i < out.length; i++) out[i] = SRGB_TO_LINEAR[c.array[i]];
  geo.setAttribute('color', new THREE.BufferAttribute(out, 3));
}

export function pointsGeometry(positions, colors) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (colors) g.setAttribute('color', new THREE.BufferAttribute(colors, 3, true));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  return g;
}

export function pointsObject(positions, colors) {
  const g = pointsGeometry(positions, colors);
  const m = new THREE.PointsMaterial({ size: 0.012, vertexColors: !!colors, color: colors ? 0xffffff : 0x7394ac, sizeAttenuation: true });
  const p = new THREE.Points(g, m);
  p.name = 'voxa-points';
  return p;
}

/** Mesh from a PLY (positions + triangle indices + optional vertex colours). */
export function meshObject({ positions, faces, colors }) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (colors) g.setAttribute('color', new THREE.BufferAttribute(colors, 3, true));
  g.setIndex(new THREE.BufferAttribute(faces, 1));
  g.computeVertexNormals();
  const m = new THREE.MeshStandardMaterial({ vertexColors: !!colors, color: colors ? 0xffffff : 0xc9ccd3, roughness: 0.85, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(g, m);
  mesh.name = 'voxa-mesh';
  return mesh;
}

/** Textured relief mesh from a camera capture. */
export function texturedMeshObject({ positions, uvs, indices }, imageCanvas) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  g.setIndex(new THREE.BufferAttribute(indices, 1));
  g.computeVertexNormals();
  const tex = new THREE.CanvasTexture(imageCanvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.flipY = true;
  const m = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95, side: THREE.DoubleSide });
  const mesh = new THREE.Mesh(g, m);
  mesh.name = 'voxa-mesh';
  return mesh;
}

export async function exportGLB(object) {
  const exporter = new GLTFExporter();
  const result = await exporter.parseAsync(object, { binary: true, onlyVisible: true });
  return result; // ArrayBuffer
}

export async function loadGLB(url) {
  const loader = new GLTFLoader();
  const gltf = await loader.loadAsync(url);
  return gltf.scene;
}

export function findFirst(root, pred) {
  let found = null;
  root.traverse((o) => { if (!found && pred(o)) found = o; });
  return found;
}

// ---------- AR proxy (USDZ needs meshes with materials, not points or vertex colours) ----------

/**
 * Splits a coloured triangle soup into sub-meshes by quantised colour so that AR Quick Look
 * (which ignores vertex colours) still shows the scan's colours.
 */
export function colorGroupedMesh(positions, indices, colors, levels = 4) {
  const group = new THREE.Group();
  const buckets = new Map();
  const q = (v) => Math.min(levels - 1, Math.floor((v / 256) * levels));
  for (let f = 0; f < indices.length; f += 3) {
    const a = indices[f], b = indices[f + 1], c = indices[f + 2];
    let key = 'none';
    if (colors) {
      const r = (colors[a * 3] + colors[b * 3] + colors[c * 3]) / 3;
      const g = (colors[a * 3 + 1] + colors[b * 3 + 1] + colors[c * 3 + 1]) / 3;
      const bl = (colors[a * 3 + 2] + colors[b * 3 + 2] + colors[c * 3 + 2]) / 3;
      key = `${q(r)},${q(g)},${q(bl)}`;
    }
    let arr = buckets.get(key);
    if (!arr) { arr = []; buckets.set(key, arr); }
    arr.push(a, b, c);
  }
  for (const [key, tri] of buckets) {
    const pos = new Float32Array(tri.length * 3);
    for (let i = 0; i < tri.length; i++) {
      pos[i * 3] = positions[tri[i] * 3]; pos[i * 3 + 1] = positions[tri[i] * 3 + 1]; pos[i * 3 + 2] = positions[tri[i] * 3 + 2];
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.computeVertexNormals();
    let color = new THREE.Color(0xc9ccd3);
    if (key !== 'none') {
      const [r, gg, b] = key.split(',').map((v) => (Number(v) + 0.5) / levels);
      color = new THREE.Color().setRGB(r, gg, b, THREE.SRGBColorSpace);
    }
    group.add(new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color, roughness: 0.9, side: THREE.DoubleSide })));
  }
  return group;
}

/** Builds a voxel (cube) mesh from a point cloud for AR. */
export function voxelProxy(positions, colors, maxVoxels = 7000) {
  const n = positions.length / 3;
  const box = new THREE.Box3().setFromBufferAttribute(new THREE.BufferAttribute(positions, 3));
  const size = box.getSize(new THREE.Vector3());
  // choose a voxel so that occupied cells ≈ maxVoxels (surfaces scale with 1/v²)
  let v = Math.max(size.x, size.y, size.z) / 60;
  let cells;
  for (let it = 0; it < 8; it++) {
    cells = new Map();
    for (let i = 0; i < n; i++) {
      const k = Math.floor((positions[i * 3] - box.min.x) / v) + ',' + Math.floor((positions[i * 3 + 1] - box.min.y) / v) + ',' + Math.floor((positions[i * 3 + 2] - box.min.z) / v);
      let c = cells.get(k);
      if (!c) { c = [0, 0, 0, 0]; cells.set(k, c); }
      if (colors) { c[0] += colors[i * 3]; c[1] += colors[i * 3 + 1]; c[2] += colors[i * 3 + 2]; }
      c[3]++;
    }
    if (cells.size <= maxVoxels) break;
    v *= Math.sqrt(cells.size / maxVoxels) * 1.05;
  }
  const pos = [], col = [], idx = [];
  const corners = [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]];
  const quads = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  for (const [k, c] of cells) {
    const [ix, iy, iz] = k.split(',').map(Number);
    const base = pos.length / 3;
    for (const cn of corners) pos.push(box.min.x + (ix + cn[0]) * v, box.min.y + (iy + cn[1]) * v, box.min.z + (iz + cn[2]) * v);
    const rgb = colors ? [c[0] / c[3], c[1] / c[3], c[2] / c[3]] : [200, 200, 205];
    for (let i = 0; i < 8; i++) col.push(...rgb);
    for (const qd of quads) idx.push(base + qd[0], base + qd[1], base + qd[2], base + qd[0], base + qd[2], base + qd[3]);
  }
  return { group: colorGroupedMesh(Float32Array.from(pos), Uint32Array.from(idx), Uint8Array.from(col.map(Math.round)), 5), voxel: v, count: cells.size };
}

/** Converts any object to a Quick-Look-friendly USDZ. Vertex colours are removed (unsupported). */
export async function exportUSDZ(object) {
  const clone = object.clone(true);
  clone.traverse((o) => {
    if (o.isMesh) {
      o.geometry = o.geometry.clone();
      o.geometry.deleteAttribute('color');
      if (!o.material.isMeshStandardMaterial) o.material = new THREE.MeshStandardMaterial({ color: 0xc9ccd3 });
    }
  });
  const exporter = new USDZExporter();
  return exporter.parseAsync(clone, { quickLookCompatible: true });
}

/** Renders a square JPEG thumbnail of an object. */
export async function renderThumbnail(object, { size = 480, background = '#16212c' } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true, alpha: false });
  renderer.setSize(size, size, false);
  renderer.setPixelRatio(1);
  renderer.setClearColor(background);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2.2));
  scene.add(object);
  const box = new THREE.Box3().setFromObject(object);
  const c = box.getCenter(new THREE.Vector3());
  const r = box.getSize(new THREE.Vector3()).length() / 2 || 1;
  const cam = new THREE.PerspectiveCamera(40, 1, r / 100, r * 20);
  cam.position.set(c.x + r * 1.1, c.y + r * 0.8, c.z + r * 1.4);
  cam.lookAt(c);
  object.traverse((o) => {
    if (o.isPoints) o.material.size = r / 160;
    if (o.geometry) linearizeColors(o.geometry);
  });
  renderer.render(scene, cam);
  const blob = await new Promise((res) => renderer.domElement.toBlob(res, 'image/jpeg', 0.82));
  scene.remove(object);
  renderer.dispose();
  renderer.forceContextLoss?.();
  return blob;
}
