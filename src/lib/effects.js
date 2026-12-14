// Visual effects level.
// Live glass blur (backdrop-filter) and always-running decorative animations are cheap on iPhones,
// but on most Android phones Chrome has to re-blur every glass surface on every frame, which
// starves the main thread and makes taps feel late. "Smooth" mode keeps the look (gradients,
// glass tints, shadows) but drops live blur, decorative loops and lowers WebGL resolution.
const KEY = 'voxa.effects';

function read() {
  try { return localStorage.getItem(KEY) || 'auto'; } catch { return 'auto'; }
}

/** 'auto' | 'full' | 'smooth' as chosen in Profile. */
export function effectsSetting() {
  const v = read();
  return v === 'full' || v === 'smooth' ? v : 'auto';
}

/** True when this device should get the lighter rendering by default. */
export function autoSmooth() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  if (/Android/i.test(ua)) return true;
  if (navigator.deviceMemory && navigator.deviceMemory <= 4) return true;
  try { if (matchMedia('(prefers-reduced-transparency: reduce)').matches) return true; } catch { /* old browser */ }
  return false;
}

/** True when the smooth (lighter) rendering is in effect. */
export function isSmooth() {
  const s = effectsSetting();
  return s === 'smooth' || (s === 'auto' && autoSmooth());
}

/** Puts the `lite` class on <html> so the stylesheet can switch effects off. */
export function applyEffects() {
  document.documentElement.classList.toggle('lite', isSmooth());
}

export function setEffectsSetting(v) {
  try { if (v === 'auto') localStorage.removeItem(KEY); else localStorage.setItem(KEY, v); } catch { /* private mode */ }
  applyEffects();
}

/** Device pixel ratio to render WebGL at: full mode up to 2, smooth mode up to 1.5. */
export function renderPixelRatio() {
  return Math.min(window.devicePixelRatio || 1, isSmooth() ? 1.5 : 2);
}
