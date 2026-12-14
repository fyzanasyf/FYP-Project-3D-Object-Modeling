// The Voxa mark: a glass isometric cube (the 3D model) inside a 360° orbit ring (the capture path),
// in the slate palette. The cube's top edges form a soft "V".
// One source for the in-app logo (BrandMark), favicon.svg and the PWA / Apple icons (npm run icons).

/**
 * Inner SVG markup for a 64 × 64 viewBox.
 * @param {object} o
 * @param {string} o.id       prefix for gradient ids (must be unique per document)
 * @param {'rounded'|'square'|'maskable'} o.variant
 *   rounded: app tile and favicon; square: full-bleed (iOS rounds it); maskable: Android safe zone padding
 */
export function markInner({ id = 'vx', variant = 'rounded' } = {}) {
  const scale = variant === 'maskable' ? 0.74 : variant === 'square' ? 0.9 : 1;
  const t = `translate(${32 - 32 * scale} ${32 - 32 * scale}) scale(${scale})`;
  const s = 15.5, cx = 32, cy = 31, k = 0.866;
  const T = [cx, cy - s], UL = [cx - s * k, cy - s / 2], UR = [cx + s * k, cy - s / 2], C = [cx, cy];
  const LL = [cx - s * k, cy + s / 2], LR = [cx + s * k, cy + s / 2], B = [cx, cy + s];
  const n = (v) => +v.toFixed(2);
  const pt = (q) => `${n(q[0])} ${n(q[1])}`;
  const poly = (...pts) => 'M' + pts.map(pt).join('L') + 'Z';
  const ox = 32, oy = 35, rx = 25, ry = 8.2;
  const th = (38 * Math.PI) / 180;
  const dot = [n(ox + rx * Math.cos(th)), n(oy + ry * Math.sin(th))];
  const bg = variant === 'rounded'
    ? `<rect width="64" height="64" rx="15" fill="url(#${id}bg)"/><rect x="0.75" y="0.75" width="62.5" height="62.5" rx="14.3" fill="none" stroke="#F0F5F7" stroke-opacity="0.14" stroke-width="1.2"/>`
    : `<rect width="64" height="64" fill="url(#${id}bg)"/>`;
  return `<defs>
<radialGradient id="${id}bg" cx="0.3" cy="0.18" r="0.95"><stop offset="0" stop-color="#2E4458"/><stop offset="0.55" stop-color="#182531"/><stop offset="1" stop-color="#101820"/></radialGradient>
<linearGradient id="${id}top" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#FFFFFF"/><stop offset="0.55" stop-color="#E2ECF2"/><stop offset="1" stop-color="#B8D0DE"/></linearGradient>
<linearGradient id="${id}left" x1="0" y1="0" x2="0.4" y2="1"><stop offset="0" stop-color="#9DB8CC"/><stop offset="1" stop-color="#5E7B93"/></linearGradient>
<linearGradient id="${id}right" x1="1" y1="0" x2="0.4" y2="1"><stop offset="0" stop-color="#6683A0"/><stop offset="1" stop-color="#344A5F"/></linearGradient>
<linearGradient id="${id}ring" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#7394AC"/><stop offset="0.6" stop-color="#D6E4EC"/><stop offset="1" stop-color="#F0F5F7"/></linearGradient>
<radialGradient id="${id}glow"><stop offset="0" stop-color="#F0F5F7" stop-opacity="0.9"/><stop offset="1" stop-color="#B8D0DE" stop-opacity="0"/></radialGradient>
<radialGradient id="${id}halo"><stop offset="0" stop-color="#7394AC" stop-opacity="0.42"/><stop offset="0.6" stop-color="#7394AC" stop-opacity="0.08"/><stop offset="1" stop-color="#7394AC" stop-opacity="0"/></radialGradient>
</defs>
${bg}
<g transform="${t}">
<circle cx="32" cy="31" r="24" fill="url(#${id}halo)"/>
<path d="M${ox - rx} ${oy} A${rx} ${ry} 0 0 1 ${ox + rx} ${oy}" transform="rotate(-16 ${ox} ${oy})" fill="none" stroke="#7394AC" stroke-opacity="0.5" stroke-width="1.4" stroke-linecap="round"/>
<path d="${poly(UL, C, B, LL)}" fill="url(#${id}left)"/>
<path d="${poly(C, UR, LR, B)}" fill="url(#${id}right)"/>
<path d="${poly(T, UR, C, UL)}" fill="url(#${id}top)"/>
<path d="${poly(T, UR, LR, B, LL, UL)}" fill="none" stroke="#D6E4EC" stroke-opacity="0.35" stroke-width="0.7" stroke-linejoin="round"/>
<path d="M${pt(UL)}L${pt(C)}L${pt(UR)}M${pt(C)}L${pt(B)}" fill="none" stroke="#F0F5F7" stroke-opacity="0.75" stroke-width="0.8" stroke-linejoin="round"/>
<g transform="rotate(-16 ${ox} ${oy})">
<path d="M${ox + rx} ${oy} A${rx} ${ry} 0 0 1 ${ox - rx} ${oy}" fill="none" stroke="url(#${id}ring)" stroke-width="2" stroke-linecap="round"/>
<circle cx="${dot[0]}" cy="${dot[1]}" r="4.6" fill="url(#${id}glow)"/>
<circle cx="${dot[0]}" cy="${dot[1]}" r="1.9" fill="#FFFFFF"/>
</g>
</g>`;
}

/** A complete standalone SVG document. */
export function markSvg(o = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${markInner(o)}</svg>`;
}
