// M9 – Augmented Reality Module.
//   iPhone / iPad:  AR Quick Look with a USDZ generated in the browser (three.js USDZExporter)
//   Android Chrome: WebXR immersive-ar session with hit-testing (tap to place)
//   Others:         a clear fallback message (handled by the AR page)
import * as THREE from 'three';
import { loadGLB, findFirst, voxelProxy, colorGroupedMesh } from './build.js';

/**
 * Prepares the model for AR: mesh when available, otherwise a coloured voxel proxy from the points.
 * The result sits on y = 0, centred on x/z, at real-world scale (× scaleFactor) or table-top size.
 */
export async function buildARModel({ meshUrl, processedUrl, scaleFactor = 1, fit = 'real', onStatus = () => {} }) {
  let model;
  if (meshUrl) {
    onStatus('Loading mesh');
    const scene = await loadGLB(meshUrl);
    const mesh = findFirst(scene, (o) => o.isMesh);
    if (mesh && mesh.geometry.getAttribute('color') && !mesh.material.map) {
      // vertex-coloured mesh → colour groups (Quick Look ignores vertex colours)
      const g = mesh.geometry;
      const pos = g.getAttribute('position').array;
      const col = g.getAttribute('color').array;
      const bytes = col instanceof Uint8Array ? col : Uint8Array.from(col, (v) => Math.round(v * 255));
      const idx = g.index ? g.index.array : Uint32Array.from({ length: pos.length / 3 }, (_, i) => i);
      model = colorGroupedMesh(pos, idx, bytes, 5);
    } else {
      model = scene;
    }
  } else {
    onStatus('Building voxel model from points');
    const scene = await loadGLB(processedUrl);
    const pts = findFirst(scene, (o) => o.isPoints);
    if (!pts) throw new Error('Processed model has no points.');
    const g = pts.geometry;
    const col = g.getAttribute('color');
    const bytes = col ? (col.array instanceof Uint8Array ? col.array : Uint8Array.from(col.array, (v) => Math.round(v * 255))) : null;
    model = voxelProxy(g.getAttribute('position').array, bytes, 6000).group;
  }
  const wrapper = new THREE.Group();
  wrapper.add(model);
  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  model.position.set(-center.x, -box.min.y, -center.z);
  let s = scaleFactor;
  if (fit === 'table') s = 0.35 / Math.max(size.x, size.y, size.z, 1e-6);
  wrapper.scale.setScalar(s);
  wrapper.userData.realSize = { x: size.x * scaleFactor, y: size.y * scaleFactor, z: size.z * scaleFactor };
  return wrapper;
}

/** Opens AR Quick Look. The anchor must contain an <img> for iOS to treat it as an AR link. */
export function openQuickLook(usdzUrl) {
  const a = document.createElement('a');
  a.rel = 'ar';
  a.href = usdzUrl;
  const img = document.createElement('img');
  img.alt = '';
  img.style.display = 'none';
  a.appendChild(img);
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 2000);
}

/** Starts a WebXR AR session with hit-test placement. Returns a function that ends the session. */
export async function startWebXR(model, overlayRoot, { onPlaced = () => {}, onEnd = () => {} } = {}) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.xr.enabled = true;
  renderer.domElement.style.display = 'none';
  document.body.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x666666, 2.5));
  const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.01, 40);

  const reticle = new THREE.Mesh(
    new THREE.RingGeometry(0.06, 0.08, 40).rotateX(-Math.PI / 2),
    new THREE.MeshBasicMaterial({ color: 0xf0f5f7 })
  );
  reticle.matrixAutoUpdate = false;
  reticle.visible = false;
  scene.add(reticle);
  model.visible = false;
  scene.add(model);

  const session = await navigator.xr.requestSession('immersive-ar', {
    requiredFeatures: ['hit-test'],
    optionalFeatures: ['dom-overlay'],
    domOverlay: overlayRoot ? { root: overlayRoot } : undefined,
  });
  renderer.xr.setReferenceSpaceType('local');
  await renderer.xr.setSession(session);
  const viewerSpace = await session.requestReferenceSpace('viewer');
  const hitSource = await session.requestHitTestSource({ space: viewerSpace });

  session.addEventListener('select', () => {
    if (!reticle.visible) return;
    model.position.setFromMatrixPosition(reticle.matrix);
    model.visible = true;
    onPlaced();
  });
  session.addEventListener('end', () => {
    hitSource.cancel?.();
    renderer.setAnimationLoop(null);
    renderer.dispose();
    renderer.domElement.remove();
    onEnd();
  });

  renderer.setAnimationLoop((_t, frame) => {
    if (frame) {
      const ref = renderer.xr.getReferenceSpace();
      const hits = frame.getHitTestResults(hitSource);
      if (hits.length) {
        reticle.visible = true;
        reticle.matrix.fromArray(hits[0].getPose(ref).transform.matrix);
      } else reticle.visible = false;
    }
    renderer.render(scene, camera);
  });
  return () => session.end();
}
