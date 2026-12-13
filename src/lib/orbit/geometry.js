// 360° object reconstruction from a ring of photos (pure JS: runs in a Web Worker and in Node tests).
//
// Pipeline (see reconstructObject at the bottom):
//   1. Camera model      every view is a pinhole camera on a sphere around the object, looking at its centre.
//                        Pose = yaw / pitch / roll (from the gyroscope, or evenly spaced for imports),
//                        distance scale and a principal-point shift (object not perfectly centred).
//   2. Pose solve        for imports the walking direction, camera height and covered arc are unknown;
//                        every combination is carved at low resolution and the one whose visual hull
//                        agrees best with all silhouettes wins.
//   3. Pose refinement   coordinate descent per view, maximising the IoU between that view's silhouette and
//                        the hull carved from all *other* views (leave-one-out silhouette consistency).
//   4. Visual hull       shape-from-silhouette voxel carving with a small vote tolerance for bad masks,
//                        then a flat-base cut (cameras above the object never see under it).
//   5. Depth carving     monocular depth (Depth Anything) is aligned per view to the hull and used to carve
//                        concavities that silhouettes cannot see (inside of a bowl, gaps between legs).
//   6. Surface           occupancy → smoothed scalar field → Surface Nets → Taubin smoothing.
//   7. Colour            per-vertex colour blended from the views that see the vertex best (z-buffer visibility).

const DEG = Math.PI / 180;

// ---------------------------------------------------------------- camera model

/** Camera axes (world, Y up, -Z = yaw 0) from yaw / pitch / roll in degrees. Returns [right, down, forward]. */
export function axesFromAngles(yawDeg, pitchDeg, rollDeg = 0) {
  const t = yawDeg * DEG, p = pitchDeg * DEG, r = rollDeg * DEG;
  const f = [Math.sin(t) * Math.cos(p), Math.sin(p), -Math.cos(t) * Math.cos(p)];
  // right without roll = normalize(f × up)
  let r0 = [-f[2], 0, f[0]];
  const n = Math.hypot(r0[0], r0[2]) || 1;
  r0 = [r0[0] / n, 0, r0[2] / n];
  const d0 = cross(f, r0);
  const right = [r0[0] * Math.cos(r) + d0[0] * Math.sin(r), r0[1] * Math.cos(r) + d0[1] * Math.sin(r), r0[2] * Math.cos(r) + d0[2] * Math.sin(r)];
  return [right, cross(f, right), f];
}

/** Inverse of axesFromAngles: yaw / pitch / roll (degrees) from camera right and forward vectors. */
export function anglesFromAxes(right, forward) {
  const pitch = Math.asin(Math.max(-1, Math.min(1, forward[1]))) / DEG;
  const yaw = Math.atan2(forward[0], -forward[2]) / DEG;
  let r0 = [-forward[2], 0, forward[0]];
  const n = Math.hypot(r0[0], r0[2]) || 1;
  r0 = [r0[0] / n, 0, r0[2] / n];
  const c = cross(r0, right);
  const roll = Math.atan2(dot(c, forward), dot(r0, right)) / DEG;
  return { yaw, pitch, roll };
}

/**
 * Camera axes in the reconstruction frame from DeviceOrientation angles (degrees) and the screen angle.
 * The rear camera looks along the device's -Z axis; the image's right/up follow the screen.
 */
export function axesFromDeviceOrientation(alpha, beta, gamma, screenAngle = 0) {
  const a = alpha * DEG, b = beta * DEG, g = gamma * DEG;
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
  // R = Rz(alpha) · Rx(beta) · Ry(gamma)  (device → East-North-Up), W3C DeviceOrientation spec
  const R = [
    ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg,
    sa * cg + ca * sb * sg, ca * cb, sa * sg - ca * sb * cg,
    -cb * sg, sb, cb * cg,
  ];
  const mul = (v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
  const enuToWorld = (v) => [v[0], v[2], -v[1]]; // (east, north, up) → (x, y up, z south)
  const s = screenAngle * DEG;
  const right = enuToWorld(mul([Math.cos(s), -Math.sin(s), 0]));
  const up = enuToWorld(mul([Math.sin(s), Math.cos(s), 0]));
  const forward = enuToWorld(mul([0, 0, -1]));
  return [right, [-up[0], -up[1], -up[2]], forward];
}

function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

/** Focal length in pixels for a horizontal-or-vertical field of view measured across the long side. */
export const focalFor = (width, height, fovDeg) => Math.max(width, height) / (2 * Math.tan((fovDeg * DEG) / 2));

/**
 * Builds a camera. pose = { yaw, pitch, roll, scale, du, dv } (degrees, distance multiplier, pixels).
 * Projection: xc = R (X − C); u = f·xc/zc + cx; v = f·yc/zc + cy.
 */
export function makeCamera(pose, { width, height, fovDeg, distance }, s = 1) {
  const [r, d, f] = axesFromAngles(pose.yaw, pose.pitch, pose.roll || 0);
  const dist = distance * (pose.scale || 1);
  const focal = focalFor(width, height, fovDeg);
  return {
    R: [r[0], r[1], r[2], d[0], d[1], d[2], f[0], f[1], f[2]],
    C: [-f[0] * dist, -f[1] * dist, -f[2] * dist],
    f: focal * s,
    cx: ((width - 1) / 2 + (pose.du || 0) + 0.5) * s - 0.5,
    cy: ((height - 1) / 2 + (pose.dv || 0) + 0.5) * s - 0.5,
    W: Math.max(1, Math.round(width * s)), H: Math.max(1, Math.round(height * s)),
    dist,
  };
}

// ---------------------------------------------------------------- masks

/** Binary mask from an alpha / probability map (0–255), keeping the largest blob (the object). */
export function cleanMask(alpha, W, H, threshold = 128) {
  const m = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) m[i] = alpha[i] >= threshold ? 1 : 0;
  // largest 4-connected component, with a bonus for being near the image centre
  const lab = new Int32Array(W * H);
  const q = new Int32Array(W * H);
  let best = 0, bestScore = 0, n = 0;
  const sizes = new Map();
  for (let s = 0; s < W * H; s++) {
    if (!m[s] || lab[s]) continue;
    n++;
    let head = 0, tail = 0, size = 0, sx = 0, sy = 0;
    q[tail++] = s; lab[s] = n;
    while (head < tail) {
      const p = q[head++]; size++;
      const x = p % W, y = (p / W) | 0;
      sx += x; sy += y;
      if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = n; q[tail++] = p - 1; }
      if (x < W - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = n; q[tail++] = p + 1; }
      if (y > 0 && m[p - W] && !lab[p - W]) { lab[p - W] = n; q[tail++] = p - W; }
      if (y < H - 1 && m[p + W] && !lab[p + W]) { lab[p + W] = n; q[tail++] = p + W; }
    }
    sizes.set(n, size);
    const dx = sx / size / W - 0.5, dy = sy / size / H - 0.5;
    const score = size * (1.2 - Math.min(1, Math.hypot(dx, dy) * 2));
    if (score > bestScore) { bestScore = score; best = n; }
  }
  // Keep the main blob plus any other large piece (a bicycle wheel the model separated from the frame);
  // small specks are background noise.
  const keep = new Uint8Array(n + 1);
  keep[best] = 1;
  for (const [id, size] of sizes) if (size >= sizes.get(best) * 0.2) keep[id] = 1;
  for (let i = 0; i < W * H; i++) m[i] = keep[lab[i]];
  return m;
}

/** Square dilation (r > 0) or erosion (r < 0) of a binary mask. Separable, O(W·H·r). */
export function morph(mask, W, H, r) {
  if (!r) return mask;
  const grow = r > 0, k = Math.abs(r);
  const tmp = new Uint8Array(W * H), out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = grow ? 0 : 1;
    for (let d = -k; d <= k; d++) {
      const xx = x + d;
      const s = xx < 0 || xx >= W ? 0 : mask[y * W + xx];
      if (grow ? s : !s) { v = grow ? 1 : 0; break; }
    }
    tmp[y * W + x] = v;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = grow ? 0 : 1;
    for (let d = -k; d <= k; d++) {
      const yy = y + d;
      const s = yy < 0 || yy >= H ? 0 : tmp[yy * W + x];
      if (grow ? s : !s) { v = grow ? 1 : 0; break; }
    }
    out[y * W + x] = v;
  }
  return out;
}

