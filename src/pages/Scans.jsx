// Scan history (M5 / M7): search, filter, sort.
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import ScanCard from '../components/ScanCard.jsx';
import Icon from '../components/Icon.jsx';
import { PageHead } from '../components/UI.jsx';
import { api } from '../lib/api.js';

export default function Scans() {
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('');
  const [source, setSource] = useState('');
  const [sort, setSort] = useState('new');
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      const p = new URLSearchParams({ sort, page: String(page), limit: '24' });
      if (q) p.set('q', q);
      if (status) p.set('status', status);
      if (source) p.set('source', source);
      api(`/api/scans?${p}`, { signal: ctrl.signal }).then(setData).catch((e) => e.name !== 'AbortError' && setError(e.message));
    }, 220);
    return () => { clearTimeout(t); ctrl.abort(); };
  }, [q, status, source, sort, page]);

  return (
    <>
      <PageHead title="Scans" sub={data ? `${data.total} scan${data.total === 1 ? '' : 's'} in your studio` : ' '}
        action={<Link to="/capture" className="btn small"><Icon name="camera" /> New</Link>} />
      <div className="stack" style={{ marginBottom: 18 }}>
        <input className="input" type="search" placeholder="Search by title" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} aria-label="Search scans" />
        <div className="row wrap">
          <select className="select" style={{ width: 'auto', minHeight: 40 }} value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} aria-label="Status">
            <option value="">Any status</option><option value="ready">Ready</option><option value="validated">Waiting to process</option>
            <option value="processing">Processing</option><option value="failed">Needs attention</option>
          </select>
          <select className="select" style={{ width: 'auto', minHeight: 40 }} value={source} onChange={(e) => { setSource(e.target.value); setPage(1); }} aria-label="Source">
            <option value="">Any source</option><option value="camera">Camera</option><option value="upload">PLY upload</option>
            <option value="ios-app">iOS LiDAR app</option><option value="demo">Demo</option>
          </select>
          <select className="select" style={{ width: 'auto', minHeight: 40 }} value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
            <option value="new">Newest first</option><option value="old">Oldest first</option><option value="name">By name</option><option value="size">Largest first</option>
          </select>
        </div>
      </div>
      {error && <div className="error-box">{error}</div>}
      {!data && !error && <p className="muted row"><span className="spinner" /> Loading</p>}
      {data && data.items.length === 0 && (
        <div className="empty">
          <h3>{q || status || source ? 'No scans match these filters' : 'Your studio is empty'}</h3>
          <p className="muted" style={{ margin: '6px 0 16px' }}>{q || status || source ? 'Clear the search or filters to see everything.' : 'Capture something with the camera or upload a PLY file to get started.'}</p>
          {!(q || status || source) && <Link to="/upload?demo=1" className="btn secondary"><Icon name="cube" /> Try the demo room</Link>}
        </div>
      )}
      {data && data.items.length > 0 && <div className="scan-grid">{data.items.map((s) => <ScanCard key={s._id} scan={s} />)}</div>}
      {data && data.pages > 1 && (
        <div className="row" style={{ justifyContent: 'center', marginTop: 20 }}>
          <button className="btn secondary small" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
          <span className="small muted num">Page {page} of {data.pages}</span>
          <button className="btn secondary small" disabled={page >= data.pages} onClick={() => setPage(page + 1)}>Next</button>
        </div>
      )}
    </>
  );
}
