// Generates a synthetic room scan (floor, walls, ceiling, table, chairs, cabinet) as a point cloud.
// Used for the "Try a demo scan" button and for automated tests of the processing pipeline.

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

export function generateDemoRoom({ points = 160000, seed = 42, noise = 0.004 } = {}) {
  const rand = rng(seed);
  const gauss = () => (rand() + rand() + rand() - 1.5) * 0.8;
  const pos = [], col = [];
  const W = 4.2, D = 3.4, H = 2.6; // room size in metres (x, z, y)
  const push = (x, y, z, c, jitter = 7) => {
    pos.push(x + gauss() * noise, y + gauss() * noise, z + gauss() * noise);
    col.push(...c.map((v) => Math.max(0, Math.min(255, v + (rand() - 0.5) * jitter))));
  };
  // Surfaces with relative point budgets
  const surfaces = [];
  const rect = (w, axisPoint, color, weight, gridLines) => surfaces.push({ w, axisPoint, color, weight, gridLines });

  // floor (wood planks), ceiling, four walls
  rect(W * D, (u, v) => [u * W - W / 2, 0, v * D - D / 2], [150, 112, 74], 1.0, 'planks');
  rect(W * D, (u, v) => [u * W - W / 2, H, v * D - D / 2], [232, 228, 218], 0.55);
  rect(W * H, (u, v) => [u * W - W / 2, v * H, -D / 2], [176, 190, 201], 0.8);
  rect(W * H, (u, v) => [u * W - W / 2, v * H, D / 2], [186, 196, 204], 0.6);
  rect(D * H, (u, v) => [-W / 2, v * H, u * D - D / 2], [170, 186, 199], 0.7);
  rect(D * H, (u, v) => [W / 2, v * H, u * D - D / 2], [180, 192, 202], 0.7);

  const box = (cx, cy, cz, sx, sy, sz, color, weight) => {
    const faces = [
      [(u, v) => [cx - sx / 2 + u * sx, cy + sy / 2, cz - sz / 2 + v * sz], sx * sz],
      [(u, v) => [cx - sx / 2 + u * sx, cy - sy / 2 + v * sy, cz - sz / 2], sx * sy],
      [(u, v) => [cx - sx / 2 + u * sx, cy - sy / 2 + v * sy, cz + sz / 2], sx * sy],
      [(u, v) => [cx - sx / 2, cy - sy / 2 + v * sy, cz - sz / 2 + u * sz], sz * sy],
      [(u, v) => [cx + sx / 2, cy - sy / 2 + v * sy, cz - sz / 2 + u * sz], sz * sy],
    ];
    for (const [fn, area] of faces) surfaces.push({ w: area, axisPoint: fn, color, weight });
  };
  // table: top + 4 legs
  box(0.3, 0.74, 0.1, 1.4, 0.04, 0.8, [196, 120, 64], 2.4);
  for (const [lx, lz] of [[-0.62, -0.32], [0.62, -0.32], [-0.62, 0.32], [0.62, 0.32]]) box(0.3 + lx, 0.36, 0.1 + lz, 0.05, 0.72, 0.05, [120, 72, 40], 3);
  // two chairs: seat + back + legs
  for (const [cx, cz, back] of [[0.3, -0.62, -1], [0.3, 0.82, 1]]) {
    box(cx, 0.45, cz, 0.44, 0.04, 0.42, [70, 96, 140], 3);
    box(cx, 0.68, cz + back * 0.2, 0.44, 0.44, 0.03, [70, 96, 140], 3);
    for (const [lx, lz] of [[-0.19, -0.18], [0.19, -0.18], [-0.19, 0.18], [0.19, 0.18]]) box(cx + lx, 0.22, cz + lz, 0.03, 0.44, 0.03, [50, 60, 80], 3);
  }
  // cabinet against the left wall
  box(-1.85, 0.9, -0.9, 0.45, 1.8, 0.9, [92, 140, 128], 1.4);
  // a plant pot on the floor
  box(1.6, 0.25, 1.2, 0.35, 0.5, 0.35, [90, 150, 80], 2.2);

  const totalW = surfaces.reduce((s, x) => s + x.w * x.weight, 0);
  for (const s of surfaces) {
    const k = Math.round(points * (s.w * s.weight) / totalW);
    for (let i = 0; i < k; i++) {
      const u = rand(), v = rand();
      const [x, y, z] = s.axisPoint(u, v);
      let c = s.color;
      if (s.gridLines === 'planks' && Math.floor(v * 22) % 2 === 0) c = c.map((q) => q - 18);
      push(x, y, z, c);
    }
  }
  // sparse noise / flyers
  for (let i = 0; i < points * 0.004; i++) push((rand() - 0.5) * W * 1.6, rand() * H * 1.3, (rand() - 0.5) * D * 1.6, [200, 200, 200], 40);

  return { positions: Float32Array.from(pos), colors: Uint8Array.from(col.map((v) => Math.round(v))) };
}
