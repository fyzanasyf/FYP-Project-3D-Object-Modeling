// M4 – LiDAR / point cloud processing primitives. Pure functions (no DOM), so they run in a
// Web Worker in the browser and can be unit-tested in Node (scripts/test-processing.mjs).

export const UNIT_SCALE = { m: 1, cm: 0.01, mm: 0.001 };

/** A cloud is { positions: Float32Array, colors?: Uint8Array, labels?: Uint8Array, normals?: Float32Array } */
export const countOf = (cloud) => cloud.positions.length / 3;

/** Converts to metres and to a Y-up frame (in place). */
export function normalizeFrame(cloud, { units = 'm', upAxis = 'y' } = {}) {
  const s = UNIT_SCALE[units] ?? 1;
  const p = cloud.positions;
  const nrm = cloud.normals;
  for (let i = 0; i < p.length; i += 3) {
    let x = p[i], y = p[i + 1], z = p[i + 2];
    if (upAxis === 'z') { const t = y; y = z; z = -t; }
    p[i] = x * s; p[i + 1] = y * s; p[i + 2] = z * s;
    if (nrm && upAxis === 'z') { const ny = nrm[i + 1]; nrm[i + 1] = nrm[i + 2]; nrm[i + 2] = -ny; }
  }
  return cloud;
}

/** Keeps the points where mask[i] === 1. Returns { cloud, map } where map[old] = new index or -1. */
export function filterCloud(cloud, mask) {
  const n = countOf(cloud);
  let m = 0;
  for (let i = 0; i < n; i++) if (mask[i]) m++;
  const out = {
    positions: new Float32Array(m * 3),
    colors: cloud.colors ? new Uint8Array(m * 3) : null,
    labels: cloud.labels ? new Uint8Array(m) : null,
    normals: cloud.normals ? new Float32Array(m * 3) : null,
  };
  const map = new Int32Array(n).fill(-1);
  let j = 0;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    map[i] = j;
    out.positions[j * 3] = cloud.positions[i * 3];
    out.positions[j * 3 + 1] = cloud.positions[i * 3 + 1];
    out.positions[j * 3 + 2] = cloud.positions[i * 3 + 2];
    if (out.colors) { out.colors[j * 3] = cloud.colors[i * 3]; out.colors[j * 3 + 1] = cloud.colors[i * 3 + 1]; out.colors[j * 3 + 2] = cloud.colors[i * 3 + 2]; }
    if (out.labels) out.labels[j] = cloud.labels[i];
    if (out.normals) { out.normals[j * 3] = cloud.normals[i * 3]; out.normals[j * 3 + 1] = cloud.normals[i * 3 + 1]; out.normals[j * 3 + 2] = cloud.normals[i * 3 + 2]; }
    j++;
  }
  return { cloud: out, map };
}

/** Removes NaN / infinite coordinates and far-away flyers outside robust per-axis bounds. */
export function cleanInvalidAndFlyers(cloud, { lowPct = 0.002, highPct = 0.998, margin = 0.15 } = {}) {
  const n = countOf(cloud);
  const p = cloud.positions;
  const mask = new Uint8Array(n);
  let invalid = 0;
  for (let i = 0; i < n; i++) {
    const ok = Number.isFinite(p[i * 3]) && Number.isFinite(p[i * 3 + 1]) && Number.isFinite(p[i * 3 + 2]);
    mask[i] = ok ? 1 : 0;
    if (!ok) invalid++;
  }
  // Robust bounds from a sample
  const lo = [0, 0, 0], hi = [0, 0, 0];
  const step = Math.max(1, Math.floor(n / 50000));
  for (let a = 0; a < 3; a++) {
    const vals = [];
    for (let i = 0; i < n; i += step) if (mask[i]) vals.push(p[i * 3 + a]);
    vals.sort((x, y) => x - y);
    if (!vals.length) continue;
    const l = vals[Math.floor(lowPct * (vals.length - 1))];
    const h = vals[Math.floor(highPct * (vals.length - 1))];
    const pad = (h - l) * margin + 1e-6;
    lo[a] = l - pad; hi[a] = h + pad;
  }
  let flyers = 0;
  if (n > 1000) {
    for (let i = 0; i < n; i++) {
      if (!mask[i]) continue;
      for (let a = 0; a < 3; a++) {
        const v = p[i * 3 + a];
        if (v < lo[a] || v > hi[a]) { mask[i] = 0; flyers++; break; }
      }
    }
  }
  const { cloud: out, map } = filterCloud(cloud, mask);
  return { cloud: out, map, invalid, flyers };
}

