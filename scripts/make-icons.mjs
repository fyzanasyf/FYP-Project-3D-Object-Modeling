// Generates favicon.svg and the PWA / Apple touch icons from src/lib/brandMark.js (run: npm run icons).
// Rasterising uses Playwright's Chromium, which is not a project dependency:
//   npm i --no-save playwright && npx playwright install chromium && npm run icons
import { writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { markSvg } from '../src/lib/brandMark.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
writeFileSync(join(root, 'favicon.svg'), markSvg({ id: 'f', variant: 'rounded' }) + '\n');

let chromium;
try { ({ chromium } = await import('playwright')); } catch {
  console.error('favicon.svg written. To render the PNG icons, install Playwright first:\n  npm i --no-save playwright && npx playwright install chromium');
  process.exit(1);
}
const targets = [
  ['icons/icon-192.png', 192, 'rounded', true],
  ['icons/icon-512.png', 512, 'rounded', true],
  ['icons/icon-maskable-512.png', 512, 'maskable', false],
  ['apple-touch-icon.png', 180, 'square', false], // iOS rounds the corners itself
];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 600, height: 600 } });
for (const [file, size, variant, transparent] of targets) {
  const svg = markSvg({ id: 'i', variant }).replace('<svg ', `<svg width="${size}" height="${size}" `);
  await page.setContent(`<html><body style="margin:0;background:transparent">${svg}</body></html>`);
  await page.locator('svg').screenshot({ path: join(root, file), omitBackground: transparent });
  console.log('wrote', file);
}
await browser.close();
