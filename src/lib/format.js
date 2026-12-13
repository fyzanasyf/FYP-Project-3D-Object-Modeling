export function bytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i ? 1 : 0)} ${u[i]}`;
}

export const num = (n) => (n == null ? '–' : Number(n).toLocaleString('en-GB'));

export function compact(n) {
  if (n == null) return '–';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (n >= 1e3) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(n);
}

/** Formats metres in the user's preferred unit. */
export function distance(m, pref = 'metric-cm') {
  if (m == null || !isFinite(m)) return '–';
  if (pref === 'metric-m' || m >= 10) return `${m.toFixed(m >= 10 ? 1 : 2)} m`;
  if (m < 0.01) return `${(m * 1000).toFixed(1)} mm`;
  return `${(m * 100).toFixed(1)} cm`;
}

export function when(d) {
  if (!d) return '';
  const date = new Date(d);
  const diff = (Date.now() - date.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} d ago`;
  return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

export const STATUS_LABEL = {
  uploaded: 'Uploaded', validated: 'Waiting to process', processing: 'Processing', ready: 'Ready', failed: 'Needs attention',
};
export const SOURCE_LABEL = { camera: 'Camera', upload: 'PLY upload', 'ios-app': 'iOS LiDAR app', demo: 'Demo room' };
