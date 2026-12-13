import { Link } from 'react-router-dom';
import Icon from './Icon.jsx';
import { StatusPill } from './UI.jsx';
import { compact, when, SOURCE_LABEL } from '../lib/format.js';

export const scanHref = (s) => (s.status === 'ready' ? `/scans/${s._id}` : `/scans/${s._id}/process`);

export default function ScanCard({ scan }) {
  return (
    <Link to={scanHref(scan)} className="scan-card">
      <div className="thumb">
        {scan.thumbnailUrl ? <img src={scan.thumbnailUrl} alt="" loading="lazy" /> : <div className="placeholder"><Icon name="cube" size={34} /></div>}
      </div>
      <div className="body">
        <div className="title">{scan.title}</div>
        <div className="meta">
          <span>{SOURCE_LABEL[scan.source]} · {compact(scan.stats?.pointCount || scan.metadata?.originalPointCount)} pts</span>
          <StatusPill status={scan.status} />
        </div>
        <div className="tiny muted">{when(scan.createdAt)}</div>
      </div>
    </Link>
  );
}
