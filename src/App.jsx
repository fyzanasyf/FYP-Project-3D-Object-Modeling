import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './lib/auth.jsx';
import { ToastProvider } from './components/Toast.jsx';
import AppShell from './components/AppShell.jsx';
import AuthPage from './pages/AuthPage.jsx';
import Scans from './pages/Scans.jsx';
import Upload from './pages/Upload.jsx';
import Profile from './pages/Profile.jsx';

// Heavy pages (Three.js, AI) are loaded on demand
const Dashboard = lazy(() => import('./pages/Dashboard.jsx'));
const Capture = lazy(() => import('./pages/Capture.jsx'));
const Process = lazy(() => import('./pages/Process.jsx'));
const ScanView = lazy(() => import('./pages/ScanView.jsx'));
const ARPage = lazy(() => import('./pages/ARPage.jsx'));

function Loading() {
  return <div style={{ padding: 40, display: 'flex', gap: 10, alignItems: 'center' }} className="muted"><span className="spinner" /> Loading</div>;
}

function Protected({ children }) {
  const { user, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <Loading />;
  if (!user) return <Navigate to="/login" replace state={{ from: loc.pathname }} />;
  return children;
}

export default function App() {
  return (
    <BrowserRouter>
      <div className="aurora" aria-hidden="true"><i /><i /><i /><i /></div>
      <AuthProvider>
        <ToastProvider>
          <Suspense fallback={<Loading />}>
            <Routes>
              <Route path="/login" element={<AuthPage />} />
              <Route element={<Protected><AppShell /></Protected>}>
                <Route index element={<Dashboard />} />
                <Route path="scans" element={<Scans />} />
                <Route path="scans/:id" element={<ScanView />} />
                <Route path="scans/:id/process" element={<Process />} />
                <Route path="scans/:id/ar" element={<ARPage />} />
                <Route path="capture" element={<Capture />} />
                <Route path="upload" element={<Upload />} />
                <Route path="profile" element={<Profile />} />
              </Route>
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </Suspense>
        </ToastProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}
