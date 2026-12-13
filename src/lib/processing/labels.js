// Class vocabularies and colours for semantic segmentation results (M11).

// Geometric baseline classes (used when no pretrained model ran on the scan)
export const GEO_CLASSES = ['unlabelled', 'floor', 'wall', 'ceiling', 'surface', 'object', 'clutter'];

const FIXED = {
  unlabelled: '#8A8F99', floor: '#C9A66B', wall: '#7FA6C6', ceiling: '#E6E0CC', surface: '#F07A2B',
  object: '#B4237A', clutter: '#5B6372', table: '#F07A2B', chair: '#D6457A', person: '#F9D65C',
  sofa: '#8C5AC8', bed: '#5A7BC8', cabinet: '#3E9C8F', door: '#A6784F', windowpane: '#9BD1E5', window: '#9BD1E5',
  plant: '#5FAF5A', sky: '#B9D7F0', tree: '#4E8F4A', grass: '#7BBF5A', car: '#C8423C', building: '#9A8F86',
  shelf: '#3E9C8F', 'small object': '#E58FB8', box: '#C99A4B',
};

export function hexToRgb(hex) {
  const v = parseInt(hex.slice(1), 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

function hashColor(name) {
  let h = 2166136261;
  for (let i = 0; i < name.length; i++) h = Math.imul(h ^ name.charCodeAt(i), 16777619);
  const hue = Math.abs(h) % 360;
  // HSL(hue, 55%, 55%) → hex
  const s = 0.55, l = 0.55;
  const k = (n) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return '#' + [f(0), f(8), f(4)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function classColor(name) {
  const key = String(name).toLowerCase().split(',')[0].trim();
  return FIXED[key] || hashColor(key);
}

export function prettyClass(name) {
  const s = String(name).split(',')[0].trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Builds the class summary stored in scan.ai.segmentation.classes */
export function summarizeClasses(labels, classes) {
  const counts = new Uint32Array(Math.max(classes.length, 1));
  if (labels) for (let i = 0; i < labels.length; i++) if (labels[i] < counts.length) counts[labels[i]]++;
  const total = labels ? labels.length : 0;
  return classes.map((name, id) => ({
    id, name, color: classColor(name), count: counts[id] || 0, share: total ? (counts[id] || 0) / total : 0,
  }));
}

// Depth-map ramp used across the UI (indigo → magenta → orange → yellow)
export const RAMP = ['#2B1B5A', '#6A1F78', '#B4237A', '#E2513F', '#F07A2B', '#F9D65C'];
const RAMP_RGB = RAMP.map(hexToRgb);
export function rampColor(t) {
  const x = Math.max(0, Math.min(1, t)) * (RAMP_RGB.length - 1);
  const i = Math.min(Math.floor(x), RAMP_RGB.length - 2);
  const f = x - i;
  const a = RAMP_RGB[i], b = RAMP_RGB[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}
