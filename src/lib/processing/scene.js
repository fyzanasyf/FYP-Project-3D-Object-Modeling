// Geometric scene understanding used when no pretrained 3D network is available
// (uploaded PLY files). Provides:
//   - M11 baseline: RANSAC plane extraction → floor / wall / ceiling / surface, clustering → object / clutter
//   - M12 baseline: oriented 3D boxes for each object cluster with a size-based class guess
//   - M13: AI-assisted measurement suggestions (room height, footprint, wall spacing, object sizes)
// Frame convention: metres, Y is up.
import { GEO_CLASSES } from './labels.js';
import { bounds } from './core.js';

const L = Object.fromEntries(GEO_CLASSES.map((c, i) => [c, i]));

function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function planeFrom3(p, a, b, c) {
  const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const l = Math.hypot(nx, ny, nz);
  if (l < 1e-12) return null;
  nx /= l; ny /= l; nz /= l;
  return [nx, ny, nz, -(nx * p[a * 3] + ny * p[a * 3 + 1] + nz * p[a * 3 + 2])];
}

/** Least-squares plane through a set of indices (PCA, smallest eigenvector via power iteration on inverse-ish). */
function refinePlane(p, idx) {
  let cx = 0, cy = 0, cz = 0;
  for (const i of idx) { cx += p[i * 3]; cy += p[i * 3 + 1]; cz += p[i * 3 + 2]; }
  const n = idx.length; cx /= n; cy /= n; cz /= n;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const i of idx) {
    const x = p[i * 3] - cx, y = p[i * 3 + 1] - cy, z = p[i * 3 + 2] - cz;
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  // Normal = cross product of the two largest-variance directions; use the classic determinant method
  const detX = yy * zz - yz * yz, detY = xx * zz - xz * xz, detZ = xx * yy - xy * xy;
  let nx, ny, nz;
  const dmax = Math.max(detX, detY, detZ);
  if (dmax <= 0) return null;
  if (dmax === detX) { nx = detX; ny = xz * yz - xy * zz; nz = xy * yz - xz * yy; }
  else if (dmax === detY) { nx = xz * yz - xy * zz; ny = detY; nz = xy * xz - yz * xx; }
  else { nx = xy * yz - xz * yy; ny = xy * xz - yz * xx; nz = detZ; }
  const l = Math.hypot(nx, ny, nz);
  nx /= l; ny /= l; nz /= l;
  return [nx, ny, nz, -(nx * cx + ny * cy + nz * cz)];
}

/** Iterative RANSAC plane extraction on the remaining points. */
export function extractPlanes(positions, { threshold, maxPlanes = 8, minShare = 0.035, iterations = 350, seed = 7 } = {}) {
  const n = positions.length / 3;
  const rand = mulberry32(seed);
  const assigned = new Int16Array(n).fill(-1);
  const planes = [];
  let remaining = Array.from({ length: n }, (_, i) => i);
  const minInliers = Math.max(150, Math.floor(n * minShare));
  for (let k = 0; k < maxPlanes && remaining.length > minInliers; k++) {
    const sampleSize = Math.min(remaining.length, 4000);
    const sample = new Int32Array(sampleSize);
    for (let s = 0; s < sampleSize; s++) sample[s] = remaining[Math.floor(rand() * remaining.length)];
    let best = null, bestScore = 0;
    for (let it = 0; it < iterations; it++) {
      const a = remaining[Math.floor(rand() * remaining.length)];
      const b = remaining[Math.floor(rand() * remaining.length)];
      const c = remaining[Math.floor(rand() * remaining.length)];
      if (a === b || b === c || a === c) continue;
      const pl = planeFrom3(positions, a, b, c);
      if (!pl) continue;
      let score = 0;
      for (let s = 0; s < sampleSize; s++) {
        const i = sample[s];
        if (Math.abs(pl[0] * positions[i * 3] + pl[1] * positions[i * 3 + 1] + pl[2] * positions[i * 3 + 2] + pl[3]) < threshold) score++;
      }
      if (score > bestScore) { bestScore = score; best = pl; }
    }
    if (!best) break;
    let inl = remaining.filter((i) => Math.abs(best[0] * positions[i * 3] + best[1] * positions[i * 3 + 1] + best[2] * positions[i * 3 + 2] + best[3]) < threshold);
    const refined = inl.length > 3 ? refinePlane(positions, inl) : null;
    if (refined) {
      const inl2 = remaining.filter((i) => Math.abs(refined[0] * positions[i * 3] + refined[1] * positions[i * 3 + 1] + refined[2] * positions[i * 3 + 2] + refined[3]) < threshold);
      if (inl2.length >= inl.length * 0.9) { best = refined; inl = inl2; }
    }
    if (inl.length < minInliers) break;
    const id = planes.length;
    for (const i of inl) assigned[i] = id;
    planes.push({ id, normal: [best[0], best[1], best[2]], d: best[3], inliers: inl });
    const inSet = new Uint8Array(n);
    for (const i of inl) inSet[i] = 1;
    remaining = remaining.filter((i) => !inSet[i]);
  }
  return { planes, assigned };
}