/** Box-downsampled mask (majority) at scale s. */
export function downsampleMask(mask, W, H, s) {
  const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.floor(y / s), y1 = Math.min(H, Math.max(y0 + 1, Math.floor((y + 1) / s)));
    for (let x = 0; x < w; x++) {
      const x0 = Math.floor(x / s), x1 = Math.min(W, Math.max(x0 + 1, Math.floor((x + 1) / s)));
      let on = 0, all = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { on += mask[yy * W + xx]; all++; }
      out[y * w + x] = on * 2 >= all ? 1 : 0;
    }
  }
  return { mask: out, w, h };
}

// ---------------------------------------------------------------- voxel grid

export function makeGrid(min, max, longCells) {
  const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const voxel = Math.max(ext[0], ext[1], ext[2]) / longCells;
  const nx = Math.max(1, Math.ceil(ext[0] / voxel)), ny = Math.max(1, Math.ceil(ext[1] / voxel)), nz = Math.max(1, Math.ceil(ext[2] / voxel));
  return { min: [...min], voxel, nx, ny, nz, n: nx * ny * nz };
}

/** Smallest number of cameras that must see a voxel inside their frame before it can be solid. */
export const minSeenFor = (n) => Math.max(3, Math.ceil(n * 0.4));

/**
 * For one camera, classifies every voxel: 1 = projects onto the silhouette, 0 = projects onto the
 * background, 2 = not seen (outside the frame or behind the camera).
 */
export function insideBits(cam, mask, grid, out = new Uint8Array(grid.n)) {
  const { R, C, f, cx, cy, W, H } = cam;
  const { min, voxel, nx, ny, nz } = grid;
  let i = 0;
  for (let k = 0; k < nz; k++) {
    const z = min[2] + (k + 0.5) * voxel - C[2];
    for (let j = 0; j < ny; j++) {
      const y = min[1] + (j + 0.5) * voxel - C[1];
      const ax = R[1] * y + R[2] * z, ay = R[4] * y + R[5] * z, az = R[7] * y + R[8] * z;
      for (let ii = 0; ii < nx; ii++, i++) {
        const x = min[0] + (ii + 0.5) * voxel - C[0];
        const zc = R[6] * x + az;
        if (zc <= 1e-6) { out[i] = 2; continue; }
        const u = Math.round((f * (R[0] * x + ax)) / zc + cx), v = Math.round((f * (R[3] * x + ay)) / zc + cy);
        out[i] = u < 0 || v < 0 || u >= W || v >= H ? 2 : mask[v * W + u];
      }
    }
  }
  return out;
}

/**
 * Shape-from-silhouette: a voxel survives if at most `tol` cameras see it outside their silhouette and
 * enough cameras actually see it (a voxel outside most frames cannot be confirmed, so it is not solid).
 */
export function carveHull(cams, masks, grid, tol, active = null) {
  const { min, voxel, nx, ny, nz } = grid;
  const occ = new Uint8Array(grid.n);
  const list = cams.map((c, i) => i).filter((i) => !active || active[i]);
  const minSeen = minSeenFor(list.length);
  let i = 0;
  for (let k = 0; k < nz; k++) {
    const pz = min[2] + (k + 0.5) * voxel;
    for (let j = 0; j < ny; j++) {
      const py = min[1] + (j + 0.5) * voxel;
      for (let ii = 0; ii < nx; ii++, i++) {
        const px = min[0] + (ii + 0.5) * voxel;
        let miss = 0, seen = 0;
        for (let t = 0; t < list.length; t++) {
          const cam = cams[list[t]];
          const { R, C } = cam;
          const x = px - C[0], y = py - C[1], z = pz - C[2];
          const zc = R[6] * x + R[7] * y + R[8] * z;
          if (zc <= 1e-6) continue;
          const u = Math.round((cam.f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cam.cx);
          const v = Math.round((cam.f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cam.cy);
          if (u < 0 || v < 0 || u >= cam.W || v >= cam.H) continue;
          seen++;
          if (!masks[list[t]][v * cam.W + u] && ++miss > tol) break;
        }
        occ[i] = miss <= tol && seen >= minSeen ? 1 : 0;
      }
    }
  }
  return occ;
}

/** Indices of occupied voxels that touch empty space (6-neighbourhood) or the grid border. */
export function surfaceVoxels(occ, grid) {
  const { nx, ny, nz } = grid;
  const sxy = nx * ny;
  const out = [];
  let i = 0;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let ii = 0; ii < nx; ii++, i++) {
    if (!occ[i]) continue;
    if (ii === 0 || j === 0 || k === 0 || ii === nx - 1 || j === ny - 1 || k === nz - 1 ||
      !occ[i - 1] || !occ[i + 1] || !occ[i - nx] || !occ[i + nx] || !occ[i - sxy] || !occ[i + sxy]) out.push(i);
  }
  return Int32Array.from(out);
}

/** Keeps the largest 6-connected occupied component. Returns the number of removed voxels. */
export function keepLargestComponent(occ, grid) {
  const { nx, ny, nz, n } = grid;
  const sxy = nx * ny;
  const lab = new Int32Array(n);
  const q = new Int32Array(n);
  let best = 0, bestSize = 0, cur = 0;
  for (let s = 0; s < n; s++) {
    if (!occ[s] || lab[s]) continue;
    cur++;
    let head = 0, tail = 0;
    q[tail++] = s; lab[s] = cur;
    while (head < tail) {
      const p = q[head++];
      const x = p % nx, y = ((p / nx) | 0) % ny, z = (p / sxy) | 0;
      if (x > 0 && occ[p - 1] && !lab[p - 1]) { lab[p - 1] = cur; q[tail++] = p - 1; }
      if (x < nx - 1 && occ[p + 1] && !lab[p + 1]) { lab[p + 1] = cur; q[tail++] = p + 1; }
      if (y > 0 && occ[p - nx] && !lab[p - nx]) { lab[p - nx] = cur; q[tail++] = p - nx; }
      if (y < ny - 1 && occ[p + nx] && !lab[p + nx]) { lab[p + nx] = cur; q[tail++] = p + nx; }
      if (z > 0 && occ[p - sxy] && !lab[p - sxy]) { lab[p - sxy] = cur; q[tail++] = p - sxy; }
      if (z < nz - 1 && occ[p + sxy] && !lab[p + sxy]) { lab[p + sxy] = cur; q[tail++] = p + sxy; }
    }
    if (tail > bestSize) { bestSize = tail; best = cur; }
  }
  let removed = 0;
  for (let i = 0; i < n; i++) if (occ[i] && lab[i] !== best) { occ[i] = 0; removed++; }
  return removed;
}

/** Fills empty voxels that cannot be reached from the grid border (closed internal cavities). */
export function fillCavities(occ, grid) {
  const { nx, ny, nz, n } = grid;
  const sxy = nx * ny;
  const seen = new Uint8Array(n);
  const q = new Int32Array(n);
  let tail = 0, head = 0;
  const push = (p) => { if (!occ[p] && !seen[p]) { seen[p] = 1; q[tail++] = p; } };
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (i === 0 || j === 0 || k === 0 || i === nx - 1 || j === ny - 1 || k === nz - 1) push(i + nx * j + sxy * k);
  }
  while (head < tail) {
    const p = q[head++];
    const x = p % nx, y = ((p / nx) | 0) % ny, z = (p / sxy) | 0;
    if (x > 0) push(p - 1); if (x < nx - 1) push(p + 1);
    if (y > 0) push(p - nx); if (y < ny - 1) push(p + nx);
    if (z > 0) push(p - sxy); if (z < nz - 1) push(p + sxy);
  }
  let filled = 0;
  for (let i = 0; i < n; i++) if (!occ[i] && !seen[i]) { occ[i] = 1; filled++; }
  return filled;
}

/** Bounding box (world) of occupied voxels, or null. */
export function occupiedBounds(occ, grid) {
  const { min, voxel, nx, ny, nz } = grid;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  let i = 0, any = false;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let ii = 0; ii < nx; ii++, i++) {
    if (!occ[i]) continue;
    any = true;
    if (ii < lo[0]) lo[0] = ii; if (ii > hi[0]) hi[0] = ii;
    if (j < lo[1]) lo[1] = j; if (j > hi[1]) hi[1] = j;
    if (k < lo[2]) lo[2] = k; if (k > hi[2]) hi[2] = k;
  }
  if (!any) return null;
  return {
    min: lo.map((v, a) => min[a] + v * voxel),
    max: hi.map((v, a) => min[a] + (v + 1) * voxel),
  };
}

const countOnes = (a) => { let c = 0; for (let i = 0; i < a.length; i++) c += a[i]; return c; };

// ---------------------------------------------------------------- silhouette consistency

