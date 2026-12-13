import { lazy, Suspense, useState } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../lib/auth.jsx';
import { Field, Segmented } from '../components/UI.jsx';
import { BrandMark } from '../components/Icon.jsx';

const DepthHero = lazy(() => import('../components/DepthHero.jsx'));

export default function AuthPage() {
  const { user, login, register } = useAuth();
  const nav = useNavigate();
  const loc = useLocation();
  const [mode, setMode] = useState('login');
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (user) return <Navigate to={loc.state?.from || '/'} replace />;

  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      if (mode === 'login') await login(form.email, form.password);
      else await register(form.name, form.email, form.password);
      nav(loc.state?.from || '/', { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <div className="auth-visual">
        <Suspense fallback={null}><DepthHero points={20000} /></Suspense>
        <div className="brand"><BrandMark /> Voxa</div>
      </div>
      <div className="auth-card">
        <form onSubmit={submit} className="stack" style={{ gap: 16 }}>
          <div>
            <h1 className="page-title" style={{ fontSize: 'clamp(34px, 8vw, 50px)' }}>
              {mode === 'login' ? 'Welcome back' : 'Create your studio'}
            </h1>
            <p className="page-sub">Capture objects and rooms, turn them into 3D models, measure them and place them in AR.</p>
          </div>
          <Segmented label="Account" value={mode} onChange={(m) => { setMode(m); setError(''); }}
            options={[{ value: 'login', label: 'Sign in' }, { value: 'register', label: 'Create account' }]} />
          {mode === 'register' && (
            <Field label="Name"><input className="input" value={form.name} onChange={set('name')} autoComplete="name" required minLength={2} /></Field>
          )}
          <Field label="Email"><input className="input" type="email" value={form.email} onChange={set('email')} autoComplete="email" required inputMode="email" /></Field>
          <Field label="Password" hint={mode === 'register' ? 'At least 8 characters.' : undefined}>
            <input className="input" type="password" value={form.password} onChange={set('password')} autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'register' ? 8 : 1} />
          </Field>
          {error && <div className="error-box" role="alert">{error}</div>}
          <button className="btn block" disabled={busy}>
            {busy && <span className="spinner" />} {mode === 'login' ? 'Sign in' : 'Create account'}
          </button>
        </form>
      </div>
    </div>
  );
}
