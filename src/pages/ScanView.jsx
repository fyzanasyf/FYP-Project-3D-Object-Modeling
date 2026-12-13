// Scan viewer: M8 visualisation, M10 measurement, M11–M13 AI results, scan details (M7).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import Icon from '../components/Icon.jsx';
import { Field, Segmented, Sheet, StatusPill } from '../components/UI.jsx';
import { useToast } from '../components/Toast.jsx';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { Viewer } from '../lib/three/Viewer.js';
import { loadGLB, findFirst, pointsObject } from '../lib/three/build.js';
import { sampleSurface } from '../lib/three/glbModel.js';
import { classColor, prettyClass } from '../lib/processing/labels.js';
import { bytes, distance, num, when, SOURCE_LABEL } from '../lib/format.js';

const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const METHOD_LABEL = {
  'pretrained-2d-lifted': 'Pretrained network, lifted to 3D',
  'geometric-baseline': 'Geometric baseline',
  'detr-2d-lifted': 'DETR, lifted to 3D',
  'geometric-clustering': 'Geometric clustering',
};

export default function ScanView() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const stageEl = useRef(null);
  const viewerRef = useRef(null);
  const [data, setData] = useState(null);
  const [measurements, setMeasurements] = useState([]);
  const [loadState, setLoadState] = useState('Loading model');
  const [error, setError] = useState('');
  const [tab, setTab] = useState('view');
  const [mode, setMode] = useState('rgb');
  const [pointScale, setPointScale] = useState(1);
  const [showGrid, setShowGrid] = useState(true);
  const [showBoxes, setShowBoxes] = useState(true);
  const [showBBox, setShowBBox] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const [hidden, setHidden] = useState(new Set());
  const [hasMesh, setHasMesh] = useState(false);
  const [pick, setPick] = useState(null); // { purpose: 'measure'|'calibrate', a?, b? }
  const [label, setLabel] = useState('');
  const [calibOpen, setCalibOpen] = useState(false);
  const [realLen, setRealLen] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [edit, setEdit] = useState({ title: '', description: '' });
  const basePointSize = useRef(0.01);
  const unitPref = user?.preferences?.units || 'metric-cm';

  const scan = data?.scan;
  const files = data?.files || [];
  const fileOf = (k) => files.find((f) => f.kind === k);
  const scale = scan?.scaleFactor || 1;
  const seg = scan?.ai?.segmentation;
  const detections = scan?.ai?.detections || [];
  const suggestions = scan?.ai?.suggestions || [];

  const reload = useCallback(() => api(`/api/scans/${id}`).then((d) => { setData(d); return d; }), [id]);

  useEffect(() => {
    reload().then((d) => {
      if (d.scan.status !== 'ready' || !d.files.some((f) => f.kind === 'processed')) nav(`/scans/${id}/process`, { replace: true });
    }).catch((e) => setError(e.message));
    api(`/api/scans/${id}/measurements`).then((d) => setMeasurements(d.items)).catch(() => {});
  }, [id, nav, reload]);

  // Build the viewer once the scan is known
  const processedUrl = fileOf('processed')?.url;
  useEffect(() => {
    if (!processedUrl || !stageEl.current) return;
    let cancelled = false;
    const v = new Viewer(stageEl.current);
    viewerRef.current = v;
    (async () => {
      try {
        setLoadState('Loading model');
        const root = await loadGLB(processedUrl);
        if (cancelled) return;
        let pts = findFirst(root, (o) => o.isPoints);
        if (!pts && findFirst(root, (o) => o.isMesh)) {
          // a model with only a surface: sample points from it so measuring and the point views still work
          const smp = sampleSurface(root, 60000);
          pts = pointsObject(smp.positions, smp.colors);
        }
        if (!pts) throw new Error('The processed model contains no points.');
        v.setPoints(pts);
        basePointSize.current = v.pointSize;
        setLoadState('');
        const labelsFile = data.files.find((f) => f.kind === 'labels');
        if (labelsFile && seg?.classes) {
          const buf = await fetch(labelsFile.url).then((r) => r.arrayBuffer());
          if (!cancelled) v.setLabels(new Uint8Array(buf), seg.classes.map((c) => c.name));
        }
        v.setDetections(detections, true);
        const meshFile = data.files.find((f) => f.kind === 'mesh');
        if (meshFile) {
          const m = await loadGLB(meshFile.url);
          if (!cancelled) {
            v.setMesh(m); setHasMesh(true);
            if (['camera-360', 'ai-image-to-3d', 'demo-scan'].includes(data.scan.metadata?.captureMode)) setMode('mesh'); // closed models read best as a surface
          }
        }
      } catch (e) {
        if (!cancelled) setLoadState('Could not load the model: ' + e.message);
      }
    })();
    return () => { cancelled = true; v.dispose(); viewerRef.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [processedUrl]);

  useEffect(() => { viewerRef.current?.setMode(mode); }, [mode]);
  useEffect(() => { viewerRef.current?.setPointSize(basePointSize.current * pointScale); }, [pointScale]);
  useEffect(() => { viewerRef.current?.showGrid(showGrid); }, [showGrid]);
  useEffect(() => { viewerRef.current?.showBBox(showBBox); }, [showBBox]);
  useEffect(() => { viewerRef.current?.showDetections(showBoxes); }, [showBoxes]);
  useEffect(() => { if (viewerRef.current) viewerRef.current.autoRotate = autoRotate; }, [autoRotate]);
  useEffect(() => { viewerRef.current?.setHiddenClasses(hidden); }, [hidden]);

  // Measurement drawing
  useEffect(() => {
    const v = viewerRef.current;
    if (!v) return;
    const list = measurements.map((m) => ({ id: m._id, a: m.a, b: m.b, text: `${m.label}: ${distance(m.rawDistance * scale, unitPref)}` }));
    if (pick?.a) list.push({ id: 'pending', a: pick.a, b: pick.b, accent: true, text: pick.b ? distance(dist3(pick.a, pick.b) * (pick.purpose === 'calibrate' ? 1 : scale), unitPref) : '' });
    v.setMeasurements(list);
  }, [measurements, pick, scale, unitPref, loadState]);

  // Picking
  useEffect(() => {
    const v = viewerRef.current;
    if (!v) return;
    if (!pick || pick.b) { v.setPickHandler(null); return; }
    v.setPickHandler((p) => setPick((cur) => (cur && !cur.a ? { ...cur, a: p } : cur && !cur.b ? { ...cur, b: p } : cur)));
  }, [pick, loadState]);

  useEffect(() => { if (pick?.purpose === 'calibrate' && pick.b) setCalibOpen(true); }, [pick]);

  const saveMeasurement = async () => {
    try {
      const { item } = await api(`/api/scans/${id}/measurements`, { method: 'POST', body: { a: pick.a, b: pick.b, label: label.trim() || 'Distance' } });
      setMeasurements((m) => [item, ...m]);
      setPick(null); setLabel('');
      toast('Measurement saved');
    } catch (e) { toast(e.message, 'bad'); }
  };

  const applyCalibration = async () => {
    const real = parseFloat(realLen) / 100;
    const raw = dist3(pick.a, pick.b);
    if (!(real > 0) || !(raw > 0)) { toast('Enter the real length in centimetres.', 'bad'); return; }
    try {
      const { scan: s } = await api(`/api/scans/${id}`, { method: 'PATCH', body: { scaleFactor: real / raw } });
      setData((d) => ({ ...d, scan: s }));
      setCalibOpen(false); setPick(null); setRealLen('');
      toast(`Scale calibrated (× ${(real / raw).toFixed(3)})`);
    } catch (e) { toast(e.message, 'bad'); }
  };

  const resetScale = async () => {
    const { scan: s } = await api(`/api/scans/${id}`, { method: 'PATCH', body: { scaleFactor: 1 } });
    setData((d) => ({ ...d, scan: s }));
    toast('Scale reset');
  };

  const delMeasurement = async (m) => {
    await api(`/api/measurements/${m._id}`, { method: 'DELETE' });
    setMeasurements((x) => x.filter((y) => y._id !== m._id));
  };

  const acceptSuggestion = async (s) => {
    if (!s.a || !s.b) return;
    try {
      const { item } = await api(`/api/scans/${id}/measurements`, { method: 'POST', body: { a: s.a, b: s.b, label: prettyClass(s.label), source: 'ai' } });
      setMeasurements((m) => [item, ...m]);
      toast('Suggestion saved as a measurement');
    } catch (e) { toast(e.message, 'bad'); }
  };

  const toggleClass = (cid) => setHidden((h) => { const n = new Set(h); n.has(cid) ? n.delete(cid) : n.add(cid); return n; });

  const saveEdit = async () => {
    try {
      const { scan: s } = await api(`/api/scans/${id}`, { method: 'PATCH', body: edit });
      setData((d) => ({ ...d, scan: s })); setEditOpen(false); toast('Saved');
    } catch (e) { toast(e.message, 'bad'); }
  };

  const deleteScan = async () => {
    if (!window.confirm('Delete this scan, its files and measurements? This cannot be undone.')) return;
    await api(`/api/scans/${id}`, { method: 'DELETE' });
    toast('Scan deleted');
    nav('/scans', { replace: true });
  };

  const screenshot = async () => {
    const blob = await viewerRef.current?.screenshot();
    if (!blob) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${scan.title.replace(/\W+/g, '-')}.png`;
    a.click();
  };

  const modeOptions = useMemo(() => [
    { value: 'rgb', label: 'Colour' },
    { value: 'height', label: 'Height' },
    { value: 'labels', label: 'Labels', disabled: !seg },
    { value: 'mesh', label: 'Surface', disabled: !hasMesh },
  ], [seg, hasMesh]);

  if (error) return <div className="error-box">{error}</div>;
  if (!scan) return <p className="muted row"><span className="spinner" /> Loading scan</p>;

  const stats = scan.stats || {};
  return (
    <>
      <div className="row between" style={{ marginBottom: 14, gap: 12 }}>
        <div className="row" style={{ minWidth: 0 }}>
          <Link to="/scans" className="icon-btn" aria-label="Back to scans"><Icon name="back" /></Link>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 24, letterSpacing: '-0.02em', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{scan.title}</h1>
            <div className="tiny muted">{SOURCE_LABEL[scan.source]} · {when(scan.createdAt)}</div>
          </div>
        </div>
        <Link to={`/scans/${id}/ar`} className="btn small"><Icon name="ar" /> AR</Link>
      </div>

      <div className="viewer-layout">
        <div className="viewer-stage stage-dark">
          <div ref={stageEl} className="viewer-canvas" />
          {loadState && <div className="viewer-loading"><div className="stack" style={{ alignItems: 'center' }}>{!loadState.startsWith('Could') && <span className="spinner" />}<span>{loadState}</span>
            {loadState.startsWith('Could') && <Link to={`/scans/${id}/process`} className="btn small"><Icon name="refresh" /> Process again</Link>}</div></div>}
          <div className="viewer-toolbar">
            <Segmented dark label="Render mode" value={mode} onChange={setMode} options={modeOptions} />
          </div>
          <div className="viewer-bottom">
            {pick && !pick.b ? <div className="measure-hint">{pick.a ? 'Tap the second point' : 'Tap the first point on the model'}</div> : <span />}
            <div className="row" style={{ gap: 6 }}>
              <button className={`icon-btn dark ${autoRotate ? 'on' : ''}`} aria-label="Auto rotate" aria-pressed={autoRotate} onClick={() => setAutoRotate((v) => !v)}><Icon name="rotate" /></button>
              <button className="icon-btn dark" aria-label="Reset view" onClick={() => viewerRef.current?.fit()}><Icon name="focus" /></button>
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="tabs" role="tablist">
            {[['view', 'View'], ['measure', 'Measure'], ['ai', 'AI'], ['details', 'Details']].map(([k, l]) => (
              <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
            ))}
          </div>

          {tab === 'view' && (
            <div className="stack">
              <label className="field"><span>Point size</span>
                <input className="range" type="range" min="0.3" max="4" step="0.1" value={pointScale} onChange={(e) => setPointScale(+e.target.value)} /></label>
              <label className="check"><input type="checkbox" checked={showGrid} onChange={(e) => setShowGrid(e.target.checked)} /><span>Floor grid</span></label>
              <label className="check"><input type="checkbox" checked={showBBox} onChange={(e) => setShowBBox(e.target.checked)} /><span>Bounding box</span></label>
              <label className="check"><input type="checkbox" checked={showBoxes} onChange={(e) => setShowBoxes(e.target.checked)} disabled={!detections.length} /><span>Detected objects ({detections.length})</span></label>
              <div className="row wrap">
                <button className="btn secondary small" onClick={() => viewerRef.current?.frontView()}>Front view</button>
                <button className="btn secondary small" onClick={screenshot}><Icon name="download" /> Screenshot</button>
                <a className="btn secondary small" href={processedUrl} download><Icon name="download" /> GLB</a>
              </div>
              <p className="tiny muted" style={{ margin: 0 }}>Drag to orbit, pinch or scroll to zoom, two fingers or right-drag to pan.</p>
            </div>
          )}

          {tab === 'measure' && (
            <div className="stack">
              {!pick && (
                <div className="row wrap">
                  <button className="btn" onClick={() => { setPick({ purpose: 'measure' }); setMode((m) => (m === 'labels' ? 'rgb' : m)); }}><Icon name="ruler" /> Measure distance</button>
                  <button className="btn secondary" onClick={() => setPick({ purpose: 'calibrate' })}>Calibrate scale</button>
                </div>
              )}
              {pick && pick.purpose === 'measure' && (
                <div className="inset stack">
                  <b>{pick.b ? distance(dist3(pick.a, pick.b) * scale, unitPref) : pick.a ? 'First point placed' : 'Tap two points on the model'}</b>
                  {pick.b && <Field label="Label"><input className="input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Table width" /></Field>}
                  <div className="row">
                    <button className="btn secondary small" onClick={() => setPick(null)}>Cancel</button>
                    {pick.b && <button className="btn small" onClick={saveMeasurement}>Save measurement</button>}
                    {pick.b && <button className="btn ghost small" onClick={() => setPick({ purpose: 'measure' })}>Redo</button>}
                  </div>
                </div>
              )}
              {pick && pick.purpose === 'calibrate' && !pick.b && (
                <div className="inset stack"><span className="small">Tap both ends of something whose real length you know, like a door or an A4 sheet (29.7 cm).</span>
                  <button className="btn secondary small" onClick={() => setPick(null)}>Cancel</button></div>
              )}
              <div className="row between small">
                <span className="muted">Scale {scale === 1 ? (scan.metadata?.scaleSource === 'estimated' ? 'estimated from photo' : 'from the scan file') : `calibrated × ${scale.toFixed(3)}`}</span>
                {scale !== 1 && <button className="btn ghost small" onClick={resetScale}>Reset</button>}
              </div>
              <div>
                {measurements.length === 0 && <p className="muted small">No measurements yet.</p>}
                {measurements.map((m) => (
                  <div key={m._id} className="measure-item">
                    <div><div className="small" style={{ fontWeight: 600 }}>{m.label}</div><div className="tiny muted">{m.source === 'ai' ? 'From AI suggestion' : 'Manual'} · {when(m.createdAt)}</div></div>
                    <b>{distance(m.rawDistance * scale, unitPref)}</b>
                    <button className="icon-btn" aria-label={`Delete ${m.label}`} onClick={() => delMeasurement(m)}><Icon name="trash" /></button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {tab === 'ai' && (
            <div className="stack">
              <div>
                <h3>Semantic segmentation</h3>
                {seg ? (
                  <>
                    <p className="small muted" style={{ margin: '0 0 8px' }}>{METHOD_LABEL[seg.method] || seg.method} · {seg.model}</p>
                    {seg.note && <div className="note-box tiny" style={{ marginBottom: 8 }}>{seg.note}</div>}
                    <ul className="legend">
                      {seg.classes.filter((c) => c.count > 0).sort((a, b) => b.count - a.count).map((c) => (
                        <li key={c.id} className={hidden.has(c.id) ? 'off' : ''} onClick={() => { toggleClass(c.id); setMode('labels'); }}>
                          <span className="sw" style={{ background: classColor(c.name) }} />
                          <div><div className="small">{prettyClass(c.name)}</div><div className="share-bar"><i style={{ width: `${c.share * 100}%`, background: classColor(c.name) }} /></div></div>
                          <span className="tiny muted num">{(c.share * 100).toFixed(1)}%</span>
                        </li>
                      ))}
                    </ul>
                    <p className="tiny muted">Tap a class to hide or show it.</p>
                  </>
                ) : <p className="small muted">Segmentation was not run for this scan.</p>}
              </div>
              <hr className="divider" />
              <div>
                <h3>Detected objects</h3>
                {detections.length === 0 && <p className="small muted">No objects detected.</p>}
                {detections.map((d, i) => (
                  <div key={i} className="suggestion">
                    <div>
                      <div className="small" style={{ fontWeight: 600 }}><span className="sw" style={{ display: 'inline-block', width: 10, height: 10, borderRadius: 3, background: classColor(d.label), marginRight: 8 }} />{prettyClass(d.label)}</div>
                      <div className="tiny muted">{distance(d.size.x * scale, unitPref)} × {distance(d.size.y * scale, unitPref)} × {distance(d.size.z * scale, unitPref)} · {METHOD_LABEL[d.method] || d.method}</div>
                    </div>
                    <span className="pill">{Math.round(d.score * 100)}%</span>
                  </div>
                ))}
              </div>
              <hr className="divider" />
              <div>
                <h3>Suggested dimensions</h3>
                {suggestions.length === 0 && <p className="small muted">No suggestions for this scan.</p>}
                {suggestions.map((s) => (
                  <div key={s.id} className="suggestion">
                    <div>
                      <div className="small" style={{ fontWeight: 600 }}>{prettyClass(s.label)}</div>
                      <div className="tiny muted num">
                        {s.dims ? `${distance(s.dims.w * scale, unitPref)} × ${distance(s.dims.h * scale, unitPref)} × ${distance(s.dims.d * scale, unitPref)}`
                          : s.unit === 'm²' ? `${(s.value * scale * scale).toFixed(2)} m²` : distance(s.value * scale, unitPref)}
                        {' '}· confidence {Math.round(s.confidence * 100)}%
                      </div>
                    </div>
                    {s.a && s.b && <button className="btn secondary small" onClick={() => acceptSuggestion(s)}>Save</button>}
                  </div>
                ))}
              </div>
              <Link to={`/scans/${id}/process`} className="btn secondary small"><Icon name="refresh" /> Run AI again</Link>
            </div>
          )}

          {tab === 'details' && (
            <div className="stack">
              <div className="row between"><StatusPill status={scan.status} /><button className="btn ghost small" onClick={() => { setEdit({ title: scan.title, description: scan.description }); setEditOpen(true); }}><Icon name="edit" /> Edit</button></div>
              {scan.description && <p className="small" style={{ margin: 0 }}>{scan.description}</p>}
              <dl className="kv">
                <dt>Points (raw)</dt><dd>{num(scan.metadata?.originalPointCount)}</dd>
                <dt>Points (processed)</dt><dd>{num(stats.pointCount)}</dd>
                <dt>Dimensions</dt><dd>{stats.dimensions ? `${distance(stats.dimensions.x * scale, 'metric-m')} × ${distance(stats.dimensions.y * scale, 'metric-m')} × ${distance(stats.dimensions.z * scale, 'metric-m')}` : '–'}</dd>
                <dt>Voxel size</dt><dd>{stats.voxelSize ? distance(stats.voxelSize * scale, 'metric-cm') : '–'}</dd>
                <dt>Removed outliers</dt><dd>{num((stats.removedOutliers || 0) + (stats.removedFlyers || 0) + (stats.removedInvalid || 0))}</dd>
                <dt>Density</dt><dd>{num(stats.density)} pts/m³</dd>
                {stats.faces > 0 && <><dt>Mesh faces</dt><dd>{num(stats.faces)}</dd></>}
                <dt>Source units</dt><dd>{scan.metadata?.units} · {scan.metadata?.upAxis?.toUpperCase()} up</dd>
                <dt>Device</dt><dd>{scan.metadata?.device || '–'}</dd>
                <dt>Scale source</dt><dd>{scan.metadata?.scaleSource}</dd>
                <dt>Checksum</dt><dd className="tiny">{scan.validation?.checksum?.value?.slice(0, 12)}… {scan.validation?.checksum?.verified ? '(verified)' : ''}</dd>
                <dt>Storage</dt><dd>{bytes(scan.storageBytes)}</dd>
              </dl>
              <div>
                <h3 style={{ marginTop: 6 }}>Files</h3>
                {files.map((f) => (
                  <div key={f._id} className="row between small" style={{ padding: '6px 0', borderBottom: '1px solid var(--line)' }}>
                    <span>{f.kind}</span>
                    <span className="row"><span className="muted">{bytes(f.size)}</span><a href={f.url} download className="icon-btn" aria-label={`Download ${f.kind}`}><Icon name="download" /></a></span>
                  </div>
                ))}
              </div>
              <button className="btn danger" onClick={deleteScan}><Icon name="trash" /> Delete scan</button>
            </div>
          )}
        </div>
      </div>

      <Sheet open={calibOpen} onClose={() => { setCalibOpen(false); setPick(null); }} title="Calibrate scale">
        <div className="stack">
          <p className="small muted" style={{ margin: 0 }}>The two points are {pick?.a && pick?.b ? distance(dist3(pick.a, pick.b), 'metric-cm') : '–'} apart in the model. Enter their real distance.</p>
          <Field label="Real length (cm)"><input className="input" inputMode="decimal" value={realLen} onChange={(e) => setRealLen(e.target.value)} autoFocus placeholder="29.7" /></Field>
          <div className="row"><button className="btn secondary" onClick={() => { setCalibOpen(false); setPick(null); }}>Cancel</button><button className="btn" style={{ flex: 1 }} onClick={applyCalibration}>Apply scale</button></div>
        </div>
      </Sheet>

      <Sheet open={editOpen} onClose={() => setEditOpen(false)} title="Edit scan">
        <div className="stack">
          <Field label="Title"><input className="input" value={edit.title} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></Field>
          <Field label="Notes"><textarea className="textarea" value={edit.description} onChange={(e) => setEdit({ ...edit, description: e.target.value })} /></Field>
          <div className="row"><button className="btn secondary" onClick={() => setEditOpen(false)}>Cancel</button><button className="btn" style={{ flex: 1 }} onClick={saveEdit}>Save changes</button></div>
        </div>
      </Sheet>
    </>
  );
}
