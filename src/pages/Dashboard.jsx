import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import DepthHero from '../components/DepthHero.jsx';
import ScanCard, { scanHref } from '../components/ScanCard.jsx';
import Icon, { BrandMark } from '../components/Icon.jsx';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { bytes, compact, num } from '../lib/format.js';
import { DEMO_SCANS, findDemoScan, importDemoScan } from '../lib/demoScans.js';
import { useToast } from '../components/Toast.jsx';

export default function Dashboard() {
  const { user } = useAuth();
  const [stats, setStats] = useState(null);
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');
  const [demoBusy, setDemoBusy] = useState(null); // { id, label }
  const nav = useNavigate();
  const toast = useToast();

  // Opens a demo scan: the user's copy if it exists, otherwise it is imported and processed first.
  const openDemo = async (demo) => {
    if (demoBusy) return;
    setDemoBusy({ id: demo.id, label: 'Opening' });
    try {
      const existing = await findDemoScan(demo.id);
      if (existing) { nav(scanHref(existing)); return; }
      const scan = await importDemoScan(demo, user, (pct, label) => setDemoBusy({ id: demo.id, label: `${label} · ${Math.round(pct)}%` }));
      nav(`/scans/${scan._id}/process`);
    } catch (e) {
      toast(e.message, 'bad');
      setDemoBusy(null);
    }
  };

  useEffect(() => {
    api('/api/stats').then(setStats).catch((e) => setError(e.message));
    api('/api/health').then(setHealth).catch(() => setHealth({ ok: false }));
  }, []);

  const first = user?.name?.split(' ')[0] || '';
  return (
    <>
      <section className="hero">
        <DepthHero />
        <div className="hero-top">
          <Link to="/" className="brand" style={{ color: '#f5f6f8' }}><BrandMark /> Voxa</Link>
          <Link to="/profile" className="icon-btn dark" aria-label="Profile"><Icon name="user" /></Link>
        </div>
        <div className="hero-copy">
          <div className="hero-badge rise"><b>NEW</b> AI turns a photo into a 3D object</div>
          <h1 className="page-title rise d1">Snap it. <span className="gradient-text">Model it.</span> Place it.</h1>
          <p className="rise d2">{first ? `${first}, ` : ''}photograph any object and AI builds a clean 3D model you can spin, measure and drop into AR.</p>
          <div className="hero-actions rise d3">
            <Link to="/capture?mode=photo" className="btn depth"><Icon name="spark" /> Create 3D model</Link>
            <Link to="/scans" className="btn secondary"><Icon name="scans" /> My scans</Link>
          </div>
        </div>
      </section>

      {error && <div className="error-box" style={{ marginTop: 18 }}>{error}</div>}

      <div className="quick-grid">
        <Link to="/capture?mode=photo" className="quick-tile rise d1">
          <span className="liquid-icon"><Icon name="camera" /></span>
          <div><b>Photo to 3D</b><span>One photo, AI builds the whole object</span></div>
        </Link>
        <Link to="/capture?mode=orbit" className="quick-tile rise d2">
          <span className="liquid-icon cyan"><Icon name="rotate" /></span>
          <div><b>Walk around 360°</b><span>Photos from every side for detail</span></div>
        </Link>
        <Link to="/upload" className="quick-tile rise d3">
          <span className="liquid-icon mint"><Icon name="upload" /></span>
          <div><b>Upload a LiDAR scan</b><span>PLY files from any scanner app</span></div>
        </Link>
      </div>

      <div className="figures rise d2">
        <div className="figure"><b>{stats ? num(stats.scans) : '–'}</b><span>Scans</span></div>
        <div className="figure"><b>{stats ? num(stats.ready) : '–'}</b><span>Ready to view</span></div>
        <div className="figure"><b>{stats ? compact(stats.points) : '–'}</b><span>Points captured</span></div>
        <div className="figure"><b>{stats ? num(stats.measurements) : '–'}</b><span>Saved measurements</span></div>
      </div>

      <h2 className="section">Demo scans</h2>
      <p className="small muted" style={{ marginTop: -6 }}>Real photogrammetry scans you can open, measure and place in AR straight away.</p>
      <div className="demo-grid">
        {DEMO_SCANS.map((d) => (
          <button key={d.id} type="button" className="demo-card rise d2" onClick={() => openDemo(d)} disabled={!!demoBusy}>
            <img src={d.image} alt="" loading="lazy" />
            <div className="body">
              <div className="title">{d.title}</div>
              <div className="tiny muted">{demoBusy?.id === d.id ? <span className="row" style={{ gap: 6 }}><span className="spinner" /> {demoBusy.label}</span> : d.blurb}</div>
            </div>
          </button>
        ))}
      </div>

      <div className="row between" style={{ marginTop: 34 }}>
        <h2 className="section" style={{ margin: 0 }}>Recent scans</h2>
        {stats?.recent?.length > 0 && <Link to="/scans" className="btn ghost small">See all</Link>}
      </div>
      <div style={{ marginTop: 12 }}>
        {stats && stats.recent.length === 0 && (
          <div className="empty">
            <h3>No scans yet</h3>
            <p className="muted" style={{ margin: '6px 0 16px' }}>Walk around an object with the camera for a full 360° model, upload a PLY from a LiDAR app, or try the demo room to see the full pipeline.</p>
            <div className="row wrap">
              <Link to="/capture" className="btn"><Icon name="camera" /> New capture</Link>
              <Link to="/upload?demo=1" className="btn secondary"><Icon name="cube" /> Try the demo room</Link>
            </div>
          </div>
        )}
        {stats?.recent?.length > 0 && <div className="scan-grid">{stats.recent.map((s) => <ScanCard key={s._id} scan={s} />)}</div>}
        {!stats && !error && <p className="muted row"><span className="spinner" /> Loading scans</p>}
      </div>

      <h2 className="section">System</h2>
      <div className="panel tight">
        <dl className="kv">
          <dt>API</dt><dd>{health ? (health.api === 'up' ? 'Online' : 'Offline') : '…'}</dd>
          <dt>Database</dt><dd>{health ? (health.db === 'connected' ? 'Connected' : health.dbError || health.db || 'Unavailable') : '…'}</dd>
          <dt>File storage</dt><dd>{health ? ({ blob: 'Vercel Blob', local: 'Local disk (development)', none: 'Not configured' }[health.storage] || '–') : '…'}</dd>
          <dt>Storage used</dt><dd>{stats ? bytes(stats.storageBytes) : '–'}</dd>
        </dl>
      </div>
    </>
  );
}