/**
 * In-place separable square dilation (grow) or erosion of a 0/1 image inside the region [x0,x1]×[y0,y1]
 * (pixels outside the region count as 0), using tmp as scratch.
 */
function morphInPlace(img, tmp, W, x0, y0, x1, y1, r, grow) {
  for (let y = y0; y <= y1; y++) {
    const row = y * W;
    for (let x = x0; x <= x1; x++) {
      let v;
      if (grow) {
        v = 0;
        const a = Math.max(x0, x - r), b = Math.min(x1, x + r);
        for (let q = a; q <= b; q++) if (img[row + q]) { v = 1; break; }
      } else if (x - r < x0 || x + r > x1) v = 0;
      else {
        v = 1;
        for (let q = x - r; q <= x + r; q++) if (!img[row + q]) { v = 0; break; }
      }
      tmp[row + x] = v;
    }
  }
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      let v;
      if (grow) {
        v = 0;
        const a = Math.max(y0, y - r), b = Math.min(y1, y + r);
        for (let q = a; q <= b; q++) if (tmp[q * W + x]) { v = 1; break; }
      } else if (y - r < y0 || y + r > y1) v = 0;
      else {
        v = 1;
        for (let q = y - r; q <= y + r; q++) if (!tmp[q * W + x]) { v = 0; break; }
      }
      img[y * W + x] = v;
    }
  }
}

