// Preview and save screen for a model built by the AI image-to-3D service (lib/ai/cloud3d.js).
// The model arrives without a real size, so the user enters the object's real height; every point,
// the mesh and all measurements are scaled to it (it can still be calibrated later).
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Icon from '../../components/Icon.jsx';
import { Field, Progress, Segmented } from '../../components/UI.jsx';
import { useToast } from '../../components/Toast.jsx';
import { useAuth } from '../../lib/auth.jsx';
import { Viewer } from '../../lib/three/Viewer.js';
import { pointsObject, exportGLB } from '../../lib/three/build.js';
import { writePLY } from '../../lib/ply.js';
import { validateScanFile, uploadAndRegister } from '../../lib/scanCreate.js';
import { orientedBox } from '../../lib/orbit/geometry.js';

/**
 * @param {object} p
 * @param {{ object, size, positions, colors, service, space, views, ms }} p.model  unit-height model
 * @param {HTMLCanvasElement[]} p.photos  the photos that were sent (first = main view)
 * @param {'camera-360'|'photo'} p.source
 * @param {() => void} p.onBack
 */
export default function AIResult({ model, photos, source, onBack }) {
  const { user } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const viewerEl = useRef(null);
  const viewerRef = useRef(null);
  const [view, setView] = useState('mesh');
  const [heightCm, setHeightCm] = useState(25);
  const [label, setLabel] = useState(undefined); // undefined = still recognising, null = unknown
  const [title, setTitle] = useState('');
  const [saveProgress, setSaveProgress] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const v = new Viewer(viewerEl.current);
    viewerRef.current = v;
    v.setPoints(pointsObject(model.positions.slice(), model.colors.slice()));
    v.setMesh(model.object);
    v.setMode('mesh');
    v.showGrid(true);
    v.autoRotate = true;
    return () => { v.root.remove(model.object); v.dispose(); viewerRef.current = null; };
  }, [model]);
  useEffect(() => { viewerRef.current?.setMode(view); }, [view]);

  // Name the object with DETR on the photos (in the background; saving does not wait for it)
  useEffect(() => {
    const w = new Worker(new URL('../../workers/orbit.worker.js', import.meta.url), { type: 'module' });
    const frames = photos.slice(0, 2).map((c) => {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height);
      return { data: d.data, width: d.width, height: d.height };
    });
    w.onmessage = (e) => { if (e.data.type === 'label') { setLabel(e.data.label || null); w.terminate(); } };
    w.onerror = () => { setLabel(null); w.terminate(); };
    w.postMessage({ type: 'recognise', frames, options: { device: user?.preferences?.aiDevice === 'webgpu' ? 'webgpu' : 'wasm' } }, frames.map((f) => f.data.buffer));
    return () => w.terminate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  useEffect(() => {
    const name = label ? label[0].toUpperCase() + label.slice(1) : 'Object';
    setTitle((t) => (!t || /^(Object|[A-Z][a-z ]+) \d/.test(t) ? `${name} ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : t));
  }, [label]);

  const h = Math.max(0.5, heightCm) / 100;
  const dims = ['x', 'z', 'y'].map((k) => (model.size[k] * h * 100).toFixed(1));

  const save = async () => {
    setError('');
    try {
      setSaveProgress({ pct: 2, label: 'Packing PLY' });
      const n = model.positions.length / 3;
      const P = new Float32Array(model.positions.length);
      for (let i = 0; i < P.length; i++) P[i] = model.positions[i] * h;
      const name = label || 'object';
      const labels = new Uint8Array(n).fill(1);
      const ply = writePLY({
        positions: P, colors: model.colors, labels,
        comments: [
          'voxa ai image-to-3d capture',
          `voxa_capture mode=ai-image-to-3d service=${model.service} views=${model.views} height_cm=${heightCm}`,
          `voxa_classes unlabelled|${name.replace(/\|/g, '/')}`,
          `voxa_seg_model ${model.service} (Hugging Face) + DETR ResNet-50 (COCO)`,
          'voxa_seg_note The object was modelled by an AI image-to-3D network from the photos (background removed); its name comes from a pretrained 2D detector.',
        ],
      });
      const metadata = {
        units: 'm', upAxis: 'y', device: navigator.userAgent.match(/iPhone|iPad|Android|Mac|Windows/)?.[0] || 'Browser camera',
        capturedAt: new Date().toISOString(), captureMode: 'ai-image-to-3d', scaleSource: 'estimated',
        extra: { service: model.service, space: model.space, views: model.views, source, heightCm },
      };
      const validation = await validateScanFile(ply, { name: 'capture.ply', metadata });
      if (!validation.passed) throw new Error('The generated scan failed validation: ' + validation.checks.filter((c) => !c.ok).map((c) => c.message).join('; '));
      setSaveProgress({ pct: 6, label: 'Building mesh file' });
      const copy = model.object.clone();
      copy.scale.setScalar(h);
      const meshGlb = await exportGLB(copy);
      const photoBlob = await new Promise((r) => photos[0].toBlob(r, 'image/jpeg', 0.88));
      const scan = await uploadAndRegister({
        buffer: ply, validation, user,
        form: { title, description: '', source: 'camera', metadata, fileName: 'capture.ply', tags: label ? [label] : [] },
        extras: [
          { kind: 'mesh', data: meshGlb, name: 'mesh.glb', contentType: 'model/gltf-binary' },
          { kind: 'photo', data: photoBlob, name: 'photo.jpg', contentType: 'image/jpeg' },
        ],
        ai: {
          detections: [orientedBox(P, name, 1, 'ai-image-to-3d')],
          capture: { method: 'ai-image-to-3d', service: model.service, space: model.space, views: model.views, ms: model.ms, source },
        },
        onProgress: (pct, l) => setSaveProgress({ pct: 10 + pct * 0.9, label: l }),
      });
      toast('Model saved');
      nav(`/scans/${scan._id}/process`, { replace: true });
    } catch (e) {
      setError(e.message); setSaveProgress(null);
    }
  };

  return (
    <div className="viewer-layout">
      <div className="viewer-stage stage-dark">
        <div ref={viewerEl} className="viewer-canvas" />
        <div className="viewer-toolbar">
          <Segmented dark label="View" value={view} onChange={setView} options={[{ value: 'mesh', label: 'Surface' }, { value: 'rgb', label: 'Points' }]} />
        </div>
      </div>
      <div className="panel stack">
        <h3>Save this model</h3>
        {error && <div className="error-box" role="alert">{error}</div>}
        <dl className="kv">
          <dt>Object</dt><dd>{label === undefined ? 'Recognising…' : label || 'object'}</dd>
          <dt>Built by</dt><dd>{model.service} AI from {model.views} photo{model.views === 1 ? '' : 's'}</dd>
          <dt>Size</dt><dd className="num">{dims[0]} × {dims[1]} × {dims[2]} cm</dd>
          <dt>Time</dt><dd className="num">{(model.ms / 1000).toFixed(0)} s</dd>
        </dl>
        <Field label="Real height of the object (cm)" hint="AI models have no real size. Measure the object's height once; every size and measurement follows it.">
          <input className="input" type="number" inputMode="decimal" min="0.5" max="500" step="0.5" value={heightCm} onChange={(e) => setHeightCm(+e.target.value)} />
        </Field>
        <Field label="Title"><input className="input" value={title} onChange={(e) => setTitle(e.target.value)} /></Field>
        {saveProgress ? (
          <div className="stack" style={{ gap: 6 }}>
            <div className="row between small"><b>{saveProgress.label}</b><span className="num muted">{Math.round(saveProgress.pct)}%</span></div>
            <Progress value={saveProgress.pct} />
          </div>
        ) : (
          <div className="row">
            <button className="btn secondary" onClick={onBack}>Back</button>
            <button className="btn" style={{ flex: 1 }} onClick={save} disabled={!title.trim() || !(heightCm > 0)}><Icon name="check" /> Save and process</button>
          </div>
        )}
        <p className="tiny muted" style={{ margin: 0 }}>The photos were sent to Hugging Face to build this model. Parts the camera never saw (such as the underside) are completed by the AI.</p>
      </div>
    </div>
  );
}
