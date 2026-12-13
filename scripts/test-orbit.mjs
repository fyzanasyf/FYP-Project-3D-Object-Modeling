// Run with: npm run test:orbit
// Renders a synthetic textured mug (cup with a 3.5 cm deep opening + handle) from a ring of noisy camera poses, then runs the
// 360° reconstruction on the renders and checks the result against the known shape. Exits non-zero on failure.
import {
  reconstructObject, makeCamera, axesFromAngles, anglesFromAxes, axesFromDeviceOrientation,
  carveHull, makeGrid, cutBelowBase,
} from '../src/lib/orbit/geometry.js';
import { writePLY, parsePLY } from '../src/lib/ply.js';
import { runPipeline } from '../src/lib/processing/pipeline.js';

let failed = 0;
const assert = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failed++; };

// ---------- deterministic random
let seed = 7;
const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

// ---------- the object (metres, centred on the origin, Y up)
const CY = 0.05; // the mug spans y ∈ [0, 0.1] before centring
const INNER = 0.065; // floor of the cup's opening (a camera ring 22° above sees about 3 cm into a 8 cm wide cup)
function insideTruth(x, y, z) {
  y += CY;
  const r = Math.hypot(x, z);
  const cup = r <= 0.05 && y >= 0 && y <= 0.1 && !(r < 0.04 && y > INNER);
  const dq = Math.hypot(Math.hypot(x - 0.06, y - 0.05) - 0.028, z);
  const handle = dq < 0.01 && x > 0.045;
  return cup || handle;
}
// Dense coloured surface samples (position, normal, colour)
function sampleSurface() {
  const P = [], Nrm = [], Col = [];
  const add = (p, n, c) => { P.push(p[0], p[1] - CY, p[2]); Nrm.push(...n); Col.push(...c); };
  const stripes = (a, y) => (Math.floor(a / (Math.PI / 6)) % 2 ? [40, 90, 220] : [235, 200, 60]).map((v) => v * (0.85 + 0.15 * Math.sin(y * 200)));
  for (let i = 0; i < 160000; i++) {
    const a = rnd() * 2 * Math.PI, y = rnd() * 0.1;
    add([0.05 * Math.cos(a), y, 0.05 * Math.sin(a)], [Math.cos(a), 0, Math.sin(a)], stripes(a, y)); // outer wall
  }
  for (let i = 0; i < 90000; i++) {
    const a = rnd() * 2 * Math.PI, y = INNER + rnd() * (0.1 - INNER);
    add([0.04 * Math.cos(a), y, 0.04 * Math.sin(a)], [-Math.cos(a), 0, -Math.sin(a)], [200, 60, 50]); // inner wall
  }
  for (let i = 0; i < 40000; i++) {
    const a = rnd() * 2 * Math.PI, r = Math.sqrt(rnd()) * 0.04;
    add([r * Math.cos(a), INNER, r * Math.sin(a)], [0, 1, 0], [120, 30, 30]); // floor of the opening
    const r2 = 0.04 + rnd() * 0.01;
    add([r2 * Math.cos(a), 0.1, r2 * Math.sin(a)], [0, 1, 0], [240, 240, 240]); // rim
    const r3 = Math.sqrt(rnd()) * 0.05;
    add([r3 * Math.cos(a), 0, r3 * Math.sin(a)], [0, -1, 0], [60, 60, 60]); // base
  }
  for (let i = 0; i < 60000; i++) {
    const a = rnd() * 2 * Math.PI, b = rnd() * 2 * Math.PI;
    const cx = 0.06 + (0.028 + 0.01 * Math.cos(b)) * Math.cos(a), cy = 0.05 + (0.028 + 0.01 * Math.cos(b)) * Math.sin(a);
    if (cx < 0.048) continue;
    add([cx, cy, 0.01 * Math.sin(b)], [Math.cos(b) * Math.cos(a), Math.cos(b) * Math.sin(a), Math.sin(b)], [30, 160, 90]); // handle
  }
  return { P: Float32Array.from(P), N: Float32Array.from(Nrm), C: Uint8Array.from(Col) };
}