const boxCache = new WeakMap();
/** Bounding box [x0, y0, x1, y1] of a 0/1 image (cached per array), or null when empty. */
function maskBox(m, W, H) {
  if (boxCache.has(m)) return boxCache.get(m);
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (m[y * W + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const box = x1 < 0 ? null : [x0, y0, x1, y1];
  boxCache.set(m, box);
  return box;
}

/**
 * IoU between a low-res silhouette and the projection of a set of voxels. Voxel centres are splatted as
 * single pixels and the gaps closed with a morphological closing, so the projected outline is not inflated
 * (an inflated outline would bias the pose refinement towards shrinking every view). Work is limited to the
 * bounding box of the silhouette and the projection.
 */
function projectionIoU(cam, low, voxList, grid, scratch, tmp) {
  const { R, C, f, cx, cy, W, H } = cam;
  const { min, voxel, nx, ny } = grid;
  const sxy = nx * ny;
  const lb = maskBox(low, W, H) || [W, H, -1, -1];
  let bx0 = lb[0], by0 = lb[1], bx1 = lb[2], by1 = lb[3];
  for (let t = 0; t < voxList.length; t++) {
    const p = voxList[t];
    const ii = p % nx, j = ((p / nx) | 0) % ny, k = (p / sxy) | 0;
    const x = min[0] + (ii + 0.5) * voxel - C[0], y = min[1] + (j + 0.5) * voxel - C[1], z = min[2] + (k + 0.5) * voxel - C[2];
    const zc = R[6] * x + R[7] * y + R[8] * z;
    if (zc <= 1e-6) continue;
    const u = Math.round((f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cx), v = Math.round((f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cy);
    if (u < 0 || v < 0 || u >= W || v >= H) continue;
    const q = v * W + u;
    scratch[q] = 1;
    if (u < bx0) bx0 = u; if (u > bx1) bx1 = u; if (v < by0) by0 = v; if (v > by1) by1 = v;
  }
  if (bx1 < 0) return 0;
  const r = Math.min(3, Math.max(1, Math.ceil((f * voxel) / cam.dist)));
  const x0 = Math.max(0, bx0 - 2 * r - 1), y0 = Math.max(0, by0 - 2 * r - 1);
  const x1 = Math.min(W - 1, bx1 + 2 * r + 1), y1 = Math.min(H - 1, by1 + 2 * r + 1);
  const t2 = tmp || new Uint8Array(W * H);
  morphInPlace(scratch, t2, W, x0, y0, x1, y1, r, true);
  morphInPlace(scratch, t2, W, x0, y0, x1, y1, r, false);
  let inter = 0, uni = 0;
  for (let y = y0; y <= y1; y++) {
    const row = y * W;
    for (let x = x0; x <= x1; x++) {
      const a = scratch[row + x], b = low[row + x];
      inter += a & b; uni += a | b;
      scratch[row + x] = 0; // leave the scratch buffer clean for the next call
    }
  }
  return uni ? inter / uni : 0;
}

/** Mean silhouette IoU of a hull over all active views (used to compare pose hypotheses). */
function hullAgreement(cams, lows, grid, occ, active) {
  const surf = surfaceVoxels(occ, grid);
  if (!surf.length) return { mean: 0, perView: cams.map(() => 0) };
  const perView = cams.map((cam, i) => projectionIoU(cam, lows[i], surf, grid, new Uint8Array(cam.W * cam.H)));
  const act = perView.filter((_, i) => !active || active[i]);
  return { mean: act.reduce((a, b) => a + b, 0) / Math.max(1, act.length), perView };
}

// ---------------------------------------------------------------- reconstruction

/**
 * @param {object} input
 * @param {Array<{width,height,rgba:Uint8ClampedArray,mask:Uint8Array,depth?:Float32Array,pose?:{yaw,pitch,roll}}>} input.views
 * @param {object} o
 * @param {number} o.fovDeg            field of view across the long side of the image
 * @param {number} o.distance          camera-to-object-centre distance in metres (sets the scale)
 * @param {'sensor'|'even'} o.poseSource
 * @param {number[]} [o.arcs]          candidate covered arcs (degrees) for evenly spaced views
 * @param {number[]} [o.pitches]       candidate camera pitches for evenly spaced views
 * @param {number} [o.resolution=128]  voxels along the longest side of the object
 * @param {boolean} [o.depthCarve=true]
 * @param {(views:object[]) => Promise<void>} [o.loadDepth]  fills views[i].depth on demand (called only
 *                                     once the hull exists, so a failed capture skips the slow depth step)
 * @param {boolean} [o.refinePoses=true]
 * @param {(stage:string, progress:number, message?:string)=>void} [stage]
 */
export async function reconstructObject({ views }, o, stage = () => {}) {
  const N = views.length;
  if (N < 6) throw new Error('At least 6 views are needed for a 360° model.');
  const W = views[0].width, H = views[0].height;
  const camBase = { width: W, height: H, fovDeg: o.fovDeg || 69, distance: o.distance || 0.6 };
  const tol = N >= 10 ? Math.max(1, Math.floor(N / 12)) : 0;
  const longSide = Math.max(W, H);
  const info = { views: N, tolerance: tol };

  // Masks: dilated for carving (tolerates small pose errors), eroded for colour / depth sampling.
  const dilR = Math.max(1, Math.round(longSide * 0.002));
  const masksDil = views.map((v) => morph(v.mask, W, H, dilR));
  const masksEro = views.map((v) => morph(v.mask, W, H, -Math.max(1, Math.round(longSide * 0.006))));
  const lowS = Math.min(1, 160 / longSide);
  const lows = views.map((v) => downsampleMask(v.mask, W, H, lowS).mask);
  const lowsDil = masksDil.map((m) => downsampleMask(m, W, H, lowS).mask);

  // ---- Bounding box from the angular size of the silhouettes
  const f0 = focalFor(W, H, camBase.fovDeg);
  let maxTan = 0;
  for (const v of views) {
    for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) {
      if (!v.mask[y * W + x]) continue;
      const t = Math.hypot(x - (W - 1) / 2, y - (H - 1) / 2) / f0;
      if (t > maxTan) maxTan = t;
    }
  }
  if (!maxTan) throw new Error('No object was found in the photos. Make sure the object is in the centre of every photo.');
  const R0 = Math.min(camBase.distance * 0.85, camBase.distance * Math.sin(Math.atan(maxTan)) * 1.25);
  let box = { min: [-R0, -R0, -R0], max: [R0, R0, R0] };

  // ---- Re-aim every view at its object. A hand-held camera rarely keeps the object exactly in the
  // centre, so the principal point is shifted to the centre of the cut-out: the object's centre then
  // projects to the same spot in every view, which is what the orbit model assumes.
  const aim = views.map((v) => {
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y += 2) for (let x = 0; x < W; x += 2) if (v.mask[y * W + x]) {
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (x1 < 0) return { du: 0, dv: 0 };
    // Only the part beyond a dead zone: a lopsided object (a mug's handle) shifts its box centre a little
    // as it turns, which is not the same as the camera aiming elsewhere.
    const dz = longSide * 0.05;
    const soft = (d) => Math.sign(d) * Math.max(0, Math.abs(d) - dz);
    return { du: soft((x0 + x1) / 2 - (W - 1) / 2), dv: soft((y0 + y1) / 2 - (H - 1) / 2) };
  });
  // Coarse-to-fine silhouettes: thickened outlines overlap even when the first pose guess is poor or the
  // object is thin (chair legs, bicycle tubes), which gives the pose search something to climb.
  const lowLong = Math.round(longSide * lowS);
  const lowW = Math.max(1, Math.round(W * lowS)), lowH = Math.max(1, Math.round(H * lowS));
  const LEVELS = [Math.round(lowLong * 0.05), Math.round(lowLong * 0.022), 0];
  const lowsAt = LEVELS.map((r) => (r ? lows.map((m) => morph(m, lowW, lowH, r)) : lows));
  const tolAt = [Math.max(tol, Math.floor(N / 5)), Math.max(tol, Math.floor(N / 8)), tol];

  /** Mean silhouette agreement of a pose set at one level (used to compare hypotheses). */
  const agreementOf = (ps, level, cells = 32) => {
    const grid = makeGrid(box.min, box.max, cells);
    const cams = ps.map((p) => makeCamera(p, camBase, lowS));
    const occ = carveHull(cams, lowsAt[level], grid, tolAt[level]);
    keepLargestComponent(occ, grid);
    return hullAgreement(cams, lowsAt[level], grid, occ).mean;
  };
  /**
   * Picks the best hypothesis. Sharp silhouettes discriminate best (a mirrored world looks almost as
   * consistent once outlines are thickened), and re-aiming each view at its cut-out also hides the cue
   * that tells the walking direction apart, so the family (direction, height, sensor reading) is chosen
   * from un-aimed scores whenever they carry a signal; re-aimed and thickened variants only decide for
   * off-centre or thin objects whose sharp, un-aimed hulls are empty. `prefer` (index) wins unless
   * another family is clearly better.
   */
  const pickBest = (base, prefer = -1) => {
    const choose = (scored) => {
      let best = scored.reduce((a, b) => (b.score > a.score + 1e-6 ? b : a));
      if (prefer >= 0 && scored[prefer].score >= best.score - 0.05) best = scored[prefer];
      return best;
    };
    for (const level of [2, 1, 0]) {
      for (const variant of ['centred', 'aimed']) {
        const scored = base.map((h) => {
          const ps = variant === 'aimed' ? aimed(h.poses) : centred(h.poses);
          return { ...h, poses: ps, variant, score: agreementOf(ps, level) };
        });
        const best = choose(scored);
        if (best.score < 0.25 && level > 0) continue;
        if (variant === 'centred') {
          // keep the family, but let re-aiming in if it fits it better
          const ps = aimed(best.poses);
          const sa = agreementOf(ps, level);
          return sa > best.score ? { ...best, poses: ps, variant: 'aimed', score: sa, level } : { ...best, level };
        }
        return { ...best, level };
      }
    }
    return null;
  };
  const aimed = (ps) => ps.map((p, i) => ({ ...p, du: aim[i].du, dv: aim[i].dv }));
  const centred = (ps) => ps.map((p) => ({ ...p, du: 0, dv: 0 }));

  // ---- Pose hypotheses
  stage('poses', 0.02, 'Solving camera positions');
  let poses, start;
  if (o.poseSource === 'sensor' && views.every((v) => v.pose)) {
    // Gyroscope poses, cross-checked against the silhouettes: the mirrored readings guard against a
    // browser reporting angles in another convention, and evenly spaced poses against a bad sensor.
    const sensor = views.map((v) => ({ yaw: v.pose.yaw, pitch: v.pose.pitch, roll: v.pose.roll || 0, scale: 1, du: 0, dv: 0 }));
    const mp = sensor.reduce((a, p) => a + p.pitch, 0) / N;
    const order = sensor.map((p, i) => i).sort((a, b) => sensor[a].yaw - sensor[b].yaw);
    const base = [
      { name: 'gyroscope', poses: sensor },
      { name: 'gyroscope (mirrored yaw)', poses: sensor.map((p) => ({ ...p, yaw: -p.yaw, roll: -p.roll })) },
      { name: 'gyroscope (flipped pitch)', poses: sensor.map((p) => ({ ...p, pitch: -p.pitch })) },
    ];
    for (const dir of [1, -1]) {
      const even = new Array(N);
      order.forEach((idx, k) => { even[idx] = { yaw: (dir * k * 360) / N, pitch: mp, roll: 0, scale: 1, du: 0, dv: 0 }; });
      base.push({ name: 'evenly spaced', poses: even });
    }
    const best = pickBest(base, 0);
    start = best;
    stage('poses', 0.2);
    poses = best.poses;
    info.poseSource = best.name === 'gyroscope' ? 'gyroscope' : 'gyroscope-checked';
    info.poseCheck = { chosen: best.name, agreement: +best.score.toFixed(3), level: best.level, variant: best.variant };
  } else {
    const arcs = o.arcs || [360];
    const pitches = o.pitches || [-5, -18, -30, -45, -60];
    const hyps = [];
    for (const arc of arcs) for (const dir of [1, -1]) for (const pitch of pitches) {
      hyps.push({ arc, dir, pitch, poses: views.map((_, i) => ({ yaw: dir * (i * arc) / N, pitch, roll: 0, scale: 1, du: 0, dv: 0 })) });
    }
    const best = pickBest(hyps);
    start = best;
    stage('poses', 0.2);
    poses = best.poses;
    info.poseSource = 'solved';
    info.solved = { arc: best.arc, direction: best.dir > 0 ? 'clockwise' : 'anticlockwise', pitch: best.pitch, agreement: +best.score.toFixed(3) };
  }
  const initial = poses.map((p) => ({ ...p }));

  // ---- Tighten the box around the coarse hull
  const tighten = (ps, cells, level) => {
    const grid = makeGrid(box.min, box.max, cells);
    const cams = ps.map((p) => makeCamera(p, camBase, lowS));
    const occ = carveHull(cams, level == null ? lowsDil : lowsAt[level], grid, level == null ? tol : tolAt[level]);
    keepLargestComponent(occ, grid);
    const b = occupiedBounds(occ, grid);
    if (!b) throw new Error('The views do not agree on any shape. Keep the whole object in every photo and walk all the way around it.');
    const pad = grid.voxel * 3;
    box = {
      min: b.min.map((v, a) => Math.max(box.min[a], v - pad)),
      max: b.max.map((v, a) => Math.min(box.max[a], v + pad)),
    };
  };
  tighten(poses, 40, 0);

  // ---- Pose refinement (leave-one-out silhouette consistency), coarse to fine
  let active = new Uint8Array(N).fill(1);
  if (o.refinePoses !== false) {
    const grid = makeGrid(box.min, box.max, 48);
    const camsOf = (ps) => ps.map((p) => makeCamera(p, camBase, lowS));
    let cams = camsOf(poses);
    // counts[v]: cameras that do not see v on the background; seen[v]: cameras that see v in frame
    let bits, counts, seen, level = 0;
    const rebuild = () => {
      cams = camsOf(poses);
      bits = cams.map((c, i) => insideBits(c, lowsAt[level][i], grid));
      counts = new Uint8Array(grid.n); seen = new Uint8Array(grid.n);
      for (const b of bits) for (let v = 0; v < grid.n; v++) { counts[v] += b[v] ? 1 : 0; seen[v] += b[v] === 2 ? 0 : 1; }
    };
    const minAll = minSeenFor(N), minWO = minSeenFor(N - 1);
    const leaveOut = (i, t, out) => {
      const b = bits[i];
      for (let v = 0; v < grid.n; v++) {
        out[v] = counts[v] - (b[v] ? 1 : 0) >= N - 1 - t && seen[v] - (b[v] === 2 ? 0 : 1) >= minWO ? 1 : 0;
      }
      return out;
    };
    rebuild();
    const tmpLow = new Uint8Array(cams[0].W * cams[0].H);
    const occWO = new Uint8Array(grid.n);
    const hullOf = (t) => counts.map((c, v) => (c >= N - t && seen[v] >= minAll ? 1 : 0));
    const before = hullAgreement(cams, lows, grid, hullOf(tol)).mean;
    const keys = ['yaw', 'pitch', 'roll', 'du', 'dv', 'scale'];
    const limits = { yaw: 25, pitch: 15, roll: 10, du: longSide * 0.15, dv: longSide * 0.15, scale: 0.35 };
    // [level, step multiplier]. Thickened silhouettes look bigger than the object, so the distance
    // scale is only tuned on the sharp ones (level 2); coarse levels fix direction and framing.
    // Coarse levels are only needed when the sharp silhouettes did not already agree (thin or off-centre
    // objects); for compact, well-framed objects they cost a little accuracy.
    const SCHEDULE = start.level === 2 && start.score >= 0.6
      ? [[2, 1], [2, 0.5], [2, 0.25]]
      : [[0, 2], [0, 1], [1, 1], [2, 1], [2, 0.5], [2, 0.25]];
    const baseSteps = { yaw: 3, pitch: 2, roll: 1.5, du: longSide * 0.012, dv: longSide * 0.012, scale: 0.03 };
    SCHEDULE.forEach(([lv, mult], round) => {
      if (lv !== level) { level = lv; rebuild(); }
      const t = tolAt[level];
      for (let i = 0; i < N; i++) {
        const surf = surfaceVoxels(leaveOut(i, t, occWO), grid);
        if (!surf.length) continue;
        const scratch = new Uint8Array(cams[i].W * cams[i].H);
        const score = (p) => projectionIoU(makeCamera(p, camBase, lowS), lowsAt[level][i], surf, grid, scratch, tmpLow);
        let cur = poses[i], best = score(cur);
        for (const key of keys) {
          if (key === 'scale' && level < 2) continue;
          const step = baseSteps[key] * mult;
          for (const sign of [1, -1]) {
            for (let rep = 0; rep < 4; rep++) {
              const cand = { ...cur, [key]: cur[key] + sign * step };
              const base = key === 'scale' ? 1 : initial[i][key];
              if (Math.abs(cand[key] - base) > limits[key]) break;
              const sc = score(cand);
              if (sc > best + 1e-4) { best = sc; cur = cand; } else break;
            }
          }
        }
        if (cur !== poses[i]) {
          poses[i] = cur;
          cams[i] = makeCamera(cur, camBase, lowS);
          const nb = insideBits(cams[i], lowsAt[level][i], grid), ob = bits[i];
          for (let v = 0; v < grid.n; v++) {
            counts[v] += (nb[v] ? 1 : 0) - (ob[v] ? 1 : 0);
            seen[v] += (nb[v] === 2 ? 0 : 1) - (ob[v] === 2 ? 0 : 1);
          }
          bits[i] = nb;
        }
        stage('poses', 0.2 + 0.75 * ((round * N + i + 1) / (SCHEDULE.length * N)), `Refining camera ${i + 1} of ${N}`);
      }
      // A common distance scale is a gauge freedom (scaling every distance scales the object without
      // changing any projection), so keep the mean at 1: the user's distance sets the size.
      const ms = poses.reduce((a, p) => a + p.scale, 0) / N;
      poses = poses.map((p) => ({ ...p, scale: p.scale / ms }));
      rebuild();
    });
    // Views that still disagree strongly with the rest (bad background removal) are left out.
    const perView = cams.map((c, i) => {
      return projectionIoU(c, lowsAt[level][i], surfaceVoxels(leaveOut(i, tolAt[level], occWO), grid), grid, new Uint8Array(c.W * c.H), tmpLow);
    });
    const sorted = [...perView].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    perView.forEach((sc, i) => { if (sc < Math.min(0.55, median - 0.2)) active[i] = 0; });
    if (countOnes(active) < 6) active.fill(1);
    const after = hullAgreement(cams, lows, grid, hullOf(tol), active).mean;
    info.refinement = { before: +before.toFixed(3), after: +after.toFixed(3) };
    info.ignoredViews = [...active].map((a, i) => (a ? -1 : i)).filter((i) => i >= 0);
    tighten(poses, 48, null);
  }
  stage('poses', 1, info.refinement ? `Silhouette agreement ${(info.refinement.before * 100).toFixed(0)}% → ${(info.refinement.after * 100).toFixed(0)}%` : 'Poses ready');

  // ---- Visual hull at full resolution
  stage('carve', 0.05, 'Carving the visual hull');
  const res = o.resolution || 128;
  const grid = makeGrid(box.min, box.max, res);
  const cams = poses.map((p) => makeCamera(p, camBase, 1));
  // Views already identified as bad are excluded, so they no longer need the vote tolerance.
  const activeTol = Math.max(0, Math.min(tol - (N - countOnes(active)), countOnes(active) - 6));
  const occ = carveHull(cams, masksDil, grid, activeTol, active);
  keepLargestComponent(occ, grid);
  fillCavities(occ, grid);
  if (o.flatBase !== false) {
    const cut = cutBelowBase(occ, grid, cams, views.map((v) => v.mask), active);
    info.base = cut;
    if (cut.removed) keepLargestComponent(occ, grid);
  }
  const hullVoxels = countOnes(occ);
  if (hullVoxels < 50) throw new Error('The photos did not agree on a solid shape. Keep the whole object in every photo at about the same distance, walk all the way around it, and use a plain background.');
  info.grid = [grid.nx, grid.ny, grid.nz];
  info.voxel = +grid.voxel.toFixed(5);
  stage('carve', 1, `${hullVoxels.toLocaleString()} voxels at ${(grid.voxel * 1000).toFixed(1)} mm`);

  // ---- Depth carving (concavities)
  if (o.depthCarve !== false && o.loadDepth) await o.loadDepth(views);
  if (o.depthCarve !== false && views.some((v) => v.depth)) {
    stage('refine', 0.05, 'Aligning depth maps to the hull');
    const backup = occ.slice();
    const removed = depthCarve(cams, views, masksEro, grid, occ, active, (p) => stage('refine', 0.05 + p * 0.9));
    keepLargestComponent(occ, grid);
    fillCavities(occ, grid);
    // Depth only refines; if it would remove most of the shape, the depth maps are not trustworthy.
    if (countOnes(occ) < hullVoxels * 0.5) { occ.set(backup); removed.reverted = true; }
    info.depthCarve = removed;
    stage('refine', 1, removed.reverted ? 'Depth maps disagreed with the outlines; kept the outline shape'
      : removed.used ? `${removed.voxels.toLocaleString()} voxels carved using ${removed.used} depth maps` : 'Depth maps did not match the hull; skipped');
  } else stage('refine', 1, 'Off');

  // ---- Surface
  stage('surface', 0.1, 'Extracting the surface');
  const mesh = occupancyToMesh(occ, grid, o.smoothIterations ?? 8);
  if (mesh.positions.length / 3 < 100) {
    throw new Error('The photos did not agree on a solid shape, so no model could be built. Keep the whole object in every photo at about the same distance, walk all the way around it, and use a plain background.');
  }
  stage('surface', 1, `${(mesh.positions.length / 3).toLocaleString()} vertices, ${(mesh.indices.length / 3).toLocaleString()} triangles`);

  // ---- Colour
  stage('color', 0.05, 'Projecting photos onto the surface');
  const colors = colorMesh(mesh, cams, views, masksEro, grid.voxel, active, (p) => stage('color', 0.05 + p * 0.9));
  stage('color', 1, 'Done');

  // ---- Put the object on the ground at the origin (Y up)
  const P = mesh.positions;
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < P.length; i += 3) {
    if (P[i] < x0) x0 = P[i]; if (P[i] > x1) x1 = P[i];
    if (P[i + 1] < y0) y0 = P[i + 1]; if (P[i + 1] > y1) y1 = P[i + 1];
    if (P[i + 2] < z0) z0 = P[i + 2]; if (P[i + 2] > z1) z1 = P[i + 2];
  }
  const off = [-(x0 + x1) / 2, -y0, -(z0 + z1) / 2];
  for (let i = 0; i < P.length; i += 3) { P[i] += off[0]; P[i + 1] += off[1]; P[i + 2] += off[2]; }
  const cameras = cams.map((c, i) => ({ position: [c.C[0] + off[0], c.C[1] + off[1], c.C[2] + off[2]], forward: [c.R[6], c.R[7], c.R[8]], used: !!active[i] }));
  info.size = { x: +(x1 - x0).toFixed(4), y: +(y1 - y0).toFixed(4), z: +(z1 - z0).toFixed(4) };
  info.poses = poses.map((p) => ({ yaw: +p.yaw.toFixed(2), pitch: +p.pitch.toFixed(2), roll: +p.roll.toFixed(2), scale: +p.scale.toFixed(3), du: +p.du.toFixed(1), dv: +p.dv.toFixed(1) }));

  return { positions: P, normals: mesh.normals, indices: mesh.indices, colors, cameras, info, occupancy: { occ, grid, offset: off } };
}

// ---------------------------------------------------------------- flat base

/**
 * Cameras above an object never see under it, so the visual hull keeps a cone-shaped "keel" below the
 * base. For an object standing on a table, the lowest silhouette point in each view is where the object
 * touches the table: a ray through it meets the hull at base height. Everything below the median base
 * height over all views is removed.
 */
export function cutBelowBase(occ, grid, cams, masks, active) {
  const heights = [];
  const { min, voxel, nx, ny, nz } = grid;
  const diag = voxel * Math.hypot(nx, ny, nz);
  for (let i = 0; i < cams.length; i++) {
    if (!active[i]) continue;
    const cam = cams[i], m = masks[i];
    const { W, H } = cam;
    let vmax = -1;
    for (let v = H - 1; v >= 0 && vmax < 0; v--) for (let u = 0; u < W; u++) if (m[v * W + u]) { vmax = v; break; }
    if (vmax < 0 || vmax >= H - 2) continue; // object cut off by the bottom of the frame
    const us = [];
    for (let v = Math.max(0, vmax - 1); v <= vmax; v++) for (let u = 0; u < W; u++) if (m[v * W + u]) us.push(u);
    us.sort((a, b) => a - b);
    const u = us[us.length >> 1];
    const { R, C, f, cx, cy } = cam;
    const x = (u - cx) / f, y = (vmax - cy) / f;
    let d = [R[0] * x + R[3] * y + R[6], R[1] * x + R[4] * y + R[7], R[2] * x + R[5] * y + R[8]];
    const l = Math.hypot(d[0], d[1], d[2]);
    d = d.map((c) => c / l);
    if (d[1] > -0.02) continue; // camera not looking down at the base
    for (let t = Math.max(0, cam.dist - diag); t < cam.dist + diag; t += voxel * 0.5) {
      const p = [C[0] + d[0] * t, C[1] + d[1] * t, C[2] + d[2] * t];
      const ii = Math.floor((p[0] - min[0]) / voxel), j = Math.floor((p[1] - min[1]) / voxel), k = Math.floor((p[2] - min[2]) / voxel);
      if (ii < 0 || j < 0 || k < 0 || ii >= nx || j >= ny || k >= nz) continue;
      if (occ[ii + nx * (j + ny * k)]) { heights.push(p[1]); break; }
    }
  }
  if (heights.length < 3) return { removed: 0, y: null };
  heights.sort((a, b) => a - b);
  const yBase = heights[heights.length >> 1];
  let removed = 0, idx = 0;
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) {
    const below = min[1] + (j + 0.5) * voxel < yBase;
    for (let ii = 0; ii < nx; ii++, idx++) if (below && occ[idx]) { occ[idx] = 0; removed++; }
  }
  return { removed, y: yBase };
}

// ---------------------------------------------------------------- depth carving

/** Splats surface voxels into a per-view z-buffer of the hull (front-most depth). */
export function hullDepth(cam, surf, grid) {
  const { R, C, f, cx, cy, W, H } = cam;
  const { min, voxel, nx, ny } = grid;
  const sxy = nx * ny;
  const zb = new Float32Array(W * H).fill(Infinity);
  for (let t = 0; t < surf.length; t++) {
    const p = surf[t];
    const ii = p % nx, j = ((p / nx) | 0) % ny, k = (p / sxy) | 0;
    const x = min[0] + (ii + 0.5) * voxel - C[0], y = min[1] + (j + 0.5) * voxel - C[1], z = min[2] + (k + 0.5) * voxel - C[2];
    const zc = R[6] * x + R[7] * y + R[8] * z;
    if (zc <= 1e-6) continue;
    const u = Math.round((f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cx), v = Math.round((f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cy);
    const r = Math.max(1, Math.ceil((0.6 * f * voxel) / zc));
    const u0 = Math.max(0, u - r), u1 = Math.min(W - 1, u + r), v0 = Math.max(0, v - r), v1 = Math.min(H - 1, v + r);
    for (let vv = v0; vv <= v1; vv++) for (let uu = u0; uu <= u1; uu++) if (zc < zb[vv * W + uu]) zb[vv * W + uu] = zc;
  }
  return zb;
}

/**
 * Monocular depth is relative inverse depth with unknown scale and shift. Per view we fit
 * 1/z_hull ≈ a·d + b on pixels inside the silhouette (lower-envelope RANSAC), then a voxel that lies
 * clearly *in front of* the observed surface in at least two views is free space and gets carved.
 */
export function depthCarve(cams, views, masksEro, grid, occ, active, progress) {
  const surf = surfaceVoxels(occ, grid);
  const fits = [];
  for (let i = 0; i < cams.length; i++) {
    const d = views[i].depth;
    if (!d || !active[i]) { fits.push(null); continue; }
    const cam = cams[i];
    const zb = hullDepth(cam, surf, grid);
    const xs = [], ys = [];
    const step = Math.max(1, Math.floor(Math.sqrt((cam.W * cam.H) / 6000)));
    for (let y = 0; y < cam.H; y += step) for (let x = 0; x < cam.W; x += step) {
      const p = y * cam.W + x;
      if (!masksEro[i][p] || !Number.isFinite(zb[p]) || !Number.isFinite(d[p])) continue;
      xs.push(d[p]); ys.push(1 / zb[p]);
    }
    fits.push(envelopeLine(xs, ys));
    progress((0.4 * (i + 1)) / cams.length);
  }
  const used = fits.filter(Boolean).length;
  if (used < 2) return { voxels: 0, used };
  const { min, voxel, nx, ny, nz } = grid;
  const free = new Uint8Array(grid.n), surfV = new Uint8Array(grid.n);
  for (let i = 0; i < cams.length; i++) {
    const fit = fits[i];
    if (!fit) continue;
    const cam = cams[i];
    const { R, C, f, cx, cy, W, H } = cam;
    const d = views[i].depth, m = masksEro[i];
    let idx = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let ii = 0; ii < nx; ii++, idx++) {
      if (!occ[idx]) continue;
      const x = min[0] + (ii + 0.5) * voxel - C[0], y = min[1] + (j + 0.5) * voxel - C[1], z = min[2] + (k + 0.5) * voxel - C[2];
      const zc = R[6] * x + R[7] * y + R[8] * z;
      if (zc <= 1e-6) continue;
      const u = Math.round((f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cx), v = Math.round((f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cy);
      if (u < 0 || v < 0 || u >= W || v >= H) continue;
      const p = v * W + u;
      if (!m[p]) continue;
      const inv = fit.a * d[p] + fit.b;
      if (inv <= 1e-6) continue;
      const zo = 1 / inv;
      const margin = Math.max(2 * voxel, 0.025 * zo);
      if (zc < zo - margin) { if (free[idx] < 255) free[idx]++; }
      else if (zc <= zo + margin && surfV[idx] < 255) surfV[idx]++;
    }
    progress(0.4 + (0.6 * (i + 1)) / cams.length);
  }
  let removed = 0;
  for (let i = 0; i < grid.n; i++) if (occ[i] && free[i] >= 2 && free[i] > surfV[i]) { occ[i] = 0; removed++; }
  return { voxels: removed, used };
}

/**
 * Fits 1/z_hull ≈ a·d + b as the *lower envelope* of the (d, 1/z_hull) scatter.
 * The visual hull always contains the object, so the hull is never behind the true surface: every pair
 * lies on or above the true line (hull caps and filled concavities lie above it). RANSAC therefore scores
 * a line by its support (points within ε) and penalises points clearly below it. Returns null if unreliable.
 */
export function envelopeLine(xs, ys) {
  const n = xs.length;
  if (n < 60) return null;
  const sorted = Float64Array.from(ys).sort();
  const eps = 0.012 * sorted[n >> 1];
  let xmin = Infinity, xmax = -Infinity;
  for (const x of xs) { if (x < xmin) xmin = x; if (x > xmax) xmax = x; }
  if (!(xmax > xmin)) return null;
  let seed = 12345;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let best = null;
  for (let it = 0; it < 500; it++) {
    const i = (rnd() * n) | 0, j = (rnd() * n) | 0;
    if (Math.abs(xs[i] - xs[j]) < 0.1 * (xmax - xmin)) continue;
    const a = (ys[j] - ys[i]) / (xs[j] - xs[i]);
    if (!(a > 0)) continue;
    const b = ys[i] - a * xs[i];
    let score = 0;
    for (let k = 0; k < n; k++) {
      const r = ys[k] - (a * xs[k] + b);
      if (r >= -eps && r <= eps) score++;
      else if (r < -eps) score -= 2;
    }
    if (!best || score > best.score) best = { a, b, score };
  }
  if (!best || best.score < 0.15 * n) return null;
  // least-squares polish on the inliers
  let sx = 0, sy = 0, sxx = 0, sxy = 0, m = 0;
  for (let k = 0; k < n; k++) {
    const r = ys[k] - (best.a * xs[k] + best.b);
    if (Math.abs(r) > eps) continue;
    sx += xs[k]; sy += ys[k]; sxx += xs[k] * xs[k]; sxy += xs[k] * ys[k]; m++;
  }
  const den = m * sxx - sx * sx;
  if (m > 20 && Math.abs(den) > 1e-12) {
    const a = (m * sxy - sx * sy) / den;
    if (a > 0) return { a, b: (sy - a * sx) / m, support: best.score / n };
  }
  return { a: best.a, b: best.b, support: best.score / n };
}

// ---------------------------------------------------------------- surface extraction

/** Occupancy → blurred field → Surface Nets → Taubin smoothing → normals. */
export function occupancyToMesh(occ, grid, smoothIterations = 8) {
  const P = 2;
  const nx = grid.nx + 2 * P, ny = grid.ny + 2 * P, nz = grid.nz + 2 * P;
  let field = new Float32Array(nx * ny * nz);
  for (let k = 0; k < grid.nz; k++) for (let j = 0; j < grid.ny; j++) for (let i = 0; i < grid.nx; i++) {
    field[(i + P) + nx * ((j + P) + ny * (k + P))] = occ[i + grid.nx * (j + grid.ny * k)];
  }
  const blurred = blur3(field, nx, ny, nz);
  // The blur only smooths where the surface sits; it must not change what is inside. Clamping keeps
  // every occupied voxel above the iso level and every empty one below, so thin parts (a chair leg,
  // a bicycle tube one voxel wide) are not blurred away.
  for (let i = 0; i < field.length; i++) blurred[i] = field[i] ? Math.max(blurred[i], 0.55) : Math.min(blurred[i], 0.45);
  field = blurred;
  // grid point (i, j, k) of the padded field sits at the centre of voxel (i − P, j − P, k − P)
  const origin = grid.min.map((m) => m + (0.5 - P) * grid.voxel);
  const mesh = surfaceNets(field, nx, ny, nz, 0.5, origin, grid.voxel);
  taubin(mesh.positions, mesh.indices, smoothIterations);
  mesh.normals = vertexNormals(mesh.positions, mesh.indices);
  return mesh;
}

function blur3(src, nx, ny, nz) {
  const a = new Float32Array(src.length), b = new Float32Array(src.length);
  const sxy = nx * ny;
  const pass = (from, to, stride, along, n) => {
    for (let i = 0; i < from.length; i++) {
      const c = along(i);
      const l = c > 0 ? from[i - stride] : from[i], r = c < n - 1 ? from[i + stride] : from[i];
      to[i] = 0.25 * l + 0.5 * from[i] + 0.25 * r;
    }
  };
  pass(src, a, 1, (i) => i % nx, nx);
  pass(a, b, nx, (i) => ((i / nx) | 0) % ny, ny);
  pass(b, a, sxy, (i) => (i / sxy) | 0, nz);
  return a;
}

/** Naive Surface Nets: one vertex per sign-changing cell, one quad per sign-changing grid edge. */
export function surfaceNets(field, nx, ny, nz, iso, origin, voxel) {
  const cx = nx - 1, cy = ny - 1, cz = nz - 1;
  const cellVert = new Int32Array(cx * cy * cz).fill(-1);
  const pos = [];
  const sxy = nx * ny;
  const corner = new Float32Array(8);
  const EDGES = [];
  for (let c = 0; c < 8; c++) for (let b = 0; b < 3; b++) if (!(c & (1 << b))) EDGES.push([c, c | (1 << b), b]);
  for (let k = 0; k < cz; k++) for (let j = 0; j < cy; j++) for (let i = 0; i < cx; i++) {
    let mask = 0;
    for (let c = 0; c < 8; c++) {
      const v = field[(i + (c & 1)) + nx * (j + ((c >> 1) & 1)) + sxy * (k + ((c >> 2) & 1))];
      corner[c] = v;
      if (v > iso) mask |= 1 << c;
    }
    if (mask === 0 || mask === 255) continue;
    let sx = 0, sy = 0, sz = 0, cnt = 0;
    for (const [c0, c1, b] of EDGES) {
      const in0 = (mask >> c0) & 1, in1 = (mask >> c1) & 1;
      if (in0 === in1) continue;
      const t = (iso - corner[c0]) / (corner[c1] - corner[c0]);
      const p = [c0 & 1, (c0 >> 1) & 1, (c0 >> 2) & 1];
      p[b] += t;
      sx += p[0]; sy += p[1]; sz += p[2]; cnt++;
    }
    cellVert[i + cx * (j + cy * k)] = pos.length / 3;
    pos.push(origin[0] + (i + sx / cnt) * voxel, origin[1] + (j + sy / cnt) * voxel, origin[2] + (k + sz / cnt) * voxel);
  }
  const idx = [];
  const cell = (c) => cellVert[c[0] + cx * (c[1] + cy * c[2])];
  const dims = [nx, ny, nz];
  for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const p = [i, j, k];
    const inside0 = field[i + nx * j + sxy * k] > iso;
    for (let a = 0; a < 3; a++) {
      if (p[a] + 1 >= dims[a]) continue;
      const b = (a + 1) % 3, c = (a + 2) % 3;
      if (p[b] < 1 || p[c] < 1 || p[b] > dims[b] - 2 || p[c] > dims[c] - 2) continue;
      const q = [...p]; q[a]++;
      const inside1 = field[q[0] + nx * q[1] + sxy * q[2]] > iso;
      if (inside0 === inside1) continue;
      const c00 = [...p]; c00[b]--; c00[c]--;
      const c10 = [...p]; c10[c]--;
      const c11 = [...p];
      const c01 = [...p]; c01[b]--;
      const v0 = cell(c00), v1 = cell(c10), v2 = cell(c11), v3 = cell(c01);
      if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) continue;
      // (b,c) loop is counter-clockwise around +a; outward normal points from inside to outside
      if (inside0) idx.push(v0, v1, v2, v0, v2, v3);
      else idx.push(v0, v2, v1, v0, v3, v2);
    }
  }
  return { positions: Float32Array.from(pos), indices: Uint32Array.from(idx) };
}

/** Taubin λ|μ smoothing (removes voxel stair-steps without shrinking the model). */
export function taubin(P, I, iterations = 8, lambda = 0.5, mu = -0.53) {
  const n = P.length / 3;
  if (!iterations || !n) return;
  const deg = new Int32Array(n + 1);
  for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) { deg[I[t + e]] += 2; }
  const start = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) start[i + 1] = start[i] + deg[i];
  const nb = new Int32Array(start[n]);
  const fill = start.slice(0, n);
  for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = I[t + e], b = I[t + ((e + 1) % 3)], c = I[t + ((e + 2) % 3)];
    nb[fill[a]++] = b; nb[fill[a]++] = c;
  }
  const tmp = new Float32Array(P.length);
  const step = (factor) => {
    for (let i = 0; i < n; i++) {
      const s = start[i], e = start[i + 1];
      if (e === s) { tmp[i * 3] = P[i * 3]; tmp[i * 3 + 1] = P[i * 3 + 1]; tmp[i * 3 + 2] = P[i * 3 + 2]; continue; }
      let ax = 0, ay = 0, az = 0;
      for (let q = s; q < e; q++) { const v = nb[q]; ax += P[v * 3]; ay += P[v * 3 + 1]; az += P[v * 3 + 2]; }
      const m = e - s;
      tmp[i * 3] = P[i * 3] + factor * (ax / m - P[i * 3]);
      tmp[i * 3 + 1] = P[i * 3 + 1] + factor * (ay / m - P[i * 3 + 1]);
      tmp[i * 3 + 2] = P[i * 3 + 2] + factor * (az / m - P[i * 3 + 2]);
    }
    P.set(tmp);
  };
  for (let it = 0; it < iterations; it++) { step(lambda); step(mu); }
}