export function bounds(positions) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = positions[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  return { min, max };
}

const keyOf = (ix, iy, iz) => (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791);

/** Counts occupied voxels for a given voxel size (used to auto-pick the downsampling size). */
function occupiedCount(positions, v, min) {
  const set = new Set();
  const inv = 1 / v;
  for (let i = 0; i < positions.length; i += 3) {
    const ix = Math.floor((positions[i] - min[0]) * inv);
    const iy = Math.floor((positions[i + 1] - min[1]) * inv);
    const iz = Math.floor((positions[i + 2] - min[2]) * inv);
    set.add(ix + ',' + iy + ',' + iz);
  }
  return set.size;
}

/** Finds a voxel size that gives at most `target` occupied voxels. */
export function autoVoxelSize(positions, target) {
  const { min, max } = bounds(positions);
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  // Estimate on a sample for very large clouds
  let sample = positions, factor = 1;
  const n = positions.length / 3;
  if (n > 400000) {
    const stride = Math.ceil(n / 400000);
    sample = new Float32Array(Math.ceil(n / stride) * 3);
    let j = 0;
    for (let i = 0; i < n; i += stride) { sample[j++] = positions[i * 3]; sample[j++] = positions[i * 3 + 1]; sample[j++] = positions[i * 3 + 2]; }
    sample = sample.subarray(0, j);
    factor = stride;
  }
  let lo = diag / 20000, hi = diag / 8;
  for (let it = 0; it < 14; it++) {
    const mid = Math.sqrt(lo * hi);
    const c = occupiedCount(sample, mid, min) * (factor > 1 ? Math.min(factor, 1.6) : 1);
    if (c > target) lo = mid; else hi = mid;
    if (hi / lo < 1.04) break;
  }
  return hi;
}

/**
 * Voxel-grid downsampling: one point per voxel at the centroid, averaged colour,
 * majority label (Boyer–Moore vote), averaged normal.
 */
export function voxelDownsample(cloud, v) {
  const n = countOf(cloud);
  const p = cloud.positions;
  const { min } = bounds(p);
  const inv = 1 / v;
  const map = new Map();
  const sum = new Float64Array(n * 3);
  const csum = cloud.colors ? new Float64Array(n * 3) : null;
  const nsum = cloud.normals ? new Float64Array(n * 3) : null;
  const cnt = new Uint32Array(n);
  const candLabel = cloud.labels ? new Uint8Array(n) : null;
  const candVotes = cloud.labels ? new Int32Array(n) : null;
  let m = 0;
  for (let i = 0; i < n; i++) {
    const ix = Math.floor((p[i * 3] - min[0]) * inv);
    const iy = Math.floor((p[i * 3 + 1] - min[1]) * inv);
    const iz = Math.floor((p[i * 3 + 2] - min[2]) * inv);
    const k = ix + ',' + iy + ',' + iz;
    let id = map.get(k);
    if (id === undefined) { id = m++; map.set(k, id); }
    sum[id * 3] += p[i * 3]; sum[id * 3 + 1] += p[i * 3 + 1]; sum[id * 3 + 2] += p[i * 3 + 2];
    if (csum) { csum[id * 3] += cloud.colors[i * 3]; csum[id * 3 + 1] += cloud.colors[i * 3 + 1]; csum[id * 3 + 2] += cloud.colors[i * 3 + 2]; }
    if (nsum) { nsum[id * 3] += cloud.normals[i * 3]; nsum[id * 3 + 1] += cloud.normals[i * 3 + 1]; nsum[id * 3 + 2] += cloud.normals[i * 3 + 2]; }
    if (candLabel) {
      const l = cloud.labels[i];
      if (candVotes[id] === 0) { candLabel[id] = l; candVotes[id] = 1; } else if (candLabel[id] === l) candVotes[id]++; else candVotes[id]--;
    }
    cnt[id]++;
  }
  const out = {
    positions: new Float32Array(m * 3),
    colors: csum ? new Uint8Array(m * 3) : null,
    labels: candLabel ? candLabel.slice(0, m) : null,
    normals: nsum ? new Float32Array(m * 3) : null,
  };
  for (let id = 0; id < m; id++) {
    const c = cnt[id];
    out.positions[id * 3] = sum[id * 3] / c; out.positions[id * 3 + 1] = sum[id * 3 + 1] / c; out.positions[id * 3 + 2] = sum[id * 3 + 2] / c;
    if (csum) { out.colors[id * 3] = csum[id * 3] / c; out.colors[id * 3 + 1] = csum[id * 3 + 1] / c; out.colors[id * 3 + 2] = csum[id * 3 + 2] / c; }
    if (nsum) {
      const x = nsum[id * 3], y = nsum[id * 3 + 1], z = nsum[id * 3 + 2];
      const l = Math.hypot(x, y, z) || 1;
      out.normals[id * 3] = x / l; out.normals[id * 3 + 1] = y / l; out.normals[id * 3 + 2] = z / l;
    }
  }
  return out;
}

