// Turns a single photo + a monocular depth map into a 3D point cloud and a textured relief mesh,
// and lifts 2D segmentation masks and 2D detection boxes into 3D (M1 camera substitute, M11, M12).
//
// Depth Anything predicts *relative inverse depth* (bigger = closer) with no metric scale.
// We map it to metres with two user-adjustable assumptions: the distance to the subject in the
// centre of the frame, and how deep the scene is (far/near ratio). Measurements on camera scans
// are therefore estimates; the viewer offers scale calibration against a known length.

function percentile(sorted, q) {
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))))];
}

/**
 * @param {object} o
 * @param {Float32Array} o.depth      relative inverse depth, width*height
 * @param {number} o.width
 * @param {number} o.height
 * @param {Uint8ClampedArray} o.rgba  photo pixels at the same size
 * @param {number} [o.fovDeg=69]      horizontal field of view of the camera
 * @param {number} [o.subjectDistance=1.2]  metres to whatever is in the centre of the frame
 * @param {number} [o.depthRatio=3]   far / near distance ratio of the scene
 * @param {number} [o.maxGrid=256]    max samples along the long side
 * @param {number} [o.dropFar=0.03]   drop the farthest fraction of depth (background haze)
 * @param {Uint8Array} [o.labelMap]   per-pixel class index (0 = unlabelled)
 * @param {Uint8Array} [o.keepMask]   only pixels set here become points (object cut-out)
 */
export function buildDepthCloud(o) {
  const { depth, width: W, height: H, rgba, fovDeg = 69, subjectDistance = 1.2, depthRatio = 3, maxGrid = 256, dropFar = 0.03, labelMap = null, keepMask = null } = o;
  // Robust normalisation
  const sample = [];
  const sstep = Math.max(1, Math.floor((W * H) / 40000));
  for (let i = 0; i < W * H; i += sstep) if (Number.isFinite(depth[i])) sample.push(depth[i]);
  sample.sort((a, b) => a - b);
  const dmin = percentile(sample, 0.01), dmax = percentile(sample, 0.995);
  const span = Math.max(dmax - dmin, 1e-6);
  const dn = (i) => Math.max(0, Math.min(1, (depth[i] - dmin) / span));

  // Median normalised depth in the centre patch → subject distance
  const centre = [];
  for (let y = Math.floor(H * 0.4); y < H * 0.6; y += 2) for (let x = Math.floor(W * 0.4); x < W * 0.6; x += 2) centre.push(dn(y * W + x));
  centre.sort((a, b) => a - b);
  const dc = centre.length ? percentile(centre, 0.5) : 0.5;
  const ratio = Math.max(1.05, depthRatio);
  const zNear = subjectDistance * (dc + (1 - dc) / ratio);
  const invNear = 1 / zNear, invFar = 1 / (zNear * ratio);
  const toZ = (t) => 1 / (invNear * t + invFar * (1 - t));

  const f = W / (2 * Math.tan((fovDeg * Math.PI) / 360));
  const cx = (W - 1) / 2, cy = (H - 1) / 2;
  const step = Math.max(1, Math.ceil(Math.max(W, H) / maxGrid));
  const gw = Math.floor((W - 1) / step) + 1, gh = Math.floor((H - 1) / step) + 1;
  const vid = new Int32Array(gw * gh).fill(-1);
  const pos = [], col = [], uv = [], lab = [], pix = [], zs = [], tn = [];
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const x = gx * step, y = gy * step, i = y * W + x;
      if (keepMask && !keepMask[i]) continue;
      const t = dn(i);
      if (!keepMask && t < dropFar) continue;
      const z = toZ(t);
      vid[gy * gw + gx] = pos.length / 3;
      pos.push(((x - cx) * z) / f, (-(y - cy) * z) / f, -z);
      col.push(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
      uv.push(x / (W - 1), 1 - y / (H - 1));
      if (labelMap) lab.push(labelMap[i]);
      pix.push(i); zs.push(z); tn.push(t);
    }
  }
  // Triangulate the grid, skipping depth discontinuities so foreground and background are not glued
  const idx = [];
  const edge = 0.045;
  for (let gy = 0; gy < gh - 1; gy++) {
    for (let gx = 0; gx < gw - 1; gx++) {
      const a = vid[gy * gw + gx], b = vid[gy * gw + gx + 1], c = vid[(gy + 1) * gw + gx], d = vid[(gy + 1) * gw + gx + 1];
      if (a < 0 || b < 0 || c < 0 || d < 0) continue;
      const ta = tn[a], tb = tn[b], tc = tn[c], td = tn[d];
      const mx = Math.max(ta, tb, tc, td), mn = Math.min(ta, tb, tc, td);
      if (mx - mn > edge) continue;
      idx.push(a, c, b, b, c, d);
    }
  }
  return {
    positions: Float32Array.from(pos),
    colors: Uint8Array.from(col),
    uvs: Float32Array.from(uv),
    labels: labelMap ? Uint8Array.from(lab) : null,
    indices: Uint32Array.from(idx),
    pixelIndex: Int32Array.from(pix),
    depthZ: Float32Array.from(zs),
    width: W, height: H, step, gridW: gw, gridH: gh,
    camera: { fovDeg, focalPx: f, zNear, zFar: zNear * ratio, subjectDistance, depthRatio: ratio },
  };
}