/** Connected-component clustering on a voxel grid (26-connectivity). */
export function clusterPoints(positions, indices, cell) {
  const inv = 1 / cell;
  const grid = new Map();
  const { min } = bounds(positions);
  for (const i of indices) {
    const k = Math.floor((positions[i * 3] - min[0]) * inv) + ',' + Math.floor((positions[i * 3 + 1] - min[1]) * inv) + ',' + Math.floor((positions[i * 3 + 2] - min[2]) * inv);
    let arr = grid.get(k);
    if (!arr) { arr = []; grid.set(k, arr); }
    arr.push(i);
  }
  const visited = new Set();
  const clusters = [];
  for (const start of grid.keys()) {
    if (visited.has(start)) continue;
    const stack = [start];
    visited.add(start);
    const members = [];
    while (stack.length) {
      const k = stack.pop();
      members.push(...grid.get(k));
      const [x, y, z] = k.split(',').map(Number);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        if (!dx && !dy && !dz) continue;
        const nk = (x + dx) + ',' + (y + dy) + ',' + (z + dz);
        if (grid.has(nk) && !visited.has(nk)) { visited.add(nk); stack.push(nk); }
      }
    }
    clusters.push(members);
  }
  return clusters.sort((a, b) => b.length - a.length);
}

const pct = (arr, q) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor(q * (arr.length - 1))))];

/** Oriented bounding box around the Y axis using 2D PCA on the XZ footprint. */
export function orientedBoxY(positions, idx) {
  let cx = 0, cz = 0;
  for (const i of idx) { cx += positions[i * 3]; cz += positions[i * 3 + 2]; }
  cx /= idx.length; cz /= idx.length;
  let sxx = 0, sxz = 0, szz = 0;
  for (const i of idx) { const x = positions[i * 3] - cx, z = positions[i * 3 + 2] - cz; sxx += x * x; sxz += x * z; szz += z * z; }
  const yaw = 0.5 * Math.atan2(2 * sxz, sxx - szz);
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const us = [], vs = [], ys = [];
  for (const i of idx) {
    const x = positions[i * 3] - cx, z = positions[i * 3 + 2] - cz;
    us.push(x * c + z * s); vs.push(-x * s + z * c); ys.push(positions[i * 3 + 1]);
  }
  us.sort((a, b) => a - b); vs.sort((a, b) => a - b); ys.sort((a, b) => a - b);
  const u0 = pct(us, 0.02), u1 = pct(us, 0.98), v0 = pct(vs, 0.02), v1 = pct(vs, 0.98), y0 = pct(ys, 0.01), y1 = pct(ys, 0.99);
  const um = (u0 + u1) / 2, vm = (v0 + v1) / 2;
  return {
    center: { x: cx + um * c - vm * s, y: (y0 + y1) / 2, z: cz + um * s + vm * c },
    size: { x: u1 - u0, y: y1 - y0, z: v1 - v0 },
    yaw: -yaw, // three.js rotation.y convention
  };
}

function guessClass(size, isRoom) {
  const w = Math.max(size.x, size.z), d = Math.min(size.x, size.z), h = size.y;
  const foot = w * d;
  if (!isRoom) return { label: 'object', conf: 0.5 };
  if (w < 0.45 && h < 0.45) return { label: 'small object', conf: 0.45 };
  if (h > 0.6 && h < 0.9 && foot > 0.35) return { label: 'table', conf: 0.5 };
  if (h >= 0.7 && h < 1.15 && foot <= 0.45) return { label: 'chair', conf: 0.45 };
  if (h >= 0.35 && h < 0.75 && foot > 2.2) return { label: 'bed', conf: 0.4 };
  if (h >= 0.6 && h < 1.0 && foot > 0.9 && w > 1.4) return { label: 'sofa', conf: 0.4 };
  if (h >= 1.15 && foot < 1.2) return { label: 'cabinet', conf: 0.4 };
  return { label: 'object', conf: 0.35 };
}

