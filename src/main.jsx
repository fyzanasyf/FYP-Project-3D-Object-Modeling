import React from 'react';
import ReactDOM from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.jsx';
import '@fontsource-variable/bricolage-grotesque/opsz.css';
import './styles/global.css';

registerSW({ immediate: true });

// After a new deploy, a page still running the old version may ask for files that no longer exist.
// Reload once to pick up the new version instead of failing silently.
window.addEventListener('vite:preloadError', (e) => {
  if (sessionStorage.getItem('voxa.reloaded')) return;
  e.preventDefault();
  sessionStorage.setItem('voxa.reloaded', '1');
  window.location.reload();
});
window.addEventListener('load', () => setTimeout(() => sessionStorage.removeItem('voxa.reloaded'), 10000));

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);