// M2 (manual web upload) + M3 (validation) page.
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import Icon from '../components/Icon.jsx';
import { Checklist, Field, PageHead, Progress, Segmented } from '../components/UI.jsx';
import { useToast } from '../components/Toast.jsx';
import { useAuth } from '../lib/auth.jsx';
import { validateScanFile, uploadAndRegister } from '../lib/scanCreate.js';
import { bytes } from '../lib/format.js';
import { generateDemoRoom } from '../lib/processing/synthetic.js';
import { writePLY } from '../lib/ply.js';

const DEFAULT_META = { units: 'm', upAxis: 'y', device: '', capturedAt: '' };

export default function Upload() {
  const { user } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const inputRef = useRef(null);
  const metaRef = useRef(null);
  const [file, setFile] = useState(null); // { name, size, buffer }
  const [meta, setMeta] = useState(DEFAULT_META);
  const [form, setForm] = useState({ title: '', description: '', source: 'upload' });
  const [validation, setValidation] = useState(null);
  const [checking, setChecking] = useState(false);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState('');
  const [over, setOver] = useState(false);
  const [demoBusy, setDemoBusy] = useState(false);

  const runValidation = async (f, m) => {
    if (!f) return;
    setChecking(true);
    try {
      setValidation(await validateScanFile(f.buffer, { name: f.name, metadata: { ...m, capturedAt: m.capturedAt || undefined } }));
    } catch (e) {
      setError('Could not check this file: ' + (e.message || e));
    } finally { setChecking(false); }
  };

  const pickFile = async (f) => {
    setError('');
    if (!f) return;
    const buffer = await f.arrayBuffer();
    const next = { name: f.name, size: f.size, buffer };
    setFile(next);
    if (!form.title) setForm((x) => ({ ...x, title: f.name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ') }));
    runValidation(next, meta);
  };

  const pickMeta = async (f) => {
    if (!f) return;
    try {
      const j = JSON.parse(await f.text());
      const m = {
        units: j.units || meta.units, upAxis: (j.upAxis || j.up_axis || meta.upAxis).toLowerCase(),
        device: j.device || j.deviceModel || meta.device, capturedAt: j.capturedAt || j.captured_at || meta.capturedAt,
      };
      setMeta(m);
      if (j.title && !form.title) setForm((x) => ({ ...x, title: j.title }));
      if (j.source === 'ios-app') setForm((x) => ({ ...x, source: 'ios-app' }));
      toast('Metadata loaded from ' + f.name);
      runValidation(file, m);
    } catch {
      toast('That metadata file is not valid JSON.', 'bad');
    }
  };

  const useDemo = async () => {
    setError('');
    setDemoBusy(true);
    try {
      // let the button show its busy state before the CPU work starts
      await new Promise((r) => setTimeout(r, 30));
      const room = generateDemoRoom({ points: 180000, seed: Math.floor(Math.random() * 1000) });
      const buffer = writePLY({ ...room, comments: ['voxa synthetic demo room', 'units m'] });
      const m = { units: 'm', upAxis: 'y', device: 'Voxa synthetic generator', capturedAt: new Date().toISOString() };
      setMeta(m);
      setForm({ title: 'Demo room', description: 'Synthetic room with a table, chairs, a cabinet and a plant pot.', source: 'demo' });
      const f = { name: 'demo-room.ply', size: buffer.byteLength, buffer };
      setFile(f);
      await runValidation(f, m);
    } catch (e) {
      setError('Could not create the demo room: ' + (e.message || e));
    } finally {
      setDemoBusy(false);
    }
  };

  useEffect(() => { if (params.get('demo')) useDemo(); /* eslint-disable-next-line */ }, []);

  const setM = (k, v) => { const m = { ...meta, [k]: v }; setMeta(m); if (file) runValidation(file, m); };

  const submit = async () => {
    if (!file || !validation?.passed) return;
    setError('');
    setProgress({ pct: 0, label: 'Starting upload' });
    try {
      const scan = await uploadAndRegister({
        buffer: file.buffer,
        validation,
        user,
        form: {
          ...form, fileName: file.name,
          metadata: {
            ...meta, capturedAt: meta.capturedAt || new Date().toISOString(),
            captureMode: form.source === 'demo' ? 'synthetic' : form.source === 'ios-app' ? 'lidar' : 'file',
            scaleSource: form.source === 'demo' ? 'synthetic' : form.source === 'ios-app' ? 'lidar' : 'unknown',
          },
        },
        onProgress: (pct, label) => setProgress({ pct, label }),
      });
      toast('Scan uploaded and validated');
      nav(`/scans/${scan._id}/process`, { replace: true });
    } catch (e) {
      setProgress(null);
      setError(e.details?.checks ? 'The server rejected this scan. See the checks below.' : e.message);
      if (e.details?.checks) setValidation((v) => ({ ...v, checks: e.details.checks, passed: false }));
    }
  };

  return (
    <>
      <PageHead title="Upload a scan" sub="Add a PLY point cloud or mesh from a LiDAR app, a photogrammetry tool or the Voxa iOS app. Every file is checked before it is stored." />
      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="stack">
          <div
            className={`drop ${over ? 'over' : ''}`}
            role="button" tabIndex={0}
            onClick={() => inputRef.current?.click()}
            onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && inputRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => { e.preventDefault(); setOver(false); pickFile(e.dataTransfer.files[0]); }}
          >
            <Icon name="file" />
            <b>{file ? file.name : 'Choose a .ply file'}</b>
            <span className="muted small">{file ? bytes(file.size) : 'Tap to browse or drop it here. ASCII and binary PLY up to 200 MB.'}</span>
            <input ref={inputRef} type="file" accept=".ply,application/octet-stream" hidden onChange={(e) => pickFile(e.target.files[0])} />
          </div>
          <div className="row wrap">
            <button className="btn secondary small" type="button" onClick={() => metaRef.current?.click()}><Icon name="file" /> Add metadata.json</button>
            <button className="btn ghost small" type="button" onClick={useDemo} disabled={demoBusy}>{demoBusy ? <><span className="spinner" /> Creating demo room</> : <><Icon name="cube" /> Use the demo room</>}</button>
            <input ref={metaRef} type="file" accept=".json,application/json" hidden onChange={(e) => pickMeta(e.target.files[0])} />
          </div>

          <div className="panel stack">
            <Field label="Title"><input className="input" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Living room, chair, desk…" /></Field>
            <Field label="Notes"><textarea className="textarea" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Optional" /></Field>
            <div className="row wrap between">
              <div className="field"><span>Units in the file</span>
                <Segmented label="Units" value={meta.units} onChange={(v) => setM('units', v)} options={[{ value: 'm', label: 'Metres' }, { value: 'cm', label: 'cm' }, { value: 'mm', label: 'mm' }]} />
              </div>
              <div className="field"><span>Up axis</span>
                <Segmented label="Up axis" value={meta.upAxis} onChange={(v) => setM('upAxis', v)} options={[{ value: 'y', label: 'Y up' }, { value: 'z', label: 'Z up' }]} />
              </div>
            </div>
            <Field label="Source">
              <select className="select" value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>
                <option value="upload">File from another app</option>
                <option value="ios-app">Voxa iOS LiDAR app</option>
                <option value="demo">Demo / synthetic</option>
              </select>
            </Field>
            <Field label="Device" hint="Optional, for example iPhone 15 Pro."><input className="input" value={meta.device} onChange={(e) => setM('device', e.target.value)} /></Field>
          </div>
        </div>

        <div className="stack">
          <div className="panel">
            <div className="row between" style={{ marginBottom: 6 }}>
              <h3 style={{ margin: 0 }}>Validation</h3>
              {checking && <span className="spinner" style={{ color: 'var(--magenta)' }} />}
              {validation && !checking && <span className={`pill ${validation.passed ? 'ready' : 'failed'}`}>{validation.passed ? 'All checks passed' : 'Fix the issues below'}</span>}
            </div>
            {!validation && <p className="muted small">Choose a file to run the checks: file type and size, PLY header and encoding, vertex properties, metadata, units and a SHA-256 checksum.</p>}
            {validation && <Checklist checks={validation.checks} />}
          </div>
          {error && <div className="error-box" role="alert">{error}</div>}
          {progress ? (
            <div className="panel stack">
              <div className="row between small"><b>{progress.label}</b><span className="num muted">{Math.round(progress.pct)}%</span></div>
              <Progress value={progress.pct} />
            </div>
          ) : (
            <button className="btn block" disabled={!validation?.passed || checking} onClick={submit}>
              <Icon name="upload" /> Upload and process
            </button>
          )}
        </div>
      </div>
    </>
  );
}