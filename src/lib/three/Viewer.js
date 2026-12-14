// M8 – 3D Visualization Module. Interactive Three.js viewer for point clouds and meshes with
// orbit / pan / zoom (mouse and touch), render modes, class filtering, detection boxes,
// point picking for measurements and HTML labels that follow 3D points.
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { rampColor, classColor, hexToRgb } from '../processing/labels.js';
import { SRGB_TO_LINEAR, linearizeColors } from './build.js';
import { renderPixelRatio } from '../effects.js';

export class Viewer {
  constructor(container, { background = '#0d151c' } = {}) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(renderPixelRatio());
    this.renderer.setClearColor(background);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.style.touchAction = 'none';

    this.overlay = document.createElement('div');
    this.overlay.className = 'viewer-overlay';
    container.appendChild(this.overlay);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1000);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.screenSpacePanning = true;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x3a3f4a, 2.0));
    const dir = new THREE.DirectionalLight(0xffffff, 1.2);
    dir.position.set(3, 6, 4);
    this.scene.add(dir);

    this.root = new THREE.Group();
    this.scene.add(this.root);
    this.helpers = new THREE.Group();
    this.scene.add(this.helpers);
    this.measureGroup = new THREE.Group();
    this.root.add(this.measureGroup);
    this.boxGroup = new THREE.Group();
    this.root.add(this.boxGroup);

    this.points = null;
    this.mesh = null;
    this.mode = 'rgb';
    this.labels = null;
    this.classes = null;
    this.hidden = new Set();
    this.labelEls = new Map();
    this.pickHandler = null;
    this.autoRotate = false;
    this._down = null;

    this._onResize = () => this.resize();
    this._ro = new ResizeObserver(this._onResize);
    this._ro.observe(container);
    this.resize();

    const el = this.renderer.domElement;
    el.addEventListener('pointerdown', (e) => { this._down = { x: e.clientX, y: e.clientY, t: performance.now() }; });
    el.addEventListener('pointerup', (e) => {
      if (!this._down || !this.pickHandler) return;
      const moved = Math.hypot(e.clientX - this._down.x, e.clientY - this._down.y);
      if (moved < 7 && performance.now() - this._down.t < 450) this._pick(e);
      this._down = null;
    });
    this.controls.addEventListener('start', () => { this.autoRotate = false; });

    this._raf = 0;
    const loop = () => {
      this._raf = requestAnimationFrame(loop);
      if (this.autoRotate) this.root.rotation.y += 0.0025;
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
      this._updateLabels();
    };
    loop();
  }

  resize() {
    const w = this.container.clientWidth || 1, h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  setBackground(color) { this.renderer.setClearColor(color); }

  /** Sets the point cloud. Keeps the original colours for switching render modes. */
  setPoints(points) {
    if (this.points) { this.root.remove(this.points); this.points.geometry.dispose(); }
    this.points = points;
    const geo = points.geometry;
    const col = geo.getAttribute('color');
    const n = geo.getAttribute('position').count;
    // Keep original sRGB bytes; the GPU attribute holds linear floats
    this.originalColors = new Uint8Array(n * 3).fill(200);
    if (col) {
      const arr = col.array;
      const isByte = arr instanceof Uint8Array;
      for (let i = 0; i < n * 3; i++) this.originalColors[i] = isByte ? arr[i] : Math.round(Math.min(1, Math.max(0, arr[i])) * 255);
    }
    this.hasColor = !!col;
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    points.material = new THREE.PointsMaterial({ size: 0.01, vertexColors: true, sizeAttenuation: true });
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    this.bbox = geo.boundingBox.clone();
    this.root.add(points);
    this._buildHelpers();
    this.fit();
    const diag = this.bbox.getSize(new THREE.Vector3()).length();
    this.setPointSize(diag / 450);
    this.applyMode();
  }

  setMesh(obj) {
    if (this.mesh) this.root.remove(this.mesh);
    this.mesh = obj;
    if (obj) {
      obj.traverse((o) => { if (o.isMesh && o.geometry) linearizeColors(o.geometry); });
      obj.visible = this.mode === 'mesh';
      this.root.add(obj);
    }
  }

  setLabels(labels, classes) {
    this.labels = labels;
    this.classes = classes;
    this.applyMode();
  }

  setPointSize(s) {
    this.pointSize = s;
    if (this.points) this.points.material.size = s;
  }

  setMode(mode) { this.mode = mode; this.applyMode(); }

  setHiddenClasses(set) { this.hidden = new Set(set); this.applyMode(); }

  applyMode() {
    if (!this.points) return;
    const geo = this.points.geometry;
    const col = geo.getAttribute('color');
    const n = col.count;
    const out = col.array;
    const L = SRGB_TO_LINEAR;
    if (this.mode === 'height') {
      const y0 = this.bbox.min.y, h = Math.max(this.bbox.max.y - y0, 1e-6);
      const p = geo.getAttribute('position').array;
      for (let i = 0; i < n; i++) {
        const c = rampColor((p[i * 3 + 1] - y0) / h);
        out[i * 3] = L[c[0] | 0]; out[i * 3 + 1] = L[c[1] | 0]; out[i * 3 + 2] = L[c[2] | 0];
      }
    } else if (this.mode === 'labels' && this.labels && this.classes) {
      const lut = this.classes.map((c) => hexToRgb(classColor(c)));
      for (let i = 0; i < n; i++) {
        const c = lut[this.labels[i]] || [128, 128, 128];
        out[i * 3] = L[c[0]]; out[i * 3 + 1] = L[c[1]]; out[i * 3 + 2] = L[c[2]];
      }
    } else {
      const o = this.originalColors;
      for (let i = 0; i < n * 3; i++) out[i] = L[o[i]];
    }
    col.needsUpdate = true;
    // class filter via index buffer
    if (this.labels && this.hidden.size) {
      const idx = [];
      for (let i = 0; i < n; i++) if (!this.hidden.has(this.labels[i])) idx.push(i);
      geo.setIndex(idx);
    } else geo.setIndex(null);
    this.points.visible = this.mode !== 'mesh' || !this.mesh;
    if (this.mesh) this.mesh.visible = this.mode === 'mesh';
  }

  _buildHelpers() {
    this.helpers.clear();
    const size = this.bbox.getSize(new THREE.Vector3());
    const c = this.bbox.getCenter(new THREE.Vector3());
    const span = Math.max(size.x, size.z) * 1.4 || 1;
    const grid = new THREE.GridHelper(span, 20, 0x5b6372, 0x343a45);
    grid.position.set(c.x, this.bbox.min.y - 0.001, c.z);
    grid.material.transparent = true;
    grid.material.opacity = 0.55;
    this.grid = grid;
    this.helpers.add(grid);
    const bb = new THREE.Box3Helper(this.bbox, 0x7394ac);
    bb.visible = false;
    this.bboxHelper = bb;
    this.helpers.add(bb);
  }

  showGrid(v) { if (this.grid) this.grid.visible = v; }
  showBBox(v) { if (this.bboxHelper) this.bboxHelper.visible = v; }

  fit() {
    if (!this.bbox) return;
    const c = this.bbox.getCenter(new THREE.Vector3());
    const r = this.bbox.getSize(new THREE.Vector3()).length() / 2 || 1;
    this.camera.near = r / 200;
    this.camera.far = r * 50;
    this.camera.updateProjectionMatrix();
    // fit the bounding sphere with some breathing room, using the narrower of the two view angles
    const vFov = (this.camera.fov * Math.PI) / 180;
    const hFov = 2 * Math.atan(Math.tan(vFov / 2) * this.camera.aspect);
    const dist = (r / Math.sin(Math.min(vFov, hFov) / 2)) * 1.05;
    this.camera.position.set(c.x + dist * 0.55, c.y + dist * 0.45, c.z + dist * 0.7);
    this.controls.target.copy(c);
    this.root.rotation.set(0, 0, 0);
    this.controls.update();
  }

  /** Front-facing view from +Z (useful for camera captures). */
  frontView() {
    if (!this.bbox) return;
    const c = this.bbox.getCenter(new THREE.Vector3());
    const r = this.bbox.getSize(new THREE.Vector3()).length() / 2 || 1;
    this.root.rotation.set(0, 0, 0);
    this.camera.position.set(c.x, c.y, this.bbox.max.z + r * 1.4);
    this.controls.target.copy(c);
    this.controls.update();
  }

  // ---------- Detections ----------
  setDetections(dets = [], visible = true) {
    this.boxGroup.clear();
    this.detections = dets;
    dets.forEach((d, i) => {
      const color = new THREE.Color(classColor(d.label));
      const geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(d.size.x, d.size.y, d.size.z));
      const lines = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.95 }));
      lines.position.set(d.center.x, d.center.y, d.center.z);
      lines.rotation.y = d.yaw || 0;
      lines.renderOrder = 10;
      this.boxGroup.add(lines);
      this.setLabel(`det-${i}`, new THREE.Vector3(d.center.x, d.center.y + d.size.y / 2, d.center.z), `${d.label} ${Math.round(d.score * 100)}%`, 'tag-det', visible);
    });
    this.boxGroup.visible = visible;
  }

  showDetections(v) {
    this.boxGroup.visible = v;
    for (const [id, l] of this.labelEls) if (id.startsWith('det-')) l.visible = v;
  }

  // ---------- Measurements ----------
  /** list: [{ id, a:{x,y,z}, b:{x,y,z}, text, accent? }] */
  setMeasurements(list) {
    this.measureGroup.clear();
    for (const [id] of this.labelEls) if (id.startsWith('m-')) this.removeLabel(id);
    const r = (this.pointSize || 0.01) * 1.6;
    for (const m of list) {
      const color = m.accent ? 0xb8d0de : 0xffffff;
      const a = new THREE.Vector3(m.a.x, m.a.y, m.a.z);
      const mat = new THREE.MeshBasicMaterial({ color, depthTest: false });
      const s1 = new THREE.Mesh(new THREE.SphereGeometry(r, 16, 12), mat);
      s1.position.copy(a); s1.renderOrder = 20;
      this.measureGroup.add(s1);
      if (m.b) {
        const b = new THREE.Vector3(m.b.x, m.b.y, m.b.z);
        const s2 = s1.clone(); s2.position.copy(b);
        this.measureGroup.add(s2);
        const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), new THREE.LineBasicMaterial({ color, depthTest: false }));
        line.renderOrder = 19;
        this.measureGroup.add(line);
        if (m.text) this.setLabel(`m-${m.id}`, a.clone().add(b).multiplyScalar(0.5), m.text, m.accent ? 'tag-measure tag-accent' : 'tag-measure');
      }
    }
  }

  setPickHandler(fn) {
    this.pickHandler = fn;
    this.renderer.domElement.style.cursor = fn ? 'crosshair' : '';
  }

  _pick(e) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    const ray = new THREE.Raycaster();
    ray.setFromCamera(ndc, this.camera);
    ray.params.Points.threshold = (this.pointSize || 0.01) * 1.2;
    const targets = this.mode === 'mesh' && this.mesh ? [this.mesh] : this.points ? [this.points] : [];
    const hits = ray.intersectObjects(targets, true);
    if (!hits.length) return;
    // For points, take the hit closest to the ray among the nearest few
    let hit = hits[0];
    if (hits[0].object.isPoints) {
      const near = hits.slice(0, 8);
      hit = near.reduce((best, h) => (h.distanceToRay < best.distanceToRay ? h : best), near[0]);
    }
    const p = hit.object.isPoints && hit.index !== undefined
      ? new THREE.Vector3().fromBufferAttribute(hit.object.geometry.getAttribute('position'), hit.index).applyMatrix4(hit.object.matrixWorld)
      : hit.point.clone();
    // remove root rotation (auto-rotate) to keep coordinates in model space
    const local = this.root.worldToLocal(p.clone());
    this.pickHandler({ x: local.x, y: local.y, z: local.z });
  }

  // ---------- HTML labels ----------
  setLabel(id, position, text, className = '', visible = true) {
    let l = this.labelEls.get(id);
    if (!l) {
      const el = document.createElement('div');
      this.overlay.appendChild(el);
      l = { el, position: new THREE.Vector3(), visible: true };
      this.labelEls.set(id, l);
    }
    l.el.className = 'tag3d ' + className;
    l.el.textContent = text;
    l.position.copy(position);
    l.visible = visible;
  }

  removeLabel(id) {
    const l = this.labelEls.get(id);
    if (l) { l.el.remove(); this.labelEls.delete(id); }
  }

  _updateLabels() {
    if (!this.labelEls.size) return;
    const w = this.container.clientWidth, h = this.container.clientHeight;
    const v = new THREE.Vector3();
    for (const l of this.labelEls.values()) {
      v.copy(l.position).applyMatrix4(this.root.matrixWorld).project(this.camera);
      const on = l.visible && v.z < 1 && v.z > -1;
      l.el.style.display = on ? '' : 'none';
      if (on) l.el.style.transform = `translate(${((v.x + 1) / 2) * w}px, ${((1 - v.y) / 2) * h}px) translate(-50%, -120%)`;
    }
  }

  screenshot() {
    return new Promise((res) => this.renderer.domElement.toBlob(res, 'image/png'));
  }

  dispose() {
    cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss?.();
    this.renderer.domElement.remove();
    this.overlay.remove();
  }
}