export function vertexNormals(P, I) {
  const N = new Float32Array(P.length);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (const q of [a, b, c]) { N[q] += nx; N[q + 1] += ny; N[q + 2] += nz; }
  }
  for (let i = 0; i < N.length; i += 3) {
    const l = Math.hypot(N[i], N[i + 1], N[i + 2]) || 1;
    N[i] /= l; N[i + 1] /= l; N[i + 2] /= l;
  }
  return N;
}

// ---------------------------------------------------------------- colour

/** Triangle z-buffer of the mesh for one camera at scale s (visibility test for colouring). */
function meshDepth(cam, P, I, s) {
  const W = Math.max(1, Math.round(cam.W * s)), H = Math.max(1, Math.round(cam.H * s));
  const { R, C } = cam;
  const f = cam.f * s, cx = (cam.cx + 0.5) * s - 0.5, cy = (cam.cy + 0.5) * s - 0.5;
  const n = P.length / 3;
  const pu = new Float32Array(n), pv = new Float32Array(n), pz = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = P[i * 3] - C[0], y = P[i * 3 + 1] - C[1], z = P[i * 3 + 2] - C[2];
    const zc = R[6] * x + R[7] * y + R[8] * z;
    pz[i] = zc;
    pu[i] = (f * (R[0] * x + R[1] * y + R[2] * z)) / zc + cx;
    pv[i] = (f * (R[3] * x + R[4] * y + R[5] * z)) / zc + cy;
  }
  const zb = new Float32Array(W * H).fill(Infinity);
  for (let t = 0; t < I.length; t += 3) {
    const a = I[t], b = I[t + 1], c = I[t + 2];
    if (pz[a] <= 1e-6 || pz[b] <= 1e-6 || pz[c] <= 1e-6) continue;
    const ax = pu[a], ay = pv[a], bx = pu[b], by = pv[b], cxx = pu[c], cyy = pv[c];
    const area = (bx - ax) * (cyy - ay) - (by - ay) * (cxx - ax);
    if (Math.abs(area) < 1e-9) continue;
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cxx))), x1 = Math.min(W - 1, Math.floor(Math.max(ax, bx, cxx)));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cyy))), y1 = Math.min(H - 1, Math.floor(Math.max(ay, by, cyy)));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const w0 = ((bx - x) * (cyy - y) - (by - y) * (cxx - x)) / area;
      const w1 = ((cxx - x) * (ay - y) - (cyy - y) * (ax - x)) / area;
      const w2 = 1 - w0 - w1;
      if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
      const z = w0 * pz[a] + w1 * pz[b] + w2 * pz[c];
      const p = y * W + x;
      if (z < zb[p]) zb[p] = z;
    }
  }
  return { zb, W, H, pu, pv, pz, s };
}

