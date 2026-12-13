import { STATUS_LABEL } from '../lib/format.js';

export function Field({ label, hint, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function Segmented({ value, onChange, options, dark, label }) {
  return (
    <div className={`seg ${dark ? 'dark' : ''}`} role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={value === o.value}
          className={value === o.value ? 'on' : ''} onClick={() => onChange(o.value)} disabled={o.disabled}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const StatusPill = ({ status }) => <span className={`pill ${status}`}>{STATUS_LABEL[status] || status}</span>;

export function Progress({ value }) {
  return <div className="progress" role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}><i style={{ width: `${Math.max(2, value)}%` }} /></div>;
}

export function Checklist({ checks }) {
  return (
    <ul className="checklist">
      {checks.map((c) => (
        <li key={c.key}>
          <span className={`mark ${c.ok === undefined ? 'wait' : c.ok ? 'ok' : 'no'}`} aria-label={c.ok ? 'passed' : 'failed'}>{c.ok === undefined ? '' : c.ok ? '✓' : '!'}</span>
          <div>
            <div className="small" style={{ fontWeight: 600 }}>{c.label}</div>
            {c.message && <div className="msg">{c.message}</div>}
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Sheet({ open, onClose, title, children }) {
  if (!open) return null;
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        {title && <h3 style={{ fontSize: 21, marginBottom: 12 }}>{title}</h3>}
        {children}
      </div>
    </div>
  );
}

export function PageHead({ title, sub, action }) {
  return (
    <div className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
        {sub && <p className="page-sub">{sub}</p>}
      </div>
      {action}
    </div>
  );
}
