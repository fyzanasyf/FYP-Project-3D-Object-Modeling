import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import DepthHero from '../components/DepthHero.jsx';
import ScanCard from '../components/ScanCard.jsx';
import Icon, { BrandMark } from '../components/Icon.jsx';
import { useAuth } from '../lib/auth.jsx';
import { api } from '../lib/api.js';
import { bytes, compact, num } from '../lib/format.js';

export default function Dashboard() {
  const { user } = useAuth();
  const [stats, setStats] = useState(null);
  const [health, setHealth] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api('/api/stats').then(setStats).catch((e) => setError(e.message));
    api('/api/health').then(setHealth).catch(() => setHealth({ ok: false }));
  }, []);

  const first = user?.name?.split(' ')[0] || '';
  return (
    <>
      <section className="hero stage-dark">
        <DepthHero />
        <div className="hero-top">
          <Link to="/" className="brand" style={{ color: '#f5f6f8' }}><BrandMark /> Voxa</Link>
          <Link to="/profile" className="icon-btn dark" aria-label="Profile"><Icon name="user" /></Link>
        </div>
        <div className="hero-copy">
          <h1 className="page-title">Scan it. Measure it. Place it.</h1>
          <p>{first ? `${first}, ` : ''}point your iPhone at an object or a room and Voxa builds a 3D model you can measure and drop into AR.</p>
          <div className="hero-actions">
            <Link to="/capture" className="btn depth"><Icon name="camera" /> New capture</Link>
            <Link to="/upload" className="btn secondary"><Icon name="upload" /> Upload PLY</Link>
          </div>
        </div>
      </section>

      {error && <div className="error-box" style={{ marginTop: 18 }}>{error}</div>}

      <div className="figures">
        <div className="figure"><b>{stats ? num(stats.scans) : '–'}</b><span>Scans</span></div>
        <div className="figure"><b>{stats ? num(stats.ready) : '–'}</b><span>Ready to view</span></div>
        <div className="figure"><b>{stats ? compact(stats.points) : '–'}</b><span>Points captured</span></div>
        <div className="figure"><b>{stats ? num(stats.measurements) : '–'}</b><span>Saved measurements</span></div>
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