/**
 * Radius-style outlier removal on a voxel grid: a point is kept when its 3×3×3 voxel
 * neighbourhood holds at least `minNeighbors` other points.
 */
export function voxelOutlierFilter(cloud, v, minNeighbors = 3) {
  const n = countOf(cloud);
  const p = cloud.positions;
  const { min } = bounds(p);
  const inv = 1 / v;
  const grid = new Map();
  const cells = new Int32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const ix = Math.floor((p[i * 3] - min[0]) * inv), iy = Math.floor((p[i * 3 + 1] - min[1]) * inv), iz = Math.floor((p[i * 3 + 2] - min[2]) * inv);
    cells[i * 3] = ix; cells[i * 3 + 1] = iy; cells[i * 3 + 2] = iz;
    const k = keyOf(ix, iy, iz);
    grid.set(k, (grid.get(k) || 0) + 1);
  }
  const mask = new Uint8Array(n);
  let removed = 0;
  for (let i = 0; i < n; i++) {
    const ix = cells[i * 3], iy = cells[i * 3 + 1], iz = cells[i * 3 + 2];
    let c = -1;
    for (let dx = -1; dx <= 1 && c < minNeighbors; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) c += grid.get(keyOf(ix + dx, iy + dy, iz + dz)) || 0;
    if (c >= minNeighbors) mask[i] = 1; else removed++;
  }
  return { ...filterCloud(cloud, mask), removed };
}

export function meshSurfaceArea(positions, faces) {
  let area = 0;
  for (let f = 0; f < faces.length; f += 3) {
    const a = faces[f] * 3, b = faces[f + 1] * 3, c = faces[f + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    area += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
  }
  return area;
}

/** Descriptive statistics for the processed cloud. */
export function computeStats(cloud, extra = {}) {
  const n = countOf(cloud);
  const { min, max } = bounds(cloud.positions);
  const dims = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const c = [0, 0, 0];
  for (let i = 0; i < cloud.positions.length; i += 3) { c[0] += cloud.positions[i]; c[1] += cloud.positions[i + 1]; c[2] += cloud.positions[i + 2]; }
  let meanColor = null;
  if (cloud.colors) {
    const s = [0, 0, 0];
    for (let i = 0; i < cloud.colors.length; i += 3) { s[0] += cloud.colors[i]; s[1] += cloud.colors[i + 1]; s[2] += cloud.colors[i + 2]; }
    meanColor = s.map((x) => Math.round(x / Math.max(n, 1)));
  }
  const volume = Math.max(dims[0] * dims[1] * dims[2], 1e-9);
  const r = (x) => Math.round(x * 10000) / 10000;
  return {
    pointCount: n,
    bbox: { min: min.map(r), max: max.map(r) },
    dimensions: { x: r(dims[0]), y: r(dims[1]), z: r(dims[2]) },
    centroid: c.map((x) => r(x / Math.max(n, 1))),
    diagonal: r(Math.hypot(...dims)),
    bboxVolume: r(volume),
    density: Math.round(n / volume),
    hasColor: !!cloud.colors,
    hasLabels: !!cloud.labels,
    meanColor,
    ...extra,
  };
}
