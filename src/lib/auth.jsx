import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { api, getToken, setToken } from './api.js';

const AuthCtx = createContext(null);
export const useAuth = () => useContext(AuthCtx);

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(!!getToken());

  useEffect(() => {
    if (!getToken()) return;
    api('/api/auth/me').then((d) => setUser(d.user)).catch(() => setToken(null)).finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    const onUnauth = () => { setToken(null); setUser(null); };
    window.addEventListener('voxa:unauthorized', onUnauth);
    return () => window.removeEventListener('voxa:unauthorized', onUnauth);
  }, []);

  const login = useCallback(async (email, password) => {
    const d = await api('/api/auth/login', { method: 'POST', body: { email, password } });
    setToken(d.token); setUser(d.user);
  }, []);
  const register = useCallback(async (name, email, password) => {
    const d = await api('/api/auth/register', { method: 'POST', body: { name, email, password } });
    setToken(d.token); setUser(d.user);
  }, []);
  const logout = useCallback(() => { setToken(null); setUser(null); }, []);
  const updateUser = useCallback(async (patch) => {
    const d = await api('/api/auth/me', { method: 'PATCH', body: patch });
    setUser(d.user);
    return d.user;
  }, []);

  return <AuthCtx.Provider value={{ user, loading, login, register, logout, updateUser }}>{children}</AuthCtx.Provider>;
}
