// M1 substitute – 360° object capture. The user circles the object; the gyroscope tells us where each
// photo was taken (or positions are solved for imported photos / video). AI background removal gives a
// silhouette per view, monocular depth refines concave parts, and the views are fused into one closed,
// coloured 3D model (see lib/orbit/geometry.js and workers/orbit.worker.js).
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import * as THREE from 'three';
import Icon from '../../components/Icon.jsx';
import { Field, Progress, Segmented } from '../../components/UI.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { Viewer } from '../../lib/three/Viewer.js';
import { pointsObject, meshObject, exportGLB } from '../../lib/three/build.js';
import { writePLY } from '../../lib/ply.js';
import { validateScanFile, uploadAndRegister } from '../../lib/scanCreate.js';
import {
  FRAME_SIDE, RING_SEGMENTS, MIN_VIEWS, jpegOf, requestMotionPermission, watchCameraPose, grabFrame, conformFrame,
  framesFromImages, framesFromVideo, segmentOf, angleDiff,
} from '../../lib/orbit/capture.js';
import { generateObject, cloudEnabled, spreadViews } from '../../lib/ai/cloud3d.js';
import { loadGlbModel } from '../../lib/three/glbModel.js';
import AIResult from './AIResult.jsx';

const DETAIL = {
  fast: { resolution: 96, depthSize: 252, matte: 'fast', label: 'Fast' },
  balanced: { resolution: 128, depthSize: 308, matte: 'auto', label: 'Balanced' },
  high: { resolution: 160, depthSize: 434, matte: 'isnet', label: 'High' },
};
const STAGES = [
  { key: 'matte', label: 'Background removal (AI)', weight: 26 },
  { key: 'poses', label: 'Camera positions', weight: 14 },
  { key: 'carve', label: 'Visual hull carving', weight: 8 },
  { key: 'depth', label: 'Depth estimation (AI)', weight: 26 },
  { key: 'refine', label: 'Depth carving', weight: 8 },
  { key: 'surface', label: 'Surface mesh', weight: 5 },
  { key: 'color', label: 'Colour from photos', weight: 5 },
  { key: 'recognise', label: 'Object recognition (AI)', weight: 8 },
];
const AUTO_WINDOW = 5; // degrees from a segment centre inside which a photo is taken automatically
const MAX_SPEED = 45; // degrees per second; faster turning gives blurred photos

function thumbOf(canvas) {
  const t = grabFrame(canvas, canvas.width, canvas.height, 120);
  return t.toDataURL('image/jpeg', 0.7);
}

/** Top-down ring: one arc per 15° segment, filled once a view exists there. */
function OrbitRing({ filled, current, count }) {
  const R = 44, r = 34;
  const arcs = [];
  for (let i = 0; i < RING_SEGMENTS; i++) {
    const a0 = ((i - 0.5) / RING_SEGMENTS) * 2 * Math.PI + 0.02, a1 = ((i + 0.5) / RING_SEGMENTS) * 2 * Math.PI - 0.02;
    const p = (rad, a) => `${50 + rad * Math.sin(a)} ${50 - rad * Math.cos(a)}`;
    const d = `M ${p(R, a0)} A ${R} ${R} 0 0 1 ${p(R, a1)} L ${p(r, a1)} A ${r} ${r} 0 0 0 ${p(r, a0)} Z`;
    arcs.push(<path key={i} d={d} className={`ring-seg${filled.has(i) ? ' on' : ''}${current === i ? ' here' : ''}`} />);
  }
  return (
    <svg className="orbit-ring" viewBox="0 0 100 100" role="img" aria-label={`${count} of ${RING_SEGMENTS} views captured`}>
      {arcs}
      <text x="50" y="48" textAnchor="middle" className="ring-count">{count}</text>
      <text x="50" y="60" textAnchor="middle" className="ring-sub">of {RING_SEGMENTS}</text>
    </svg>
  );
}

/** A photo with the AI cut-out applied (background dimmed). */
function Cutout({ src, mask, ignored }) {
  const ref = useRef(null);
  useEffect(() => {
    const c = ref.current;
    if (!c || !mask) return;
    const img = new Image();
    img.onload = () => {
      c.width = mask.w; c.height = mask.h;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, mask.w, mask.h);
      const d = ctx.getImageData(0, 0, mask.w, mask.h);
      for (let i = 0; i < mask.w * mask.h; i++) {
        if (mask.mask[i]) continue;
        d.data[i * 4] = d.data[i * 4] * 0.18 + 20; d.data[i * 4 + 1] = d.data[i * 4 + 1] * 0.18 + 22; d.data[i * 4 + 2] = d.data[i * 4 + 2] * 0.18 + 28;
      }
      ctx.putImageData(d, 0, 0);
    };
    img.src = src;
  }, [src, mask]);
  return <canvas ref={ref} className={`cutout${ignored ? ' ignored' : ''}`} title={ignored ? 'Left out: did not agree with the other views' : 'AI cut-out'} />;
}

