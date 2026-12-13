// M1 substitute – single-photo depth capture (best for room corners and scenes). One photo is
// turned into 3D with a monocular depth network, and pretrained 2D segmentation / detection
// results are lifted onto the 3D points.
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import * as THREE from 'three';
import Icon from '../../components/Icon.jsx';
import { Field, Progress, Segmented } from '../../components/UI.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { Viewer } from '../../lib/three/Viewer.js';
import { pointsObject, texturedMeshObject, exportGLB } from '../../lib/three/build.js';
import { writePLY } from '../../lib/ply.js';
import { validateScanFile, uploadAndRegister } from '../../lib/scanCreate.js';
import { generateObject, cloudEnabled } from '../../lib/ai/cloud3d.js';
import { loadGlbModel } from '../../lib/three/glbModel.js';
import AIResult from './AIResult.jsx';

const MODEL_SIDE = 512; // pixels on the long side fed to the networks
const TEXTURE_SIDE = 1280;

function drawScaled(source, w, h, maxSide) {
  const s = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext('2d').drawImage(source, 0, 0, c.width, c.height);
  return c;
}

const STAGE_LABELS = { depth: 'Depth estimation', segment: 'Semantic segmentation', build: 'Build 3D points and mesh', detect: 'Object detection' };

export default function PhotoCapture() {
  const { user } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const fileRef = useRef(null);
  const viewerEl = useRef(null);
  const viewerRef = useRef(null);
  const workerRef = useRef(null);

  const [phase, setPhase] = useState('idle'); // idle | live | review | running | result | saving
  const [camError, setCamError] = useState('');
  const [needsTap, setNeedsTap] = useState(false);
  const [photo, setPhoto] = useState(null); // { url, texture: canvas, input: canvas }
  const [opts, setOpts] = useState({ subjectDistance: 1.2, depthRatio: 3, fovDeg: 69, segment: true, detect: true, maxGrid: 256 });
  const [stages, setStages] = useState({});
  const [download, setDownload] = useState(null);
  const [result, setResult] = useState(null);
  const [view, setView] = useState('points');
  const [title, setTitle] = useState('');
  const [saveProgress, setSaveProgress] = useState(null);
  const [error, setError] = useState('');
  const [target, setTarget] = useState('object'); // object = model just the object; scene = depth relief of everything
  const [cloudStatus, setCloudStatus] = useState('');
  const [cloudModel, setCloudModel] = useState(null);
  const [notice, setNotice] = useState('');
  const [cloudFailure, setCloudFailure] = useState('');

  const stopCamera = () => { streamRef.current?.getTracks().forEach((t) => t.stop()); streamRef.current = null; };
  useEffect(() => () => { stopCamera(); workerRef.current?.terminate(); viewerRef.current?.dispose(); }, []);

  const startCamera = async () => {
    setCamError('');
    if (!navigator.mediaDevices?.getUserMedia) {
      setCamError(window.isSecureContext ? 'This browser cannot open the camera. Use "Choose a photo" instead.' : 'The camera only works over HTTPS. Open the deployed Vercel URL, or use "Choose a photo".');
      return;
    }
    try {
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1440 } }, audio: false,
        });
      } catch (e) {
        if (e.name !== 'OverconstrainedError' && e.name !== 'NotReadableError') throw e;
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      }
      streamRef.current = stream;
      setPhase('live'); // the <video> element is attached to the stream in the effect below, after it exists
    } catch (e) {
      setCamError(e.name === 'NotAllowedError' ? 'Camera access was blocked. Allow it in Settings › Safari › Camera (or Settings › Apps › Safari), or choose a photo instead.' : `Could not open the camera: ${e.message}`);
    }
  };

  // Attach the stream once React has rendered the <video> element (iOS Safari needs muted + playsinline)
  useEffect(() => {
    if (phase !== 'live') return;
    const v = videoRef.current;
    const stream = streamRef.current;
    if (!v || !stream) return;
    v.muted = true;
    v.setAttribute('muted', '');
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.srcObject = stream;
    const tryPlay = () => v.play().then(() => setNeedsTap(false)).catch(() => setNeedsTap(true));
    if (v.readyState >= 1) tryPlay(); else v.onloadedmetadata = tryPlay;
    return () => { v.onloadedmetadata = null; };
  }, [phase]);

  const acceptImage = (source, w, h) => {
    const texture = drawScaled(source, w, h, TEXTURE_SIDE);
    const input = drawScaled(source, w, h, MODEL_SIDE);
    setPhoto({ url: texture.toDataURL('image/jpeg', 0.85), texture, input });
    setPhase('review');
    setResult(null);
  };

  const shoot = () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) { toast('The camera is still starting. Try again in a moment.', 'bad'); return; }
    acceptImage(v, v.videoWidth, v.videoHeight);
    stopCamera();
  };

  const pickPhoto = (f) => {
    if (!f) return;
    const img = new Image();
    img.onload = () => { acceptImage(img, img.naturalWidth, img.naturalHeight); URL.revokeObjectURL(img.src); };
    img.onerror = () => toast('That image could not be opened.', 'bad');
    img.src = URL.createObjectURL(f);
  };

  const build = () => {
    setNotice('');
    if (target === 'scene') return run();
    return cloudEnabled() ? runCloud() : run({ cutout: true, depthRatio: 1.6 });
  };

  // Object mode: the AI image-to-3D service builds a closed, textured model of just the object.
  // If it is unavailable, the phone builds a cut-out depth relief of the object instead.
  const runCloud = async () => {
    setError(''); setCloudFailure(''); setCloudStatus('Preparing the photo'); setPhase('cloud');
    try {
      const blob = await new Promise((r) => photo.texture.toBlob(r, 'image/jpeg', 0.92));
      const r = await generateObject([blob], { onStatus: setCloudStatus });
      setCloudStatus('Preparing the model');
      const m = await loadGlbModel(r.glb, { unitHeight: true });
      setCloudModel({ ...m, service: r.service, space: r.space, views: r.views, ms: r.ms });
      setPhase('airesult');
    } catch (e) {
      // Say why, and let the user choose: the on-phone relief only shows the front of the object.
      setCloudFailure(e.message || String(e));
      setPhase('review');
    }
  };

  const run = (override = {}) => {
    setError(''); setStages({}); setDownload(null); setPhase('running');
    const ctx = photo.input.getContext('2d');
    const imgData = ctx.getImageData(0, 0, photo.input.width, photo.input.height);
    workerRef.current?.terminate();
    const w = new Worker(new URL('../../workers/ai.worker.js', import.meta.url), { type: 'module' });
    workerRef.current = w;
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'stage') setStages((s) => ({ ...s, [m.key]: { status: m.status, message: m.message } }));
      else if (m.type === 'download') setDownload({ kind: m.kind, model: m.model, loaded: m.loaded, total: m.total });
      else if (m.type === 'result') { setDownload(null); setResult(m); setPhase('result'); setTitle((t) => t || `Capture ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`); }
      else if (m.type === 'error') { setError(m.message); setPhase('review'); }
    };
    w.onerror = (e) => { setError(e.message || 'The AI worker stopped unexpectedly. Try a smaller detail level.'); setPhase('review'); };
    w.postMessage({
      type: 'run',
      image: { data: imgData.data, width: imgData.width, height: imgData.height },
      options: { ...opts, ...override, device: user?.preferences?.aiDevice === 'webgpu' ? 'webgpu' : 'wasm' },
    });
  };

  // 3D preview of the result
  useEffect(() => {
    if (phase !== 'result' || !result || !viewerEl.current) return;
    const v = new Viewer(viewerEl.current);
    viewerRef.current = v;
    v.setPoints(pointsObject(result.positions.slice(), result.colors.slice()));
    v.setMesh(texturedMeshObject(result, photo.texture));
    if (result.labels) v.setLabels(result.labels, result.classes);
    v.setDetections(result.detections, true);
    v.showGrid(false);
    v.frontView();
    const yaw = new THREE.Euler(0, 0.35, 0);
    v.root.rotation.copy(yaw);
    return () => { v.dispose(); viewerRef.current = null; };
  }, [phase, result, photo]);

  useEffect(() => { viewerRef.current?.setMode(view === 'mesh' ? 'mesh' : view === 'labels' ? 'labels' : 'rgb'); }, [view]);

  const save = async () => {
    setPhase('saving'); setError('');
    try {
      setSaveProgress({ pct: 2, label: 'Packing PLY' });
      const comments = [
        'voxa camera depth capture',
        `voxa_capture fov=${opts.fovDeg} subject=${opts.subjectDistance} ratio=${opts.depthRatio}`,
      ];
      if (result.labels && result.classes) {
        comments.push(`voxa_classes ${result.classes.map((c) => c.replace(/\|/g, '/')).join('|')}`);
        comments.push(`voxa_seg_model ${result.models.segment || 'SegFormer-B0 ADE20K'}`);
      }
      const ply = writePLY({ positions: result.positions, colors: result.colors, labels: result.labels, comments });
      const metadata = {
        units: 'm', upAxis: 'y', device: navigator.userAgent.match(/iPhone|iPad|Android|Mac|Windows/)?.[0] || 'Browser camera',
        capturedAt: new Date().toISOString(), captureMode: 'camera-depth', scaleSource: 'estimated',
        fovDeg: opts.fovDeg, subjectDistance: opts.subjectDistance,
      };
      const validation = await validateScanFile(ply, { name: 'capture.ply', metadata });
      if (!validation.passed) throw new Error('The generated scan failed validation: ' + validation.checks.filter((c) => !c.ok).map((c) => c.message).join('; '));
      setSaveProgress({ pct: 8, label: 'Building textured mesh' });
      const meshGlb = await exportGLB(texturedMeshObject(result, photo.texture));
      const photoBlob = await new Promise((r) => photo.texture.toBlob(r, 'image/jpeg', 0.88));
      const scan = await uploadAndRegister({
        buffer: ply, validation, user,
        form: { title, description: '', source: 'camera', metadata, fileName: 'capture.ply' },
        extras: [
          { kind: 'mesh', data: meshGlb, name: 'mesh.glb', contentType: 'model/gltf-binary' },
          { kind: 'photo', data: photoBlob, name: 'photo.jpg', contentType: 'image/jpeg' },
        ],
        ai: {
          detections: result.detections,
          capture: { models: result.models, camera: result.camera, ms: result.ms, method: 'monocular-depth' },
        },
        onProgress: (pct, label) => setSaveProgress({ pct: 10 + pct * 0.9, label }),
      });
      toast('Capture saved');
      nav(`/scans/${scan._id}/process`, { replace: true });
    } catch (e) {
      setError(e.message);
      setPhase('result');
      setSaveProgress(null);
    }
  };

  const reset = () => { setPhoto(null); setResult(null); setPhase('idle'); setStages({}); };

  return (
    <>
      {error && <div className="error-box" role="alert" style={{ marginBottom: 14 }}>{error}</div>}

      {(phase === 'idle' || phase === 'live') && (
        <div className="stack" style={{ maxWidth: 560, margin: '0 auto' }}>
          <div className="camera-stage">
            {phase === 'live' ? (
              <>
                <video ref={videoRef} playsInline muted autoPlay />
                <div className="reticle" />
                {needsTap && (
                  <button className="btn" style={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)' }}
                    onClick={() => videoRef.current?.play().then(() => setNeedsTap(false)).catch((e) => setCamError('Could not show the camera: ' + e.message))}>
                    <Icon name="camera" /> Tap to show camera
                  </button>
                )}
                <div className="camera-hint">Keep the subject inside the frame, about an arm’s length away</div>
              </>
            ) : (
              <div className="camera-empty">
                <div style={{ maxWidth: 320 }}>
                  <span className="liquid-icon"><Icon name="camera" /></span>
                  <b>Photograph one object</b>
                  <span>Fill most of the frame with the whole object, from slightly above, against a plain background. AI builds the full 3D model, back included.</span>
                </div>
              </div>
            )}
          </div>
          {camError && <div className="error-box">{camError}</div>}
          <div className="shutter-row">
            <button className="btn secondary" type="button" onClick={() => fileRef.current?.click()}><Icon name="image" /> Choose a photo</button>
            {phase === 'live'
              ? <button className="shutter" aria-label="Take photo" onClick={shoot}><span /></button>
              : <button className="btn" onClick={startCamera}><Icon name="camera" /> Open camera</button>}
            {/* no `capture` attribute: iOS then offers Photo Library, Take Photo or Choose File */}
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { pickPhoto(e.target.files[0]); e.target.value = ''; }} />
          </div>
        </div>
      )}

      {notice && (phase === 'running' || phase === 'result') && <div className="note-box small" style={{ marginBottom: 14 }}>{notice}</div>}

      {phase === 'airesult' && cloudModel && (
        <AIResult model={cloudModel} photos={[photo.texture]} source="photo" onBack={() => setPhase('review')} />
      )}

      {(phase === 'review' || phase === 'running' || phase === 'cloud') && photo && (
        <div className="grid-2" style={{ alignItems: 'start' }}>
          <div className="camera-stage" style={{ aspectRatio: `${photo.texture.width} / ${photo.texture.height}` }}>
            <img src={photo.url} alt="Captured photo" />
          </div>
          <div className="stack">
            {phase === 'cloud' ? (
              <div className="panel ai-build">
                <div className="ai-orb" aria-hidden="true"><i /><i /><i /><span className="cube"><Icon name="cube" /></span></div>
                <h3 style={{ margin: 0 }}>AI is building your 3D model</h3>
                <div className="status" role="status">{cloudStatus}</div>
                <p className="tiny muted" style={{ margin: 0, maxWidth: '36ch' }}>Usually under a minute. Keep this page open.</p>
              </div>
            ) : phase === 'review' && target === 'object' ? (
              <div className="panel stack">
                <div className="field"><span>What to build</span>
                  <Segmented label="What to build" value={target} onChange={setTarget} options={[{ value: 'object', label: 'The object' }, { value: 'scene', label: 'Whole scene' }]} />
                  <small>{cloudEnabled()
                    ? 'The photo goes to the TRELLIS AI, which removes the background and builds a complete, textured 3D model of just the object, back included (about 1 minute).'
                    : 'Online AI is switched off in Profile, so the phone cuts the object out of the photo and builds a depth relief of its front side.'}</small>
                </div>
                {cloudFailure ? (
                  <div className="stack">
                    <div className="error-box"><b>The AI could not build this model.</b><br />{cloudFailure}</div>
                    <div className="row wrap">
                      <button className="btn depth" style={{ flex: 1 }} onClick={runCloud}><Icon name="refresh" /> Try AI again</button>
                      <button className="btn secondary" style={{ flex: 1 }} onClick={() => { setCloudFailure(''); run({ cutout: true, depthRatio: 1.6 }); }}>Front-side relief on this phone</button>
                    </div>
                  </div>
                ) : (
                  <div className="row">
                    <button className="btn secondary" onClick={reset}>Retake</button>
                    <button className="btn depth" style={{ flex: 1 }} onClick={build}><Icon name="spark" /> Build 3D model</button>
                  </div>
                )}
              </div>
            ) : phase === 'review' ? (
              <div className="panel stack">
                <div className="field"><span>What to build</span>
                  <Segmented label="What to build" value={target} onChange={setTarget} options={[{ value: 'object', label: 'The object' }, { value: 'scene', label: 'Whole scene' }]} />
                  <small>Depth relief of everything in the photo: best for the corner of a room.</small>
                </div>
                <Field label={`Distance to the subject: ${opts.subjectDistance.toFixed(1)} m`} hint="Sets the scale of the model. You can calibrate it exactly later with a known length.">
                  <input className="range" type="range" min="0.3" max="5" step="0.1" value={opts.subjectDistance} onChange={(e) => setOpts({ ...opts, subjectDistance: +e.target.value })} />
                </Field>
                <div className="field"><span>Scene depth</span>
                  <Segmented label="Scene depth" value={opts.depthRatio} onChange={(v) => setOpts({ ...opts, depthRatio: v })}
                    options={[{ value: 1.6, label: 'Object' }, { value: 3, label: 'Corner' }, { value: 6, label: 'Whole room' }]} />
                </div>
                <div className="field"><span>Lens</span>
                  <Segmented label="Lens" value={opts.fovDeg} onChange={(v) => setOpts({ ...opts, fovDeg: v })}
                    options={[{ value: 69, label: 'Main 1×' }, { value: 106, label: 'Ultra wide 0.5×' }, { value: 40, label: 'Tele' }]} />
                </div>
                <div className="field"><span>Detail</span>
                  <Segmented label="Detail" value={opts.maxGrid} onChange={(v) => setOpts({ ...opts, maxGrid: v })}
                    options={[{ value: 160, label: 'Fast' }, { value: 256, label: 'Balanced' }, { value: 384, label: 'High' }]} />
                </div>
                <hr className="divider" style={{ margin: '4px 0' }} />
                <label className="check"><input type="checkbox" checked={opts.segment} onChange={(e) => setOpts({ ...opts, segment: e.target.checked })} />
                  <span><b>Semantic segmentation</b><br /><span className="small muted">Labels every point (wall, floor, chair, table…) with SegFormer trained on ADE20K.</span></span></label>
                <label className="check"><input type="checkbox" checked={opts.detect} onChange={(e) => setOpts({ ...opts, detect: e.target.checked })} />
                  <span><b>Object detection</b><br /><span className="small muted">Finds objects with DETR (COCO) and turns them into 3D boxes.</span></span></label>
                <p className="tiny muted" style={{ margin: 0 }}>Models download once (about 30–70 MB in total) and are cached on the device.</p>
                <div className="row">
                  <button className="btn secondary" onClick={reset}>Retake</button>
                  <button className="btn depth" style={{ flex: 1 }} onClick={build}><Icon name="spark" /> Build 3D model</button>
                </div>
              </div>
            ) : (
              <div className="panel">
                <h3>Building your model</h3>
                <ul className="stages" style={{ marginTop: 8 }}>
                  {['depth', 'segment', 'build', 'detect'].map((k) => {
                    const s = stages[k];
                    const status = s ? (s.status === 'done' ? 'done' : s.status === 'skipped' ? 'skipped' : 'running') : 'pending';
                    return (
                      <li key={k} className={status}>
                        <span className="node" />
                        <div><div className="label">{STAGE_LABELS[k]}</div>{s?.message && <div className="msg">{s.message}</div>}</div>
                        <span className="pct">{status === 'done' ? 'Done' : status === 'skipped' ? 'Off' : ''}</span>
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
                { value: 'points', label: 'Points' }, { value: 'mesh', label: 'Surface' },
                { value: 'labels', label: 'Labels', disabled: !result.labels },
              ]} />
            </div>
          </div>
          <div className="panel stack">
            <h3>Save this capture</h3>
            <p className="small muted" style={{ margin: 0 }}>
              {(result.positions.length / 3).toLocaleString()} points · {result.detections.length} objects · built in {(result.ms / 1000).toFixed(1)} s
            </p>
            <Field label="Title"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
            {saveProgress ? (
              <div className="stack" style={{ gap: 6 }}>
                <div className="row between small"><b>{saveProgress.label}</b><span className="num muted">{Math.round(saveProgress.pct)}%</span></div>
                <Progress value={saveProgress.pct} />
              </div>
            ) : (
              <div className="row">
                <button className="btn secondary" onClick={() => setPhase('review')}>Adjust</button>
                <button className="btn" style={{ flex: 1 }} onClick={save} disabled={!title.trim()}><Icon name="check" /> Save and process</button>
              </div>
            )}
            <p className="tiny muted" style={{ margin: 0 }}>Sizes from a single photo are estimates. Use “Calibrate scale” in the measure tab with something of known length for exact numbers.</p>
          </div>
        </div>
      )}
    </>
  );
}