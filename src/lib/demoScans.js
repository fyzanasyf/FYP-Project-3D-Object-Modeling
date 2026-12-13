// Built-in demo scans: real photogrammetry scans of objects (CC0, from the Khronos glTF Sample Assets,
// textures reduced for the app). Opening one imports it into the user's own scans through the normal
// pipeline (validation, upload, processing), so the viewer, measurement, AI tab and AR all work on it.
import { api } from './api.js';
import { writePLY } from './ply.js';
import { validateScanFile, uploadAndRegister } from './scanCreate.js';
import { loadGlbModel } from './three/glbModel.js';
import { exportGLB } from './three/build.js';
import { orientedBox } from './orbit/geometry.js';

const CREDIT = 'CC0 1.0 photogrammetry scan from the Khronos glTF Sample Assets (github.com/KhronosGroup/glTF-Sample-Assets).';

export const DEMO_SCANS = [
  {
    id: 'avocado', title: 'Avocado', label: 'avocado', file: '/demo/avocado.glb', image: '/demo/avocado.jpg',
    blurb: 'A real avocado, 6.3 cm tall. Small, organic shape with a detailed skin texture.',
  },
  {
    id: 'water-bottle', title: 'Water bottle', label: 'bottle', file: '/demo/waterbottle.glb', image: '/demo/waterbottle.jpg',
    blurb: 'A metal water bottle, 26 cm tall. Try measuring its height and diameter.',
  },
  {
    id: 'barramundi', title: 'Barramundi fish', label: 'fish', file: '/demo/barramundifish.glb', image: '/demo/barramundifish.jpg',
    blurb: 'A whole barramundi, 64 cm long. Place it on a table in AR at real size.',
  },
];

/** The user's existing copy of a demo, if it was imported before. */
export async function findDemoScan(id) {
  const { items } = await api('/api/scans?source=demo&limit=50');
  return items.find((s) => (s.tags || []).includes(`demo:${id}`)) || null;
}

/** Imports a demo into the user's scans. Returns the new scan (processing starts on its page). */
export async function importDemoScan(demo, user, onProgress = () => {}) {
  onProgress(2, 'Loading the demo model');
  const res = await fetch(demo.file);
  if (!res.ok) throw new Error(`Could not load ${demo.file} (${res.status}).`);
  const model = await loadGlbModel(await res.arrayBuffer(), { points: 60000 });
  const n = model.positions.length / 3;
  const ply = writePLY({
    positions: model.positions, colors: model.colors, labels: new Uint8Array(n).fill(1),
    comments: [
      'voxa demo scan',
      `voxa_classes unlabelled|${demo.label}`,
      'voxa_seg_model demo label',
      `voxa_seg_note Demo scan: ${CREDIT}`,
    ],
  });
  const metadata = {
    units: 'm', upAxis: 'y', device: 'Photogrammetry (demo)', capturedAt: new Date().toISOString(),
    captureMode: 'demo-scan', scaleSource: 'photogrammetry', extra: { demo: demo.id, licence: 'CC0-1.0', source: 'KhronosGroup/glTF-Sample-Assets' },
  };
  onProgress(10, 'Checking the scan');
  const validation = await validateScanFile(ply, { name: `${demo.id}.ply`, metadata });
  if (!validation.passed) throw new Error('The demo scan failed validation: ' + validation.checks.filter((c) => !c.ok).map((c) => c.message).join('; '));
  const meshGlb = await exportGLB(model.object);
  return uploadAndRegister({
    buffer: ply, validation, user,
    form: { title: `${demo.title} (demo)`, description: `${demo.blurb} ${CREDIT}`, source: 'demo', metadata, fileName: `${demo.id}.ply`, tags: ['demo', `demo:${demo.id}`] },
    extras: [{ kind: 'mesh', data: meshGlb, name: 'mesh.glb', contentType: 'model/gltf-binary' }],
    ai: { detections: [orientedBox(model.positions, demo.label, 1, 'demo')], capture: { method: 'photogrammetry-demo', licence: 'CC0-1.0' } },
    onProgress: (pct, label) => onProgress(15 + pct * 0.85, label),
  });
}