/**
 * Full geometric analysis.
 * @returns {{labels: Uint8Array, classes: string[], planes: object[], detections: object[], isRoom: boolean}}
 */
export function analyzeScene(positions, { voxel, segment = true, detect = true, onProgress = () => {} } = {}) {
  const n = positions.length / 3;
  const { min, max } = bounds(positions);
  const height = max[1] - min[1];
  const horiz = Math.max(max[0] - min[0], max[2] - min[2]);
  const isRoom = height > 1.5 && horiz > 1.8;
  const threshold = Math.max(voxel * 1.6, Math.min(0.03, horiz * 0.01));

  onProgress(0.05, 'Finding planes');
  const { planes } = extractPlanes(positions, { threshold, maxPlanes: isRoom ? 10 : 5 });
  const labels = new Uint8Array(n);
  const up = [0, 1, 0];
  let floor = null, ceiling = null;
  for (const pl of planes) {
    const dot = Math.abs(pl.normal[0] * up[0] + pl.normal[1] * up[1] + pl.normal[2] * up[2]);
    let hsum = 0;
    for (const i of pl.inliers) hsum += positions[i * 3 + 1];
    pl.height = hsum / pl.inliers.length;
    pl.orientation = dot > 0.9 ? 'horizontal' : dot < 0.3 ? 'vertical' : 'inclined';
    if (pl.orientation === 'horizontal') {
      if (pl.height < min[1] + height * 0.15 && (!floor || pl.inliers.length > floor.inliers.length)) floor = pl;
    }
  }
  for (const pl of planes) {
    if (isRoom && pl.orientation === 'horizontal' && pl !== floor && pl.height > max[1] - height * 0.15 && (!floor || pl.height - floor.height > 1.8)) {
      if (!ceiling || pl.inliers.length > ceiling.inliers.length) ceiling = pl;
    }
  }
  onProgress(0.4, 'Labelling surfaces');
  for (const pl of planes) {
    let cls = 'object';
    if (pl === floor) cls = 'floor';
    else if (pl === ceiling) cls = 'ceiling';
    else if (pl.orientation === 'vertical') {
      // Large vertical planes in a room are walls
      const ys = pl.inliers.map((i) => positions[i * 3 + 1]).sort((a, b) => a - b);
      const span = pct(ys, 0.98) - pct(ys, 0.02);
      cls = isRoom && span > height * 0.45 ? 'wall' : 'object';
    } else if (pl.orientation === 'horizontal') cls = 'surface';
    pl.cls = cls;
    for (const i of pl.inliers) labels[i] = L[cls];
  }

  // Cluster everything that is not structure (floor / wall / ceiling) into objects
  onProgress(0.6, 'Clustering objects');
  const rest = [];
  for (let i = 0; i < n; i++) if (labels[i] !== L.floor && labels[i] !== L.wall && labels[i] !== L.ceiling) rest.push(i);
  const clusters = rest.length ? clusterPoints(positions, rest, voxel * 2.5) : [];
  const minCluster = Math.max(40, Math.floor(n * 0.002));
  const detections = [];
  for (const cl of clusters) {
    const big = cl.length >= minCluster;
    for (const i of cl) if (labels[i] !== L.surface) labels[i] = big ? L.object : L.clutter;
    if (big && detect && detections.length < 30) {
      const box = orientedBoxY(positions, cl);
      if (box.size.x <= 0 || box.size.y <= 0 || box.size.z <= 0) continue;
      const g = guessClass(box.size, isRoom);
      const conf = Math.min(0.75, g.conf + Math.min(0.2, cl.length / n));
      detections.push({ label: g.label, score: +conf.toFixed(2), ...box, points: cl.length, method: 'geometric-clustering' });
    }
  }
  onProgress(1, 'Done');
  return {
    labels: segment ? labels : null,
    classes: GEO_CLASSES,
    planes: planes.map((p) => ({ id: p.id, cls: p.cls, orientation: p.orientation, normal: p.normal.map((v) => +v.toFixed(4)), d: +p.d.toFixed(4), height: +p.height.toFixed(4), points: p.inliers.length })),
    floor, ceiling, isRoom,
    detections,
    _planesFull: planes,
  };
}