export default function OrbitCapture() {
  const { user } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const photosRef = useRef(null);
  const videoFileRef = useRef(null);
  const viewerEl = useRef(null);
  const viewerRef = useRef(null);
  const workerRef = useRef(null);
  const stopPoseRef = useRef(null);
  const poseRef = useRef(null);
  const yaw0Ref = useRef(null);
  const framesRef = useRef([]);
  const lastShotRef = useRef(0);
  const gyroTimer = useRef(0);

  const [phase, setPhase] = useState('idle'); // idle | live | importing | review | running | result | saving
  const [camError, setCamError] = useState('');
  const [needsTap, setNeedsTap] = useState(false);
  const [frames, setFrames] = useState([]); // { canvas, thumb, pose, segment }
  const [source, setSource] = useState('camera'); // camera | photos | video
  const [gyro, setGyro] = useState('unknown'); // unknown | on | off
  const [auto, setAuto] = useState(true);
  const [live, setLive] = useState(null); // { segment, speed, pitch }
  const [flash, setFlash] = useState(0);
  const [importPct, setImportPct] = useState(0);
  // Depth carving runs Depth Anything on every view: quick with WebGPU, about a minute more without it.
  const gpu = user?.preferences?.aiDevice === 'webgpu';
  const depthDefault = (detail) => detail === 'high' || (detail === 'balanced' && gpu);
  const [opts, setOpts] = useState({ distance: 0.5, fovDeg: 69, detail: 'balanced', depthCarve: depthDefault('balanced'), recognise: true, flatBase: true });
  const [stages, setStages] = useState({});
  const [download, setDownload] = useState(null);
  const [result, setResult] = useState(null);
  const [view, setView] = useState('mesh');
  const [showCams, setShowCams] = useState(false);
  const [title, setTitle] = useState('');
  const [saveProgress, setSaveProgress] = useState(null);
  const [error, setError] = useState('');
  const [method, setMethod] = useState(cloudEnabled() ? 'cloud' : 'phone'); // cloud = AI image-to-3D service
  const [cloudStatus, setCloudStatus] = useState('');
  const [cloudModel, setCloudModel] = useState(null);
  const [notice, setNotice] = useState('');
  const [cloudFailure, setCloudFailure] = useState('');

  useEffect(() => { framesRef.current = frames; }, [frames]);

  const stopSensors = () => { stopPoseRef.current?.(); stopPoseRef.current = null; clearTimeout(gyroTimer.current); };
  const stopCamera = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; stopSensors(); };
  useEffect(() => () => { stopCamera(); workerRef.current?.terminate(); viewerRef.current?.dispose(); }, []);

  // ------------------------------------------------------------ live camera
  const startCamera = async () => {
    setCamError(''); setError('');
    // iOS: the motion permission prompt must be requested inside the tap, before any await
    const motion = requestMotionPermission();
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError(window.isSecureContext ? 'This browser cannot open the camera. Use "Choose photos" or "Choose a video" instead.' : 'The camera only works over HTTPS. Open the deployed Vercel URL, or import photos or a video.');
      return;
    }
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false });
      } catch (e) {
        if (e.name !== 'OverconstrainedError' && e.name !== 'NotReadableError') throw e;
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      }
      streamRef.current = stream;
      setFrames([]); yaw0Ref.current = null; setSource('camera'); setResult(null);
      setPhase('live');
      const granted = await motion;
      poseRef.current = null;
      setGyro('unknown');
      if (granted) {
        stopPoseRef.current = watchCameraPose((p) => {
          poseRef.current = p;
          setGyro((g) => (g === 'on' ? g : 'on'));
        });
      }
      gyroTimer.current = setTimeout(() => { if (!poseRef.current) setGyro('off'); }, 1500);
    } catch (e) {
      setCamError(e.name === 'NotAllowedError' ? 'Camera access was blocked. Allow it in Settings › Safari › Camera (or Settings › Apps › Safari), or import photos or a video.' : `Could not open the camera: ${e.message}`);
    }
  };

  useEffect(() => {
    if (phase !== 'live') return;
    const v = videoRef.current, stream = streamRef.current;
    if (!v || !stream) return;
    v.muted = true; v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
    v.srcObject = stream;
    const tryPlay = () => v.play().then(() => setNeedsTap(false)).catch(() => setNeedsTap(true));
    if (v.readyState >= 1) tryPlay(); else v.onloadedmetadata = tryPlay;
    return () => { v.onloadedmetadata = null; };
  }, [phase]);

  const finishLive = () => { stopCamera(); setPhase('review'); };

  const shoot = (isAuto = false) => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) { if (!isAuto) toast('The camera is still starting. Try again in a moment.', 'bad'); return; }
    const p = gyro === 'on' ? poseRef.current : null;
    let segment;
    if (p) {
      if (yaw0Ref.current == null) yaw0Ref.current = p.yaw;
      segment = segmentOf(angleDiff(p.yaw, yaw0Ref.current));
    } else segment = framesRef.current.length % RING_SEGMENTS;
    let canvas = grabFrame(v, v.videoWidth, v.videoHeight, FRAME_SIDE);
    const first = framesRef.current[0]?.canvas;
    if (first) canvas = conformFrame(canvas, first.width, first.height);
    const frame = { canvas, hi: jpegOf(v, v.videoWidth, v.videoHeight), thumb: thumbOf(canvas), pose: p ? { yaw: p.yaw, pitch: p.pitch, roll: p.roll } : null, segment };
    lastShotRef.current = performance.now();
    const next = p ? [...framesRef.current.filter((f) => f.segment !== segment), frame] : [...framesRef.current, frame];
    framesRef.current = next;
    setFrames(next);
    setFlash((n) => n + 1);
    navigator.vibrate?.(12);
    if (new Set(next.map((f) => f.segment)).size >= RING_SEGMENTS) { toast('Full circle captured'); finishLive(); }
  };

  // Ring display + automatic shutter (gyroscope mode)
  useEffect(() => {
    if (phase !== 'live' || gyro !== 'on') return;
    let raf = 0, lastUi = 0;
    const tick = (t) => {
      raf = requestAnimationFrame(tick);
      const p = poseRef.current;
      if (!p) return;
      const rel = yaw0Ref.current == null ? 0 : angleDiff(p.yaw, yaw0Ref.current);
      const segment = segmentOf(rel);
      if (t - lastUi > 100) { lastUi = t; setLive({ segment, speed: p.speed, pitch: p.pitch }); }
      // the first photo is taken by the user, so the ring starts where they aimed
      if (!auto || yaw0Ref.current == null || !videoRef.current?.videoWidth) return;
      const filled = framesRef.current.some((f) => f.segment === segment);
      const centre = segment * (360 / RING_SEGMENTS);
      const near = Math.abs(angleDiff(rel, centre)) <= AUTO_WINDOW;
      const steady = p.speed < MAX_SPEED;
      const level = p.pitch > -75 && p.pitch < 35;
      if (!filled && near && steady && level && t - lastShotRef.current > 400) shoot(true);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, gyro, auto]);

  // ------------------------------------------------------------ imports
  const importPhotos = async (files) => {
    if (!files?.length) return;
    setError(''); setPhase('importing'); setImportPct(0);
    try {
      const items = await framesFromImages([...files].slice(0, 48));
      const w = items[0].canvas.width, h = items[0].canvas.height;
      setFrames(items.map((it, i) => { const cc = conformFrame(it.canvas, w, h); return { canvas: cc, hi: it.hi, thumb: thumbOf(cc), pose: null, segment: i }; }));
      setSource('photos'); setResult(null); setPhase('review');
    } catch (e) { setError(e.message); setPhase('idle'); }
  };

  const importVideo = async (file) => {
    if (!file) return;
    setError(''); setPhase('importing'); setImportPct(0);
    try {
      const items = await framesFromVideo(file, opts.detail === 'high' ? 36 : 24, setImportPct);
      setFrames(items.map((it, i) => ({ canvas: it.canvas, hi: it.hi, thumb: thumbOf(it.canvas), pose: null, segment: i })));
      setSource('video'); setResult(null); setPhase('review');
    } catch (e) { setError(e.message); setPhase('idle'); }
  };

  // ------------------------------------------------------------ build
  const build = () => (method === 'cloud' ? runCloud() : run());

  // AI image-to-3D: four views spread around the object go to the cloud model; if it is unavailable
  // (quota, offline, down) the on-phone reconstruction takes over.
  // views spread around the object, in ring order (by gyroscope segment when there is one)
  const cloudFrames = () => spreadViews([...frames].sort((a, b) => a.segment - b.segment), 4);
  const cloudViews = () => cloudFrames().map((f) => f.canvas);
  const runCloud = async () => {
    setError(''); setNotice(''); setCloudFailure(''); setCloudStatus('Preparing photos'); setPhase('cloud');
    try {
      const blobs = await Promise.all(cloudFrames().map((f) => f.hi || new Promise((r) => f.canvas.toBlob(r, 'image/jpeg', 0.92))));
      const r = await generateObject(blobs, { onStatus: setCloudStatus });
      setCloudStatus('Preparing the model');
      const m = await loadGlbModel(r.glb, { unitHeight: true });
      setCloudModel({ ...m, service: r.service, space: r.space, views: r.views, ms: r.ms });
      setPhase('airesult');
    } catch (e) {
      // Say why, and let the user choose: the on-phone model is much rougher than the AI's.
      setCloudFailure(e.message || String(e));
      setPhase('review');
    }
  };

  const run = () => {
    setError(''); setStages({}); setDownload(null); setPhase('running');
    const sensor = source === 'camera' && frames.every((f) => f.pose);
    // Evenly spaced poses rely on capture order, which `frames` keeps.
    const payload = frames.map((f) => {
      const d = f.canvas.getContext('2d').getImageData(0, 0, f.canvas.width, f.canvas.height);
      return { data: d.data, width: d.width, height: d.height, pose: f.pose };
    });
    workerRef.current?.terminate();
    const w = new Worker(new URL('../../workers/orbit.worker.js', import.meta.url), { type: 'module' });
    workerRef.current = w;
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'stage') setStages((s) => ({ ...s, [m.key]: { status: m.status, message: m.message ?? s[m.key]?.message, progress: m.progress } }));
      else if (m.type === 'download') setDownload({ model: m.model, loaded: m.loaded, total: m.total });
      else if (m.type === 'result') {
        setDownload(null); setResult(m); setPhase('result'); setView('mesh');
        setTitle((t) => t || `${m.classes[1] === 'object' ? 'Object' : m.classes[1][0].toUpperCase() + m.classes[1].slice(1)} ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`);
        w.terminate(); workerRef.current = null;
      } else if (m.type === 'error') { setError(m.message); setPhase('review'); w.terminate(); workerRef.current = null; }
    };
    w.onerror = (e) => { setError(e.message || 'The 3D worker stopped unexpectedly. Try the Fast detail level.'); setPhase('review'); };
    const detail = DETAIL[opts.detail];
    w.postMessage({
      type: 'run', frames: payload,
      options: {
        fovDeg: opts.fovDeg, distance: opts.distance, poseSource: sensor ? 'sensor' : 'even',
        arcs: source === 'video' ? [360, 330, 300] : [360],
        resolution: detail.resolution, depthSize: detail.depthSize, depthCarve: opts.depthCarve, recognise: opts.recognise, flatBase: opts.flatBase,
        matte: detail.matte, device: user?.preferences?.aiDevice === 'webgpu' ? 'webgpu' : 'wasm',
      },
    }, payload.map((p) => p.data.buffer));
  };

  // ------------------------------------------------------------ preview
  useEffect(() => {
    if (phase !== 'result' || !result || !viewerEl.current) return;
    const v = new Viewer(viewerEl.current);
    viewerRef.current = v;
    v.setPoints(pointsObject(result.positions.slice(), result.colors.slice()));
    v.setMesh(meshObject({ positions: result.positions, faces: result.indices, colors: result.colors }));
    v.setLabels(result.labels, result.classes);
    v.setDetections(result.detections, false);
    // camera ring
    const cams = new THREE.Group();
    cams.name = 'voxa-cameras';
    const pts = result.cameras.map((c) => new THREE.Vector3(...c.position));
    if (pts.length > 2) cams.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color: 0xb8d0de, transparent: true, opacity: 0.6 })));
    const s = Math.max(result.info.size.x, result.info.size.y, result.info.size.z) * 0.05;
    result.cameras.forEach((c) => {
      const cone = new THREE.Mesh(new THREE.ConeGeometry(s * 0.6, s * 1.4, 4), new THREE.MeshBasicMaterial({ color: c.used ? 0xb8d0de : 0xff8c8c, wireframe: true }));
      cone.position.set(...c.position);
      cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), new THREE.Vector3(...c.forward)); // apex at the camera, opening towards the object
      cams.add(cone);
    });
    v.root.add(cams);
    v.showGrid(true);
    v.setMode('mesh');
    v.autoRotate = true;
    return () => { v.dispose(); viewerRef.current = null; };
  }, [phase, result]);

  useEffect(() => { viewerRef.current?.setMode(view); }, [view]);
  useEffect(() => {
    const v = viewerRef.current;
    const g = v?.root.getObjectByName('voxa-cameras');
    if (!g) return;
    g.visible = showCams;
    if (showCams) {
      // the camera ring is several times larger than the object: step back so it is all in view
      const ring = new THREE.Box3().setFromObject(g);
      const radius = ring.getSize(new THREE.Vector3()).length() / 2;
      const dir = v.camera.position.clone().sub(v.controls.target).normalize();
      v.camera.far = Math.max(v.camera.far, radius * 20);
      v.camera.updateProjectionMatrix();
      v.camera.position.copy(v.controls.target).addScaledVector(dir, radius * 2.4);
      v.controls.update();
    } else v.fit();
  }, [showCams, phase]);

  // ------------------------------------------------------------ save
  const save = async () => {
    setPhase('saving'); setError('');
    try {
      setSaveProgress({ pct: 2, label: 'Packing PLY' });
      const n = frames.length;
      const label = result.classes[1];
      const segModel = `${result.models.detect ? 'DETR ResNet-50 (COCO), multi-view vote' : 'none'}; silhouettes ${result.models.matte}`;
      const comments = [
        'voxa 360 object capture',
        `voxa_capture mode=camera-360 views=${n} fov=${opts.fovDeg} distance=${opts.distance} poses=${result.info.poseSource}`,
        `voxa_classes ${result.classes.map((c) => c.replace(/\|/g, '/')).join('|')}`,
        `voxa_seg_model ${segModel}`,
        `voxa_seg_note Object label from a pretrained 2D detector voted over several views; every point of the reconstructed object carries it.`,
      ];
      const ply = writePLY({ positions: result.positions, colors: result.colors, labels: result.labels, faces: result.indices, comments });
      const info = result.info;
      const metadata = {
        units: 'm', upAxis: 'y', device: navigator.userAgent.match(/iPhone|iPad|Android|Mac|Windows/)?.[0] || 'Browser camera',
        capturedAt: new Date().toISOString(), captureMode: 'camera-360', scaleSource: 'estimated',
        fovDeg: opts.fovDeg, subjectDistance: opts.distance,
        extra: { views: n, source, poseSource: info.poseSource, ignoredViews: info.ignoredViews || [], agreement: info.refinement || null },
      };
      const validation = await validateScanFile(ply, { name: 'capture.ply', metadata });
      if (!validation.passed) throw new Error('The generated scan failed validation: ' + validation.checks.filter((c) => !c.ok).map((c) => c.message).join('; '));
      setSaveProgress({ pct: 8, label: 'Building mesh file' });
      const meshGlb = await exportGLB(meshObject({ positions: result.positions, faces: result.indices, colors: result.colors }));
      const photoBlob = await new Promise((r) => frames[0].canvas.toBlob(r, 'image/jpeg', 0.88));
      const scan = await uploadAndRegister({
        buffer: ply, validation, user,
        form: { title, description: '', source: 'camera', metadata, fileName: 'capture.ply', tags: label !== 'object' ? [label] : [] },
        extras: [
          { kind: 'mesh', data: meshGlb, name: 'mesh.glb', contentType: 'model/gltf-binary' },
          { kind: 'photo', data: photoBlob, name: 'photo.jpg', contentType: 'image/jpeg' },
        ],
        ai: {
          detections: result.detections,
          capture: {
            method: 'multi-view-reconstruction', models: result.models, ms: result.ms, views: n, source,
            info: { ...info, poses: undefined }, cameras: result.cameras.map((c) => ({ p: c.position.map((v) => +v.toFixed(4)), used: c.used })),
          },
        },
        onProgress: (pct, l) => setSaveProgress({ pct: 10 + pct * 0.9, label: l }),
      });
      toast('360° capture saved');
      nav(`/scans/${scan._id}/process`, { replace: true });
    } catch (e) {
      setError(e.message); setPhase('result'); setSaveProgress(null);
    }
  };

  const reset = () => { stopCamera(); setFrames([]); setResult(null); setStages({}); setPhase('idle'); setLive(null); };
  const removeFrame = (i) => setFrames((f) => f.filter((_, k) => k !== i));

  // ------------------------------------------------------------ render
  const filled = new Set(frames.map((f) => f.segment));
  const overall = Math.round(STAGES.reduce((s, st) => {
    const x = stages[st.key];
    const p = !x ? 0 : x.status === 'done' || x.status === 'skipped' ? 1 : Math.min(1, x.progress || 0);
    return s + st.weight * p;
  }, 0) / STAGES.reduce((s, st) => s + st.weight, 0) * 100);
  const sizeCm = result ? ['x', 'z', 'y'].map((k) => (result.info.size[k] * 100).toFixed(1)) : null;
  const ignored = new Set(result?.info.ignoredViews || []);

  return (
    <>
      {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}
      {notice && (phase === 'running' || phase === 'result') && <div className="note-box small" style={{ marginBottom: 14 }}>{notice}</div>}

      {(phase === 'idle' || phase === 'live' || phase === 'importing') && (
        <div className="stack" style={{ maxWidth: 560, margin: '0 auto' }}>
          <div className="camera-stage">
            {phase === 'live' ? (
              <>
                <video ref={videoRef} playsInline muted autoPlay />
                <div className="reticle" />
                <div key={flash} className={flash ? 'shot-flash' : ''} />
                {needsTap && (
                  <button className="btn" style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }}
                    onClick={() => videoRef.current?.play().then(() => setNeedsTap(false)).catch((e) => setCamError('Could not show the camera: ' + e.message))}>
                    <Icon name="camera" /> Tap to show camera
                  </button>
                )}
                <div className="camera-hint">
                  {gyro === 'on'
                    ? frames.length ? (live && live.speed > MAX_SPEED ? 'Slow down a little' : 'Keep walking around the object') : 'Point at the object and tap the shutter to start'
                    : gyro === 'off' ? 'Take a photo, step about 15° around the object, repeat' : 'Starting motion sensors…'}
                </div>
                <div className="orbit-hud">
                  <OrbitRing filled={filled} current={gyro === 'on' && frames.length ? live?.segment ?? null : null} count={frames.length} />
                </div>
              </>
            ) : phase === 'importing' ? (
              <div className="viewer-loading">
                <div className="stack" style={{ alignItems: 'center', width: '70%' }}>
                  <span className="spinner" />
                  <span>Reading frames</span>
                  <Progress value={importPct * 100} />
                </div>
              </div>
            ) : (
              <div className="camera-empty">
                <div style={{ maxWidth: 320 }}>
                  <span className="liquid-icon cyan"><Icon name="rotate" /></span>
                  <b>Walk once around the object</b>
                  <span>Put it on a table with space around it, in good light. Keep it in the frame at about the same distance; the phone takes a photo every 15° by itself.</span>
                </div>
              </div>
            )}
          </div>
          {camError && <div className="error-box">{camError}</div>}
          {phase === 'live' ? (
            <div className="shutter-row">
              <button className="btn secondary" type="button" onClick={reset}>Cancel</button>
              <button className="shutter" aria-label="Take photo" onClick={() => shoot(false)}><span /></button>
              <button className="btn" type="button" onClick={finishLive} disabled={frames.length < 4}><Icon name="check" /> Done</button>
            </div>
          ) : (
            <div className="stack" style={{ gap: 10 }}>
              <button className="btn depth" onClick={startCamera} disabled={phase === 'importing'}><Icon name="camera" /> Start 360° capture</button>
              <div className="row">
                <button className="btn secondary" style={{ flex: 1 }} type="button" onClick={() => photosRef.current?.click()} disabled={phase === 'importing'}><Icon name="image" /> Choose photos</button>
                <button className="btn secondary" style={{ flex: 1 }} type="button" onClick={() => videoFileRef.current?.click()} disabled={phase === 'importing'}><Icon name="rotate" /> Choose a video</button>
              </div>
              <p className="tiny muted" style={{ margin: 0 }}>Photos: 1–48 shots of the object, in order around it (the AI uses 4; building on the phone needs {MIN_VIEWS}+). Video: one slow, full circle (15–30 s).</p>
            </div>
          )}
          {phase === 'live' && gyro === 'on' && (
            <label className="check" style={{ padding: 0 }}>
              <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
              <span><b>Automatic shutter</b><br /><span className="small muted">Takes a photo each time you reach an empty segment of the ring.</span></span>
            </label>
          )}
          <input ref={photosRef} type="file" accept="image/*" multiple hidden onChange={(e) => { importPhotos(e.target.files); e.target.value = ''; }} />
          <input ref={videoFileRef} type="file" accept="video/*" hidden onChange={(e) => { importVideo(e.target.files[0]); e.target.value = ''; }} />
        </div>
      )}

      {phase === 'airesult' && cloudModel && (
        <AIResult model={cloudModel} photos={cloudViews()} source="camera-360" onBack={() => setPhase('review')} />
      )}

      {(phase === 'review' || phase === 'running' || phase === 'cloud') && (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          <div className="panel stack">
            <div className="row between">
              <h3 style={{ margin: 0 }}>{frames.length} views</h3>
              <span className="pill">{source === 'camera' ? (frames.every((f) => f.pose) ? 'Gyroscope positions' : 'Positions solved') : source === 'video' ? 'From video' : 'From photos'}</span>
            </div>
            <div className="frame-grid">
              {frames.map((f, i) => (
                <div key={i} className="frame-cell">
                  <img src={f.thumb} alt={`View ${i + 1}`} />
                  {phase === 'review' && <button type="button" aria-label={`Remove view ${i + 1}`} onClick={() => removeFrame(i)}><Icon name="x" size={14} /></button>}
                </div>
              ))}
            </div>
            {method === 'phone' && frames.length < MIN_VIEWS && <div className="error-box">Building on this phone needs at least {MIN_VIEWS} views. 24 all the way around gives the best model.</div>}
          </div>
          <div className="stack">
            {phase === 'review' ? (
              <div className="panel stack">
                <div className="field"><span>Build with</span>
                  <Segmented label="Build with" value={method} onChange={setMethod}
                    options={[{ value: 'cloud', label: 'AI model (online)' }, { value: 'phone', label: 'This phone' }]} />
                  <small>{method === 'cloud'
                    ? 'Sends 4 photos from around the object to the TRELLIS AI, which cuts out the object and builds a clean, textured model of just that object (about 1 minute).'
                    : 'Builds the model on this phone from all the views: private and offline, but rougher.'}</small>
                </div>
                {method === 'cloud' && cloudFailure ? (
                  <div className="stack">
                    <div className="error-box"><b>The AI could not build this model.</b><br />{cloudFailure}</div>
                    <div className="row wrap">
                      <button className="btn depth" style={{ flex: 1 }} onClick={runCloud}><Icon name="refresh" /> Try AI again</button>
                      <button className="btn secondary" style={{ flex: 1 }} onClick={() => { setCloudFailure(''); setMethod('phone'); }} disabled={frames.length < MIN_VIEWS}>Build on this phone</button>
                    </div>
                    {frames.length < MIN_VIEWS && <p className="tiny muted" style={{ margin: 0 }}>Building on the phone needs at least {MIN_VIEWS} views.</p>}
                  </div>
                ) : method === 'cloud' ? (
                  <div className="row">
                    <button className="btn secondary" onClick={reset}>Start over</button>
                    <button className="btn depth" style={{ flex: 1 }} onClick={build} disabled={frames.length < 1}><Icon name="spark" /> Build 3D model</button>
                  </div>
                ) : <>
                <Field label={`Distance from the object: ${opts.distance.toFixed(2)} m`} hint="Sets the size of the model. You can calibrate it exactly later with a known length.">
                  <input className="range" type="range" min="0.2" max="2" step="0.05" value={opts.distance} onChange={(e) => setOpts({ ...opts, distance: +e.target.value })} />
                </Field>
                <div className="field"><span>Lens</span>
                  <Segmented label="Lens" value={opts.fovDeg} onChange={(v) => setOpts({ ...opts, fovDeg: v })}
                    options={[{ value: 69, label: 'Main 1×' }, { value: 106, label: 'Ultra wide 0.5×' }, { value: 40, label: 'Tele' }]} />
                </div>
                <div className="field"><span>Detail</span>
                  <Segmented label="Detail" value={opts.detail} onChange={(v) => setOpts({ ...opts, detail: v, depthCarve: depthDefault(v) })}
                    options={Object.entries(DETAIL).map(([value, d]) => ({ value, label: d.label }))} />
                </div>
                <hr className="divider" style={{ margin: '4px 0' }} />
                <label className="check"><input type="checkbox" checked={opts.depthCarve} onChange={(e) => setOpts({ ...opts, depthCarve: e.target.checked })} />
                  <span><b>Depth carving</b><br /><span className="small muted">Depth Anything V2 on every view recovers hollow and concave parts (cups, bowls, gaps) that outlines alone cannot see.{gpu ? '' : ' Adds about a minute on this device; turn on WebGPU in Profile to speed it up.'}</span></span></label>
                <label className="check"><input type="checkbox" checked={opts.recognise} onChange={(e) => setOpts({ ...opts, recognise: e.target.checked })} />
                  <span><b>Recognise the object</b><br /><span className="small muted">DETR (COCO) names the object and adds a 3D box.</span></span></label>
                <label className="check"><input type="checkbox" checked={opts.flatBase} onChange={(e) => setOpts({ ...opts, flatBase: e.target.checked })} />
                  <span><b>Object stands on a surface</b><br /><span className="small muted">Gives the model a flat base. Cameras above an object never see under it.</span></span></label>
                <p className="tiny muted" style={{ margin: 0 }}>
                  Background removal uses {DETAIL[opts.detail].matte === 'fast' ? 'U²-Net-p (4 MB)' : DETAIL[opts.detail].matte === 'isnet' ? 'ISNet (42 MB, slower)' : 'ISNet with WebGPU, otherwise U²-Net-p'}. Models download once and are cached on the device.
                  {source !== 'camera' || !frames.every((f) => f.pose) ? ' Camera positions are solved from the outlines, so keep the photos in the order they were taken.' : ''}
                </p>
                <div className="row">
                  <button className="btn secondary" onClick={reset}>Start over</button>
                  <button className="btn depth" style={{ flex: 1 }} onClick={build} disabled={frames.length < MIN_VIEWS}><Icon name="spark" /> Build 3D model</button>
                </div>
                </>}
              </div>
            ) : phase === 'cloud' ? (
              <div className="panel ai-build">
                <div className="ai-orb" aria-hidden="true"><i /><i /><i /><span className="cube"><Icon name="cube" /></span></div>
                <h3 style={{ margin: 0 }}>AI is building your 3D model</h3>
                <div className="status" role="status">{cloudStatus}</div>
                <p className="tiny muted" style={{ margin: 0, maxWidth: '36ch' }}>Usually under a minute. Keep this page open.</p>
              </div>
            ) : (
              <div className="panel">
                <div className="row between"><h3 style={{ margin: 0 }}>Building your model</h3><span className="num muted small">{overall}%</span></div>
                <div style={{ margin: '10px 0 4px' }}><Progress value={overall} /></div>
                <ul className="stages" style={{ marginTop: 8 }}>
                  {STAGES.map(({ key, label }) => {
                    const s = stages[key];
                    const status = s ? (s.status === 'done' ? 'done' : s.status === 'skipped' ? 'skipped' : 'running') : 'pending';
                    return (
                      <li key={key} className={status}>
                        <span className="node" />
                        <div><div className="label">{label}</div>{s?.message && <div className="msg">{s.message}</div>}</div>
                        <span className="pct">{status === 'done' ? 'Done' : status === 'skipped' ? 'Off' : status === 'running' && s.progress ? `${Math.round(s.progress * 100)}%` : ''}</span>
                      </li>
                    );
                  })}
                </ul>
                {download && (
                  <div className="stack" style={{ gap: 6, marginTop: 8 }}>
                    <div className="row between tiny muted"><span>Downloading {download.model.split('/')[1]}</span><span className="num">{(download.loaded / 1048576).toFixed(1)} / {(download.total / 1048576).toFixed(1)} MB</span></div>
                    <Progress value={(download.loaded / download.total) * 100} />
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {(phase === 'result' || phase === 'saving') && result && (
        <div className="viewer-layout">
          <div className="viewer-stage stage-dark">
            <div ref={viewerEl} className="viewer-canvas" />
            <div className="viewer-toolbar">
              <Segmented dark label="View" value={view} onChange={setView} options={[
                { value: 'mesh', label: 'Surface' }, { value: 'rgb', label: 'Points' }, { value: 'height', label: 'Height' },
              ]} />
              <button type="button" className={`icon-btn${showCams ? ' on' : ''}`} aria-pressed={showCams} title="Show camera positions" onClick={() => setShowCams((s) => !s)}><Icon name="camera" /></button>
            </div>
          </div>
          <div className="panel stack">
            <h3>Save this capture</h3>
            <dl className="kv">
              <dt>Object</dt><dd>{result.classes[1]}{result.detections[0]?.score < 1 ? ` (${Math.round(result.detections[0].score * 100)}%)` : ''}</dd>
              <dt>Size</dt><dd className="num">{sizeCm[0]} × {sizeCm[1]} × {sizeCm[2]} cm</dd>
              <dt>Views</dt><dd>{frames.length - ignored.size} of {frames.length} used{ignored.size ? ` (${ignored.size} left out)` : ''}</dd>
              <dt>Positions</dt><dd>{result.info.poseSource === 'gyroscope' ? 'Gyroscope' : `Solved (${result.info.solved?.direction}, ${Math.abs(result.info.solved?.pitch)}° above)`}</dd>
              {result.info.refinement && <><dt>Agreement</dt><dd className="num">{Math.round(result.info.refinement.before * 100)}% → {Math.round(result.info.refinement.after * 100)}%</dd></>}
              <dt>Mesh</dt><dd className="num">{(result.positions.length / 3).toLocaleString()} vertices · {(result.indices.length / 3).toLocaleString()} triangles</dd>
              <dt>Built in</dt><dd className="num">{(result.ms / 1000).toFixed(1)} s</dd>
            </dl>
            {result.info.refinement && result.info.refinement.after < 0.8 && (
              <div className="error-box">The views did not line up well ({Math.round(result.info.refinement.after * 100)}%). For a better model, keep the object centred at the same distance and move evenly around it.</div>
            )}
            <details>
              <summary className="small" style={{ cursor: 'pointer', fontWeight: 600 }}>AI cut-outs</summary>
              <div className="frame-grid" style={{ marginTop: 10 }}>
                {frames.map((f, i) => <Cutout key={i} src={f.thumb} mask={result.thumbs[i]} ignored={ignored.has(i)} />)}
              </div>
            </details>
            <Field label="Title"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
            {saveProgress ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="row between small"><b>{saveProgress.label}</b><span className="num muted">{Math.round(saveProgress.pct)}%</span></div>
                <Progress value={saveProgress.pct} />
              </div>
            ) : (
              <div className="row">
                <button className="btn secondary" onClick={() => setPhase('review')}>Adjust</button>
                <button className="btn" style={{ flex: 1 }} onClick={save} disabled={!title.trim() || result.positions.length < 300}><Icon name="check" /> Save and process</button>
              </div>
            )}
            <p className="tiny muted" style={{ margin: 0 }}>The size comes from the distance you set. Use “Calibrate scale” in the measure tab with something of known length for exact numbers.</p>
          </div>
        </div>
      )}
    </>
  );
}