// ---------- splat renderer
function render(surface, cam, W, H) {
  const zb = new Float32Array(W * H).fill(Infinity);
  const rgba = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, n = ((x * 7 + y * 13) % 23) * 4;
    rgba[i] = 150 + n; rgba[i + 1] = 140 + n; rgba[i + 2] = 120 + (n >> 1); rgba[i + 3] = 255; // textured backdrop
  }
  const { R, C, f, cx, cy } = cam;
  const { P, N, C: col } = surface;
  for (let i = 0; i < P.length / 3; i++) {
    const x = P[i * 3] - C[0], y = P[i * 3 + 1] - C[1], z = P[i * 3 + 2] - C[2];
    if (N[i * 3] * x + N[i * 3 + 1] * y + N[i * 3 + 2] * z > 0) continue; // back-facing
    const zc = R[6] * x + R[7] * y + R[8] * z;
    const u = Math.round((f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cx), v = Math.round((f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cy);
    for (let dv = -1; dv <= 1; dv++) for (let du = -1; du <= 1; du++) {
      const uu = u + du, vv = v + dv;
      if (uu < 0 || vv < 0 || uu >= W || vv >= H) continue;
      const p = vv * W + uu;
      if (zc >= zb[p]) continue;
      zb[p] = zc;
      rgba[p * 4] = col[i * 3]; rgba[p * 4 + 1] = col[i * 3 + 1]; rgba[p * 4 + 2] = col[i * 3 + 2];
    }
  }
  const mask = new Uint8Array(W * H), depth = new Float32Array(W * H);
  for (let p = 0; p < W * H; p++) {
    mask[p] = Number.isFinite(zb[p]) ? 1 : 0;
    // "monocular depth": relative inverse depth with unknown scale/shift and noise
    depth[p] = mask[p] ? 3 * (1 / zb[p]) + 0.5 + gauss() * 0.02 : 0.2;
  }
  return { rgba, mask, depth };
}

// ---------- scene
const W = 192, H = 256, N = 24, DIST = 0.45, FOV = 69, TRUE_PITCH = -22;
const surface = sampleSurface();
const truePoses = [];
const views = [];
for (let i = 0; i < N; i++) {
  const pose = {
    yaw: -(i * 360) / N + gauss() * 2.5, pitch: TRUE_PITCH + gauss() * 1.5, roll: gauss() * 1,
    scale: 1 + gauss() * 0.02, du: gauss() * 3, dv: gauss() * 3,
  };
  truePoses.push(pose);
  const cam = makeCamera(pose, { width: W, height: H, fovDeg: FOV, distance: DIST });
  const r = render(surface, cam, W, H);
  views.push({ width: W, height: H, ...r });
}
console.log(`Rendered ${N} views of a synthetic mug (${surface.P.length / 3} surface samples)`);

// ---------- helpers
/** Precision / recall / IoU of a reconstruction against the true shape, sampled on a 3 mm lattice. */
function compare(occupancy, yawDeg = 0, shift = [0, 0, 0]) {
  const { occ, grid } = occupancy;
  let tp = 0, fp = 0, fn = 0;
  const c = Math.cos(yawDeg * Math.PI / 180), s = Math.sin(yawDeg * Math.PI / 180);
  for (let x = -0.08; x <= 0.12; x += 0.003) for (let y = -0.07; y <= 0.07; y += 0.003) for (let z = -0.08; z <= 0.08; z += 0.003) {
    const t = insideTruth(x, y, z);
    // truth frame → reconstruction frame (yaw gauge of evenly spaced imports + small translation)
    const rx = c * x + s * z + shift[0], ry = y + shift[1], rz = -s * x + c * z + shift[2];
    const i = Math.floor((rx - grid.min[0]) / grid.voxel), j = Math.floor((ry - grid.min[1]) / grid.voxel), k = Math.floor((rz - grid.min[2]) / grid.voxel);
    const r = i >= 0 && j >= 0 && k >= 0 && i < grid.nx && j < grid.ny && k < grid.nz && occ[i + grid.nx * (j + grid.ny * k)] === 1;
    if (t && r) tp++; else if (r) fp++; else if (t) fn++;
  }
  return { iou: tp / (tp + fp + fn), precision: tp / (tp + fp), recall: tp / (tp + fn) };
}
/** Best agreement over the gauge freedoms (yaw ±12°, horizontal shift ±3 mm). */
function bestCompare(occupancy) {
  let best = null;
  for (let d = -12; d <= 12; d += 3) for (const sx of [-0.003, 0, 0.003]) for (const sz of [-0.003, 0, 0.003]) {
    const r = compare(occupancy, d, [sx, 0, sz]);
    if (!best || r.iou > best.iou) best = r;
  }
  return best;
}
const fmt = (r) => `IoU ${r.iou.toFixed(3)}, precision ${r.precision.toFixed(3)}, recall ${r.recall.toFixed(3)}`;
function manifoldRatio(indices) {
  const edges = new Map();
  for (let t = 0; t < indices.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = indices[t + e], b = indices[t + ((e + 1) % 3)];
    const k = a < b ? a * 4294967296 + b : b * 4294967296 + a;
    edges.set(k, (edges.get(k) || 0) + 1);
  }
  let good = 0;
  for (const c of edges.values()) if (c === 2) good++;
  return good / edges.size;
}
const inCavity = (occupancy) => {
  // the top centimetre of the cup's opening, centre (visible from the camera ring, so it should be empty)
  const { occ, grid } = occupancy;
  let empty = 0, total = 0;
  for (let y = 0.041; y <= 0.048; y += 0.003) for (let x = -0.015; x <= 0.015; x += 0.005) for (let z = -0.015; z <= 0.015; z += 0.005) {
    const i = Math.floor((x - grid.min[0]) / grid.voxel), j = Math.floor((y - grid.min[1]) / grid.voxel), k = Math.floor((z - grid.min[2]) / grid.voxel);
    total++;
    if (!(i >= 0 && j >= 0 && k >= 0 && i < grid.nx && j < grid.ny && k < grid.nz) || !occ[i + grid.nx * (j + grid.ny * k)]) empty++;
  }
  return empty / total;
};

// ---------- 1. camera maths
{
  const [r, , f] = axesFromAngles(37, -21, 4);
  const a = anglesFromAxes(r, f);
  assert(Math.abs(a.yaw - 37) < 1e-6 && Math.abs(a.pitch + 21) < 1e-6 && Math.abs(a.roll - 4) < 1e-6, 'yaw/pitch/roll round trip');
  // phone upright in portrait, facing north: beta = 90
  const [right, down, fw] = axesFromDeviceOrientation(0, 90, 0, 0);
  assert(Math.abs(fw[2] + 1) < 1e-6 && Math.abs(right[0] - 1) < 1e-6 && Math.abs(down[1] + 1) < 1e-6, 'device orientation: upright phone looks north, image right = east, image down = −Y');
  const [, , fw2] = axesFromDeviceOrientation(90, 90, 0, 0);
  assert(Math.abs(fw2[0] + 1) < 1e-6, 'device orientation: turning left (alpha +90°) looks west');
  const [, , fw3] = axesFromDeviceOrientation(0, 70, 0, 0);
  assert(fw3[1] < -0.3, 'device orientation: tilting the top back (beta 70°) looks down');
}

// ---------- reference: the ideal visual hull (exact poses, zero tolerance, flat base).
// Silhouettes cannot see a cup's hidden interior or the space beside a handle, so even a perfect
// shape-from-silhouette result has IoU well below 1 for this object. The pipeline is judged against this.
let ideal;
{
  const cams = truePoses.map((p) => makeCamera(p, { width: W, height: H, fovDeg: FOV, distance: DIST }));
  const grid = makeGrid([-0.09, -0.09, -0.09], [0.12, 0.09, 0.09], 110);
  const occ = carveHull(cams, views.map((v) => v.mask), grid, 0);
  cutBelowBase(occ, grid, cams, views.map((v) => v.mask), new Uint8Array(N).fill(1));
  ideal = compare({ occ, grid });
  console.log(`Ideal visual hull of this object: ${fmt(ideal)}`);
}

// ---------- 2. evenly spaced import (direction and height must be solved)
{
  const t0 = Date.now();
  const stages = new Set();
  const res = await reconstructObject({ views }, { fovDeg: FOV, distance: DIST, poseSource: 'even', resolution: 96, depthCarve: true }, (k) => stages.add(k));
  const ms = Date.now() - t0;
  console.log(`Even-spacing reconstruction in ${ms} ms:`, JSON.stringify({ solved: res.info.solved, refinement: res.info.refinement, ignored: res.info.ignoredViews, depth: res.info.depthCarve, grid: res.info.grid }));
  assert(res.info.solved.direction === 'anticlockwise', `walking direction solved (${res.info.solved.direction})`);
  assert(Math.abs(res.info.solved.pitch - TRUE_PITCH) <= 8, `camera height solved (pitch ${res.info.solved.pitch}°, true ${TRUE_PITCH}°)`);
  assert(res.info.refinement.after >= res.info.refinement.before, `pose refinement does not reduce agreement (${res.info.refinement.before} → ${res.info.refinement.after})`);
  const q = bestCompare(res.occupancy);
  assert(q.iou >= 0.85 * ideal.iou && q.recall >= 0.9, `close to the ideal visual hull (${fmt(q)})`);
  const sz = res.info.size;
  assert(Math.abs(sz.y - 0.1) < 0.02, `height ${(sz.y * 100).toFixed(1)} cm ≈ 10 cm`);
  assert(Math.abs(Math.max(sz.x, sz.z) - 0.148) < 0.025, `width with handle ${(Math.max(sz.x, sz.z) * 100).toFixed(1)} cm ≈ 14.8 cm`);
  assert(manifoldRatio(res.indices) > 0.98, `mesh is closed (${(manifoldRatio(res.indices) * 100).toFixed(1)}% of edges shared by two triangles)`);
  assert(res.positions.length / 3 > 1000 && res.colors.length === res.positions.length, `${res.positions.length / 3} coloured vertices`);
  assert(['poses', 'carve', 'refine', 'surface', 'color'].every((k) => stages.has(k)), 'all stages reported');
  // colour sanity: the outer wall is blue/yellow stripes, so both should appear
  let blue = 0, yellow = 0;
  for (let i = 0; i < res.colors.length; i += 3) {
    const [r, g, b] = [res.colors[i], res.colors[i + 1], res.colors[i + 2]];
    if (b > 150 && r < 110) blue++;
    if (r > 180 && g > 150 && b < 120) yellow++;
  }
  assert(blue > 200 && yellow > 200, `photo colours reach the mesh (blue ${blue}, yellow ${yellow} vertices)`);
  // PLY round trip with faces
  const ply = writePLY({ positions: res.positions, colors: res.colors, faces: res.indices, comments: ['voxa 360 test'] });
  const back = parsePLY(ply);
  assert(back.count === res.positions.length / 3 && back.faces.length === res.indices.length, 'PLY with faces round trip');
  // the saved capture goes through the normal processing pipeline: its points must survive
  const proc = runPipeline(writePLY({ positions: res.positions, colors: res.colors, labels: new Uint8Array(res.positions.length / 3).fill(1), faces: res.indices, comments: ['voxa_classes unlabelled|cup'] }), { units: 'm', upAxis: 'y' }, { existingDetections: [] });
  assert(proc.positions.length / 3 > 0.9 * (res.positions.length / 3), `processing keeps the 360° model's points (${proc.positions.length / 3} of ${res.positions.length / 3})`);
  globalThis.__evenCavity = inCavity(res.occupancy);
}

// ---------- 3. silhouettes only vs depth carving (concavity)
{
  const res = await reconstructObject({ views }, { fovDeg: FOV, distance: DIST, poseSource: 'even', resolution: 96, depthCarve: false });
  const hullCavity = inCavity(res.occupancy);
  console.log(`Cup opening empty: silhouettes only ${(hullCavity * 100).toFixed(0)}%, with depth carving ${(globalThis.__evenCavity * 100).toFixed(0)}%`);
  assert(globalThis.__evenCavity > hullCavity + 0.3, 'depth carving opens the visible part of the cup that silhouettes cannot see');
}

// ---------- 4. gyroscope poses
{
  const sensorViews = views.map((v, i) => ({ ...v, pose: { yaw: truePoses[i].yaw + gauss() * 2, pitch: truePoses[i].pitch + gauss() * 1.5, roll: truePoses[i].roll } }));
  const t0 = Date.now();
  const res = await reconstructObject({ views: sensorViews }, { fovDeg: FOV, distance: DIST, poseSource: 'sensor', resolution: 96, depthCarve: true });
  const q = bestCompare(res.occupancy);
  console.log(`Sensor-pose reconstruction in ${Date.now() - t0} ms, refinement ${JSON.stringify(res.info.refinement)}`);
  assert(res.info.poseSource === 'gyroscope', 'uses gyroscope poses');
  assert(q.iou >= 0.85 * ideal.iou && q.recall >= 0.9, `gyroscope poses: close to the ideal visual hull (${fmt(q)})`);
}

// ---------- 5. one broken mask is ignored
{
  const broken = views.map((v, i) => (i === 5 ? { ...v, mask: v.mask.map((m, p) => (p % W < W / 2 ? 0 : m)) } : v));
  const res = await reconstructObject({ views: broken }, { fovDeg: FOV, distance: DIST, poseSource: 'even', resolution: 80, depthCarve: false });
  const q = bestCompare(res.occupancy);
  assert(res.info.ignoredViews.includes(5), `the broken view is detected and ignored (ignored ${JSON.stringify(res.info.ignoredViews)})`);
  assert(q.iou >= 0.8 * ideal.iou && q.recall >= 0.9, `half-missing mask in one view is tolerated (${fmt(q)})`);
}

// ---------- 6. hand-held capture of a thin object (regression: real phone captures of a bicycle)
// The object drifts off-centre in the frame (σ 8 % of the image), the walking distance varies (σ 12 %),
// the camera looks steeply down, and the object is made of thin tubes and wheels.
{
  const P = [], C = [];
  const add = (x, y, z, c) => { P.push(x, y, z); C.push(...c); };
  for (let i = 0; i < 120000; i++) { // two wheels: tori of radius 0.33 m
    const w = i % 2 ? -0.38 : 0.38, a = rnd() * 2 * Math.PI, b = rnd() * 2 * Math.PI;
    add(w + (0.33 + 0.025 * Math.cos(b)) * Math.cos(a), (0.33 + 0.025 * Math.cos(b)) * Math.sin(a) - 0.12, 0.025 * Math.sin(b), [30, 30, 30]);
  }
  const tube = (p, q) => { for (let i = 0; i < 25000; i++) { const t = rnd(), a = rnd() * 2 * Math.PI; add(p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t + 0.025 * Math.cos(a), 0.025 * Math.sin(a), [200, 30, 40]); } };
  tube([-0.38, -0.12], [0, -0.12]); tube([0, -0.12], [0.3, 0.3]); tube([-0.38, -0.12], [-0.1, 0.3]); tube([-0.1, 0.3], [0.3, 0.3]); tube([0.38, -0.12], [0.3, 0.45]);
  const BW = 192, BH = 256, BD = 1.8;
  const bikeViews = [];
  for (let i = 0; i < N; i++) {
    const pose = { yaw: -(i * 360) / N + gauss() * 4, pitch: -45 + gauss() * 4, roll: gauss() * 2, scale: 1 + gauss() * 0.12, du: gauss() * 0.08 * BH, dv: gauss() * 0.08 * BH };
    const cam = makeCamera(pose, { width: BW, height: BH, fovDeg: FOV, distance: BD });
    const zb = new Float32Array(BW * BH).fill(Infinity), rgba = new Uint8ClampedArray(BW * BH * 4).fill(70);
    for (let k = 0; k < P.length / 3; k++) {
      const x = P[k * 3] - cam.C[0], y = P[k * 3 + 1] - cam.C[1], z = P[k * 3 + 2] - cam.C[2], R = cam.R;
      const zc = R[6] * x + R[7] * y + R[8] * z;
      const u = Math.round((cam.f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cam.cx), v = Math.round((cam.f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cam.cy);
      for (let dv = -2; dv <= 2; dv++) for (let du = -2; du <= 2; du++) {
        const uu = u + du, vv = v + dv;
        if (uu < 0 || vv < 0 || uu >= BW || vv >= BH || zc >= zb[vv * BW + uu]) continue;
        zb[vv * BW + uu] = zc; rgba.set([C[k * 3], C[k * 3 + 1], C[k * 3 + 2]], (vv * BW + uu) * 4);
      }
    }
    const mask = new Uint8Array(BW * BH);
    for (let q = 0; q < BW * BH; q++) { mask[q] = Number.isFinite(zb[q]) ? 1 : 0; rgba[q * 4 + 3] = 255; }
    bikeViews.push({ width: BW, height: BH, rgba, mask, pose: { yaw: pose.yaw + gauss() * 3, pitch: pose.pitch + gauss() * 2, roll: pose.roll } });
  }
  for (const src of ['sensor', 'even']) {
    let res = null, msg = '';
    try { res = await reconstructObject({ views: bikeViews }, { fovDeg: FOV, distance: BD, poseSource: src, resolution: 96, depthCarve: false }); } catch (e) { msg = e.message; }
    assert(res && res.positions.length / 3 > 1000, `hand-held bicycle (${src} poses) gives a model${msg ? ': ' + msg : ` (${res.positions.length / 3} vertices)`}`);
    if (!res) continue;
    const sz = res.info.size;
    assert(res.info.refinement.after > 0.5, `hand-held bicycle (${src}): views line up (agreement ${res.info.refinement.before} → ${res.info.refinement.after})`);
    assert(Math.abs(Math.max(sz.x, sz.z) - 1.47) < 0.3 && Math.abs(sz.y - 0.93) < 0.25, `hand-held bicycle (${src}): ${(Math.max(sz.x, sz.z)).toFixed(2)} × ${sz.y.toFixed(2)} m ≈ 1.47 × 0.93 m`);
  }
}

// ---------- 7. depth is only requested once a hull exists
{
  const order = [];
  const res = await reconstructObject({ views: views.map((v) => ({ ...v, depth: undefined })) }, {
    fovDeg: FOV, distance: DIST, poseSource: 'even', resolution: 64, depthCarve: true,
    loadDepth: async (vs) => { order.push('depth'); vs.forEach((v, i) => { v.depth = views[i].depth; }); },
  }, (k, p) => { if (p >= 1 && !order.includes(k)) order.push(k); });
  assert(order.indexOf('depth') > order.indexOf('carve') && order.indexOf('carve') >= 0, `depth maps are loaded after the hull (${order.join(' → ')})`);
  assert(res.info.depthCarve && res.info.depthCarve.used > 0, 'lazily loaded depth maps are used');
}

// ---------- 8. failure modes
{
  let msg = '';
  try { await reconstructObject({ views: views.slice(0, 4) }, { fovDeg: FOV, distance: DIST, poseSource: 'even' }); } catch (e) { msg = e.message; }
  assert(/At least 6 views/.test(msg), 'too few views gives a clear error');
  msg = '';
  try { await reconstructObject({ views: views.map((v) => ({ ...v, mask: new Uint8Array(W * H) })) }, { fovDeg: FOV, distance: DIST, poseSource: 'even' }); } catch (e) { msg = e.message; }
  assert(/No object was found/.test(msg), 'empty masks give a clear error');
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll 360° reconstruction checks passed');
process.exit(failed ? 1 : 0);