/** M13 – measurement suggestions derived from scene analysis and detections. */
export function measurementSuggestions(positions, scene, detections) {
  const out = [];
  const r = (v) => +v.toFixed(4);
  const P = (x, y, z) => ({ x: r(x), y: r(y), z: r(z) });
  if (scene && scene.floor) {
    const fl = scene.floor;
    // Room footprint from floor inliers
    const box = orientedBoxY(positions, fl.inliers);
    const c = Math.cos(-box.yaw), s = Math.sin(-box.yaw);
    const long = box.size.x >= box.size.z;
    const L1 = Math.max(box.size.x, box.size.z), W1 = Math.min(box.size.x, box.size.z);
    const axis = long ? [c, s] : [-s, c];
    const axis2 = long ? [-s, c] : [c, s];
    const y = fl.height;
    if (scene.isRoom) {
      out.push({ id: 'room-length', kind: 'room-length', label: 'Room length', value: r(L1), unit: 'm', confidence: 0.6,
        a: P(box.center.x - axis[0] * L1 / 2, y, box.center.z - axis[1] * L1 / 2), b: P(box.center.x + axis[0] * L1 / 2, y, box.center.z + axis[1] * L1 / 2) });
      out.push({ id: 'room-width', kind: 'room-width', label: 'Room width', value: r(W1), unit: 'm', confidence: 0.6,
        a: P(box.center.x - axis2[0] * W1 / 2, y, box.center.z - axis2[1] * W1 / 2), b: P(box.center.x + axis2[0] * W1 / 2, y, box.center.z + axis2[1] * W1 / 2) });
      out.push({ id: 'floor-area', kind: 'floor-area', label: 'Floor area (approx.)', value: r(L1 * W1), unit: 'm²', confidence: 0.5 });
    }
    if (scene.ceiling) {
      const h = scene.ceiling.height - fl.height;
      out.push({ id: 'room-height', kind: 'room-height', label: 'Floor to ceiling', value: r(h), unit: 'm', confidence: 0.7,
        a: P(box.center.x, fl.height, box.center.z), b: P(box.center.x, scene.ceiling.height, box.center.z) });
    }
    // Parallel walls
    const walls = (scene._planesFull || []).filter((p) => p.cls === 'wall');
    for (let i = 0; i < walls.length; i++) for (let j = i + 1; j < walls.length; j++) {
      const a = walls[i], b = walls[j];
      const dot = a.normal[0] * b.normal[0] + a.normal[1] * b.normal[1] + a.normal[2] * b.normal[2];
      if (Math.abs(dot) < 0.96) continue;
      const dist = Math.abs(a.d - Math.sign(dot) * b.d);
      if (dist < 0.5) continue;
      // endpoints: project the floor centre onto each wall plane
      const proj = (pl) => {
        const q = [box.center.x, y + 1, box.center.z];
        const t = pl.normal[0] * q[0] + pl.normal[1] * q[1] + pl.normal[2] * q[2] + pl.d;
        return P(q[0] - pl.normal[0] * t, q[1] - pl.normal[1] * t, q[2] - pl.normal[2] * t);
      };
      out.push({ id: `walls-${a.id}-${b.id}`, kind: 'wall-distance', label: 'Wall to wall', value: r(dist), unit: 'm', confidence: 0.65, a: proj(a), b: proj(b) });
    }
  }
  (detections || []).forEach((d, k) => {
    const c = Math.cos(d.yaw || 0), s = Math.sin(d.yaw || 0);
    // bottom front edge along the local x axis (three.js rotation.y = yaw)
    const hx = d.size.x / 2, hz = d.size.z / 2, y0 = d.center.y - d.size.y / 2;
    const toWorld = (lx, lz) => [d.center.x + lx * c + lz * s, d.center.z - lx * s + lz * c];
    const [ax, az] = toWorld(-hx, hz), [bx, bz] = toWorld(hx, hz);
    out.push({
      id: `obj-${k}`, kind: 'object-dims', label: `${d.label} size`, unit: 'm', confidence: d.score,
      dims: { w: r(d.size.x), h: r(d.size.y), d: r(d.size.z) }, value: r(Math.max(d.size.x, d.size.y, d.size.z)),
      a: P(ax, y0, az), b: P(bx, y0, bz), detection: k,
    });
  });
  return out;
}