/** Builds a per-pixel label map from image-segmentation masks. Returns { labelMap, classes }. */
export function masksToLabelMap(segments, width, height) {
  const labelMap = new Uint8Array(width * height);
  const classes = ['unlabelled'];
  for (const s of segments) {
    if (!s.mask) continue;
    let id = classes.indexOf(s.label);
    if (id < 0) { if (classes.length >= 255) continue; classes.push(s.label); id = classes.length - 1; }
    const m = s.mask;
    const md = m.data, mw = m.width, mh = m.height, ch = m.channels || 1;
    for (let y = 0; y < height; y++) {
      const sy = Math.min(mh - 1, Math.floor((y * mh) / height));
      for (let x = 0; x < width; x++) {
        const sx = Math.min(mw - 1, Math.floor((x * mw) / width));
        if (md[(sy * mw + sx) * ch] > 127) labelMap[y * width + x] = id;
      }
    }
  }
  return { labelMap, classes };
}

/** Lifts 2D boxes (pixel coordinates) to 3D axis-aligned boxes using the depth cloud. */
export function liftDetections(dets, cloud) {
  const out = [];
  const { positions, pixelIndex, depthZ, width: W } = cloud;
  for (const d of dets) {
    const { xmin, ymin, xmax, ymax } = d.box;
    const inside = [];
    for (let k = 0; k < pixelIndex.length; k++) {
      const pi = pixelIndex[k];
      const x = pi % W, y = Math.floor(pi / W);
      if (x >= xmin && x <= xmax && y >= ymin && y <= ymax) inside.push(k);
    }
    if (inside.length < 12) continue;
    // Depth of the object = median depth of the inner half of the box
    const ix0 = xmin + (xmax - xmin) * 0.25, ix1 = xmax - (xmax - xmin) * 0.25;
    const iy0 = ymin + (ymax - ymin) * 0.25, iy1 = ymax - (ymax - ymin) * 0.25;
    const inner = inside.filter((k) => { const pi = pixelIndex[k]; const x = pi % W, y = Math.floor(pi / W); return x >= ix0 && x <= ix1 && y >= iy0 && y <= iy1; });
    const zsInner = (inner.length ? inner : inside).map((k) => depthZ[k]).sort((a, b) => a - b);
    const zc = percentile(zsInner, 0.4);
    const keep = inside.filter((k) => Math.abs(depthZ[k] - zc) < Math.max(0.12, zc * 0.22));
    if (keep.length < 10) continue;
    const xs = keep.map((k) => positions[k * 3]).sort((a, b) => a - b);
    const ys = keep.map((k) => positions[k * 3 + 1]).sort((a, b) => a - b);
    const zs = keep.map((k) => positions[k * 3 + 2]).sort((a, b) => a - b);
    const x0 = percentile(xs, 0.04), x1 = percentile(xs, 0.96);
    const y0 = percentile(ys, 0.04), y1 = percentile(ys, 0.96);
    const z0 = percentile(zs, 0.04), z1 = percentile(zs, 0.96);
    const r = (v) => +v.toFixed(4);
    out.push({
      label: d.label, score: +d.score.toFixed(3),
      center: { x: r((x0 + x1) / 2), y: r((y0 + y1) / 2), z: r((z0 + z1) / 2) },
      size: { x: r(x1 - x0), y: r(y1 - y0), z: r(Math.max(z1 - z0, 0.02)) },
      yaw: 0, points: keep.length, method: 'detr-2d-lifted', box2d: d.box,
    });
  }
  return out;
}