/**
 * Per-vertex colour: for each vertex, the (up to) three views that see it most head-on are blended.
 * Vertices no view sees (usually the underside) take the colour of their neighbours.
 */
export function colorMesh(mesh, cams, views, masksEro, voxel, active, progress = () => {}) {
  const P = mesh.positions, I = mesh.indices, Nn = mesh.normals;
  const n = P.length / 3;
  const K = 3;
  const bw = new Float32Array(n * K), bc = new Float32Array(n * K * 3);
  const s = Math.min(1, 256 / Math.max(cams[0].W, cams[0].H));
  for (let vi = 0; vi < cams.length; vi++) {
    if (!active[vi]) continue;
    const cam = cams[vi];
    const { zb, W, H, pu, pv, pz } = meshDepth(cam, P, I, s);
    const rgba = views[vi].rgba, m = masksEro[vi];
    for (let i = 0; i < n; i++) {
      const z = pz[i];
      if (z <= 1e-6) continue;
      const x = Math.round(pu[i]), y = Math.round(pv[i]);
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      if (z > zb[y * W + x] + 1.5 * voxel + 0.01 * z) continue; // hidden
      const dx = cam.C[0] - P[i * 3], dy = cam.C[1] - P[i * 3 + 1], dz = cam.C[2] - P[i * 3 + 2];
      const cos = (Nn[i * 3] * dx + Nn[i * 3 + 1] * dy + Nn[i * 3 + 2] * dz) / (Math.hypot(dx, dy, dz) || 1);
      if (cos <= 0.08) continue;
      // full-resolution sample
      const u = (pu[i] + 0.5) / s - 0.5, v = (pv[i] + 0.5) / s - 0.5;
      const ui = Math.min(cam.W - 1, Math.max(0, Math.round(u))), vj = Math.min(cam.H - 1, Math.max(0, Math.round(v)));
      const w = cos * cos * (m[vj * cam.W + ui] ? 1 : 0.04);
      // insert into the top-K list
      let slot = -1, minW = Infinity;
      for (let q = 0; q < K; q++) if (bw[i * K + q] < minW) { minW = bw[i * K + q]; slot = q; }
      if (w <= minW) continue;
      const col = bilinear(rgba, cam.W, cam.H, u, v);
      bw[i * K + slot] = w;
      bc[(i * K + slot) * 3] = col[0]; bc[(i * K + slot) * 3 + 1] = col[1]; bc[(i * K + slot) * 3 + 2] = col[2];
    }
    progress((vi + 1) / cams.length);
  }
  const colors = new Uint8Array(n * 3);
  const has = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let ws = 0, r = 0, g = 0, b = 0;
    for (let q = 0; q < K; q++) {
      const w = bw[i * K + q];
      if (!w) continue;
      ws += w; r += w * bc[(i * K + q) * 3]; g += w * bc[(i * K + q) * 3 + 1]; b += w * bc[(i * K + q) * 3 + 2];
    }
    if (ws > 0) { colors[i * 3] = r / ws; colors[i * 3 + 1] = g / ws; colors[i * 3 + 2] = b / ws; has[i] = 1; }
  }
  // fill unseen vertices from their neighbours
  const nbrs = new Map();
  for (let t = 0; t < I.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = I[t + e];
    if (has[a]) continue;
    let l = nbrs.get(a);
    if (!l) { l = []; nbrs.set(a, l); }
    l.push(I[t + ((e + 1) % 3)], I[t + ((e + 2) % 3)]);
  }
  for (let it = 0; it < 60 && nbrs.size; it++) {
    const done = [];
    for (const [a, l] of nbrs) {
      let r = 0, g = 0, b = 0, c = 0;
      for (const q of l) if (has[q]) { r += colors[q * 3]; g += colors[q * 3 + 1]; b += colors[q * 3 + 2]; c++; }
      if (c) { colors[a * 3] = r / c; colors[a * 3 + 1] = g / c; colors[a * 3 + 2] = b / c; done.push(a); }
    }
    for (const a of done) { has[a] = 1; nbrs.delete(a); }
    if (!done.length) break;
  }
  for (const [a] of nbrs) { colors[a * 3] = colors[a * 3 + 1] = colors[a * 3 + 2] = 160; }
  return colors;
}

