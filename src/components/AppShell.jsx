import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import Icon, { BrandMark } from './Icon.jsx';

const NAV = [
  { to: '/', label: 'Home', icon: 'home', end: true },
  { to: '/scans', label: 'Scans', icon: 'scans' },
  { to: '/upload', label: 'Upload', icon: 'upload' },
  { to: '/profile', label: 'Profile', icon: 'user' },
];

export default function AppShell() {
  const loc = useLocation();
  const flush = /^\/scans\/[^/]+(\/ar)?$/.test(loc.pathname);
  const dash = loc.pathname === '/';
  return (
    <div className="shell">
      <nav className="rail" aria-label="Main">
        <Link to="/" className="brand"><BrandMark /> Voxa</Link>
        {NAV.map((n) => (
          <NavLink key={n.to} to={n.to} end={n.end}><Icon name={n.icon} /> {n.label}</NavLink>
        ))}
        <NavLink to="/capture" className="rail-capture"><span className="dot" /> New capture</NavLink>
        <div className="spacer" />
        <p className="tiny muted" style={{ margin: '0 12px' }}>3D object modelling with AR.<br />Final year project build.</p>
      </nav>
      <main className={`main ${dash ? 'dash' : ''} ${flush ? 'viewer-main' : ''}`}>
        <div key={loc.pathname} className="page-enter"><Outlet /></div>
      </main>
      <nav className="tabbar" aria-label="Main">
        <div className="tabbar-inner">
          <NavLink to="/" end className={({ isActive }) => `tab ${isActive ? 'active' : ''}`}><Icon name="home" /> Home</NavLink>
          <NavLink to="/scans" className={({ isActive }) => `tab ${isActive ? 'active' : ''}`}><Icon name="scans" /> Scans</NavLink>
          <NavLink to="/capture" className="tab-capture" aria-label="New capture"><span className="capture-orb"><span><Icon name="camera" /></span></span></NavLink>
          <NavLink to="/upload" className={({ isActive }) => `tab ${isActive ? 'active' : ''}`}><Icon name="upload" /> Upload</NavLink>
          <NavLink to="/profile" className={({ isActive }) => `tab ${isActive ? 'active' : ''}`}><Icon name="user" /> Profile</NavLink>
        </div>
      </nav>
    </div>
  );
}
