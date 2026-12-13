// M5 processing status page: runs the M4 pipeline in a worker and shows every stage.
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import Icon from '../components/Icon.jsx';
import { Checklist, PageHead, Progress, StatusPill } from '../components/UI.jsx';
import { useToast } from '../components/Toast.jsx';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { runProcessing, STAGES } from '../lib/jobRunner.js';
import { num } from '../lib/format.js';

export default function Process() {
  const { id } = useParams();
  const { user } = useAuth();
  const toast = useToast();
  const nav = useNavigate();
  const [data, setData] = useState(null);
  const [stages, setStages] = useState(STAGES.map((s) => ({ ...s, status: 'pending', progress: 0 })));
  const [progress, setProgress] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(null);
  const [opts, setOpts] = useState({ segment: true, detect: true, maxPoints: user?.preferences?.maxPoints || 120000 });
  const started = useRef(false);

  const load = () => api(`/api/scans/${id}`).then((d) => { setData(d); return d; });

  const start = async (d = data) => {
    if (!d || running) return;
    setRunning(true); setError(''); setDone(null);
    try {
      const out = await runProcessing({
        scan: d.scan, files: d.files, user, options: opts,
        onUpdate: ({ stages: s, progress: p }) => { setStages(s); setProgress(p); },
      });
      setProgress(100);
      setDone(out.result);
      toast('Processing complete');
      load();
    } catch (e) {
      setError(e.message);
      load();
    } finally {
      setRunning(false);
    }
  };

  useEffect(() => {
    load().then((d) => {
      if (!started.current && d.scan.status === 'validated') { started.current = true; start(d); }
      if (d.scan.status === 'ready' && d.job) {
        setStages(STAGES.map((s) => ({ ...s, ...(d.job.stages.find((x) => x.key === s.key) || {}), progress: 1 })));
        setProgress(100);
      }
    }).catch((e) => setError(e.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  if (!data && !error) return <p className="muted row"><span className="spinner" /> Loading scan</p>;
  const scan = data?.scan;
  const ready = scan?.status === 'ready' || done;
  const canStart = scan && !running && scan.validation?.passed !== false;

  return (
    <>
      <PageHead
        title={scan ? scan.title : 'Processing'}
        sub={scan && <span className="row wrap" style={{ gap: 8 }}><StatusPill status={running ? 'processing' : ready ? 'ready' : scan.status} /> {num(scan.metadata?.originalPointCount)} raw points</span>}
        action={<Link to="/scans" className="icon-btn" aria-label="Back to scans"><Icon name="back" /></Link>}
      />
      {error && <div className="error-box" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

      {ready && !running && (
        <div className="panel stack" style={{ marginBottom: 16 }}>
          <h3>Your model is ready</h3>
          {done && (
            <dl className="kv">
              <dt>Points after processing</dt><dd>{num(done.stats.pointCount)}</dd>
              <dt>Size</dt><dd>{done.stats.dimensions.x.toFixed(2)} × {done.stats.dimensions.y.toFixed(2)} × {done.stats.dimensions.z.toFixed(2)} m</dd>
              <dt>Objects found</dt><dd>{done.detections.length}</dd>
              <dt>Compute time</dt><dd>{(done.stats.processingMs / 1000).toFixed(1)} s</dd>
            </dl>
          )}
          <div className="row wrap">
            <button className="btn" onClick={() => nav(`/scans/${id}`)}><Icon name="cube" /> Open 3D viewer</button>
            <button className="btn secondary" onClick={() => nav(`/scans/${id}/ar`)}><Icon name="ar" /> View in AR</button>
          </div>
        </div>
      )}

      <div className="grid-2" style={{ alignItems: 'start' }}>
        <div className="panel">
          <div className="big-pct">{progress}<span style={{ fontSize: '0.4em', marginLeft: 4 }}>%</span></div>
          <div style={{ margin: '14px 0 18px' }}><Progress value={progress} /></div>
          <ul className="stages">
            {stages.map((s) => (
              <li key={s.key} className={s.status}>
                <span className="node" />
                <div><div className="label">{s.label}</div>{s.message && <div className="msg">{s.message}</div>}</div>
                <span className="pct">{s.status === 'running' ? `${Math.round((s.progress || 0) * 100)}%` : s.status === 'done' ? 'Done' : s.status === 'skipped' ? 'Skipped' : s.status === 'failed' ? 'Failed' : ''}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="stack">
          {!running && (
            <div className="panel stack">
              <h3>{ready ? 'Process again' : 'Processing options'}</h3>
              <label className="field"><span>Maximum points: {num(opts.maxPoints)}</span>
                <input className="range" type="range" min="20000" max="400000" step="10000" value={opts.maxPoints} onChange={(e) => setOpts({ ...opts, maxPoints: +e.target.value })} />
                <small>Lower values load faster on phones. The raw file is kept unchanged.</small>
              </label>
              <label className="check"><input type="checkbox" checked={opts.segment} onChange={(e) => setOpts({ ...opts, segment: e.target.checked })} />
                <span><b>Semantic segmentation</b><br /><span className="small muted">Camera scans keep their pretrained labels. Uploaded files use the geometric baseline unless an AI service is connected.</span></span></label>
              <label className="check"><input type="checkbox" checked={opts.detect} onChange={(e) => setOpts({ ...opts, detect: e.target.checked })} />
                <span><b>3D object detection and dimension suggestions</b></span></label>
              <button className="btn" disabled={!canStart} onClick={() => start()}><Icon name="refresh" /> {ready ? 'Run again' : scan?.status === 'failed' ? 'Retry processing' : 'Start processing'}</button>
            </div>
          )}

          {scan?.validation?.checks?.length > 0 && (
            <details className="panel">
              <summary style={{ cursor: 'pointer', fontWeight: 650 }}>Validation report ({scan.validation.checks.filter((c) => c.ok).length}/{scan.validation.checks.length} passed)</summary>
              <div style={{ marginTop: 10 }}><Checklist checks={scan.validation.checks} /></div>
            </details>
          )}
        </div>
      </div>
    </>
  );
}