function bilinear(rgba, W, H, u, v) {
  const x = Math.min(W - 1.001, Math.max(0, u)), y = Math.min(H - 1.001, Math.max(0, v));
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const i00 = (y0 * W + x0) * 4, i10 = i00 + 4, i01 = i00 + W * 4, i11 = i01 + 4;
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    out[c] = (rgba[i00 + c] * (1 - fx) + rgba[i10 + c] * fx) * (1 - fy) + (rgba[i01 + c] * (1 - fx) + rgba[i11 + c] * fx) * fy;
  }
  return out;
}

// ---------------------------------------------------------------- object box

/** Oriented 3D box around the model: PCA on the ground plane gives the yaw (three.js rotation.y). */
export function orientedBox(P, label, score, method = 'multi-view-detr') {
  const n = P.length / 3;
  let mx = 0, mz = 0, y0 = Infinity, y1 = -Infinity;
  for (let i = 0; i < n; i++) { mx += P[i * 3]; mz += P[i * 3 + 2]; y0 = Math.min(y0, P[i * 3 + 1]); y1 = Math.max(y1, P[i * 3 + 1]); }
  mx /= n; mz /= n;
  let cxx = 0, czz = 0, cxz = 0;
  for (let i = 0; i < n; i++) { const dx = P[i * 3] - mx, dz = P[i * 3 + 2] - mz; cxx += dx * dx; czz += dz * dz; cxz += dx * dz; }
  const a = 0.5 * Math.atan2(2 * cxz, cxx - czz);
  const ca = Math.cos(a), sa = Math.sin(a);
  let l0 = Infinity, l1 = -Infinity, m0 = Infinity, m1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = P[i * 3], z = P[i * 3 + 2];
    const lx = x * ca + z * sa, lz = -x * sa + z * ca;
    l0 = Math.min(l0, lx); l1 = Math.max(l1, lx); m0 = Math.min(m0, lz); m1 = Math.max(m1, lz);
  }
  const lc = (l0 + l1) / 2, mc = (m0 + m1) / 2;
  const r = (v) => +v.toFixed(4);
  return {
    label, score: +score.toFixed(3),
    center: { x: r(lc * ca - mc * sa), y: r((y0 + y1) / 2), z: r(lc * sa + mc * ca) },
    size: { x: r(l1 - l0), y: r(y1 - y0), z: r(m1 - m0) },
    yaw: r(-a), points: n, method,
  };
}
