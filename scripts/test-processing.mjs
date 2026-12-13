// Run with: npm run test:processing
// Generates a synthetic room, writes it as PLY (binary + ascii, cm + Z-up variants),
// and runs the full processing pipeline on each. Exits non-zero on failure.
import { generateDemoRoom } from '../src/lib/processing/synthetic.js';
import { writePLY, parsePLY } from '../src/lib/ply.js';
import { runPipeline } from '../src/lib/processing/pipeline.js';
import { validatePlyHeader, extractPlyHeaderText, validateMetadata } from '../shared/validation.js';

let failed = 0;
const assert = (cond, msg) => { console.log((cond ? '  ✓ ' : '  ✗ ') + msg); if (!cond) failed++; };

const room = generateDemoRoom({ points: 150000 });
console.log(`Generated ${room.positions.length / 3} points`);

// Binary PLY round trip
const buf = writePLY({ ...room, comments: ['test'] });
const parsed = parsePLY(buf);
assert(parsed.count === room.positions.length / 3, 'binary PLY round trip keeps point count');
assert(Math.abs(parsed.positions[30] - room.positions[30]) < 1e-6, 'binary PLY keeps coordinates');
const hdr = extractPlyHeaderText(new Uint8Array(buf));
const v = validatePlyHeader(hdr.text, { fileSize: buf.byteLength, headerByteLength: hdr.byteLength });
assert(v.checks.every((c) => c.ok), 'header validation passes');
assert(validateMetadata({ units: 'm', upAxis: 'y' }).every((c) => c.ok), 'metadata validation passes');
assert(!validateMetadata({ units: 'ft', upAxis: 'y' }).every((c) => c.ok), 'metadata validation rejects bad units');
const trunc = validatePlyHeader(hdr.text, { fileSize: buf.byteLength - 1000, headerByteLength: hdr.byteLength });
assert(!trunc.checks.every((c) => c.ok), 'truncated file is rejected');

// ASCII PLY with faces
const ascii = 'ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0 255 0 0\n1 0 0 0 255 0\n1 1 0 0 0 255\n0 1 0 9 9 9\n4 0 1 2 3\n';
const pa = parsePLY(new TextEncoder().encode(ascii).buffer);
assert(pa.count === 4 && pa.faces.length === 6 && pa.colors[3] === 0 && pa.colors[4] === 255, 'ascii PLY with quad face parses and triangulates');

// Full pipeline
const t = Date.now();
const res = runPipeline(buf, { units: 'm', upAxis: 'y' }, { maxPoints: 60000 }, () => {});
console.log(`Pipeline: ${Date.now() - t} ms, ${res.stats.pointCount} points, voxel ${res.stats.voxelSize}`);
assert(res.stats.pointCount <= 62000 && res.stats.pointCount > 20000, 'downsampled near target');
assert(Math.abs(res.stats.dimensions.x - 4.2) < 0.18 && Math.abs(res.stats.dimensions.y - 2.6) < 0.12, `flyers removed, room dims ${res.stats.dimensions.x} × ${res.stats.dimensions.y} × ${res.stats.dimensions.z}`);
const cls = Object.fromEntries(res.segmentation.classes.map((c) => [c.name, c.share]));
console.log('  class shares:', Object.entries(cls).map(([k, s]) => `${k} ${(s * 100).toFixed(1)}%`).join(', '));
assert(cls.floor > 0.1 && cls.wall > 0.2 && cls.ceiling > 0.05, 'floor, walls and ceiling found');
console.log('  detections:', res.detections.map((d) => `${d.label}(${d.size.x.toFixed(2)}×${d.size.y.toFixed(2)}×${d.size.z.toFixed(2)})`).join(', '));
assert(res.detections.some((d) => d.label === 'table'), 'table detected');
const h = res.suggestions.find((s) => s.kind === 'room-height');
assert(h && Math.abs(h.value - 2.6) < 0.05, `room height suggestion ${h && h.value}`);
const L = res.suggestions.find((s) => s.kind === 'room-length');
assert(L && Math.abs(L.value - 4.2) < 0.2, `room length suggestion ${L && L.value}`);
const ww = res.suggestions.filter((s) => s.kind === 'wall-distance').map((s) => s.value);
console.log('  wall distances:', ww.join(', '));

// Centimetre + Z-up input must give the same metric result
const cmZ = new Float32Array(room.positions.length);
for (let i = 0; i < cmZ.length; i += 3) { cmZ[i] = room.positions[i] * 100; cmZ[i + 1] = -room.positions[i + 2] * 100; cmZ[i + 2] = room.positions[i + 1] * 100; }
const res2 = runPipeline(writePLY({ positions: cmZ, colors: room.colors }), { units: 'cm', upAxis: 'z' }, { maxPoints: 60000 });
assert(Math.abs(res2.stats.dimensions.y - 2.6) < 0.12, `cm + Z-up converts to metres Y-up (height ${res2.stats.dimensions.y})`);

// Camera-sized clouds are under the point budget; they must not be wiped out by the outlier filter
// (regression: the voxel search used to collapse to its lower bound and remove every point).
{
  const small = generateDemoRoom({ points: 40000 });
  const r = runPipeline(writePLY(small), { units: 'm', upAxis: 'y' }, {});
  assert(r.positions.length / 3 > 38000, `a 40k-point cloud keeps its points (${r.positions.length / 3} after processing)`);
  assert(r.stats.voxelSize > 0.005, `point-spacing voxel is sensible (${(r.stats.voxelSize * 100).toFixed(2)} cm)`);
}

console.log(failed ? `\n${failed} check(s) failed` : '\nAll processing checks passed');
process.exit(failed ? 1 : 0);
