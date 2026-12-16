/**
 * Снимок кадров игры для приёмки. Playwright, детерминированно.
 *   node tools/game_oil_shots.mjs
 * Результат: docs/game-concepts/oil/shots/*.png
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'docs', 'game-concepts', 'oil', 'shots');
const BASE = process.env.AO_BASE || 'http://127.0.0.1:8777';

const SHOTS = [
  { name: '01-field-1rig', q: 'rigs=1&tier=1&theta=0.4', vp: [390, 844] },
  { name: '02-field-tap', q: 'rigs=1&tier=2&theta=1.1&oil=90', vp: [390, 844] },
  { name: '03-field-2rigs', q: 'rigs=2&tier=2&theta=0.6', vp: [390, 844] },
  { name: '04-field-4rigs', q: 'rigs=4&tier=3&theta=0.9', vp: [390, 844] },
  { name: '05-field-6rigs', q: 'rigs=6&tier=6&theta=0.8', vp: [390, 844] },
  { name: '06-field-12rigs', q: 'rigs=12&tier=6&theta=1.4', vp: [390, 844] },
  { name: '07-shout', q: 'rigs=4&tier=4&theta=1.6&shout=1', vp: [390, 844] },
  { name: '08-rig-modal', q: 'rigs=1&tier=3&modal=rig', vp: [390, 844] },
  { name: '09-map', q: 'rigs=12&tier=3&modal=map', vp: [390, 844] },
  { name: '10-offline', q: 'rigs=1&modal=offline', vp: [390, 844] },
  { name: '11-small-360', q: 'rigs=4&tier=3&theta=0.5', vp: [360, 640] },
];

fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--force-color-profile=srgb'],
});
const ctx = await browser.newContext({ deviceScaleFactor: 2 });
const page = await ctx.newPage();

const errors = [];
page.on('pageerror', (e) => errors.push(String(e.message)));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

let ok = 0;
for (const shot of SHOTS) {
  await page.setViewportSize({ width: shot.vp[0], height: shot.vp[1] });
  await page.goto(`${BASE}/demo/shot.html?${shot.q}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__ready === true, { timeout: 20000 });
  await page.waitForTimeout(420);
  const p = path.join(OUT, `${shot.name}.png`);
  await page.screenshot({ path: p });
  const size = fs.statSync(p).size;
  console.log(`${shot.name}  ${shot.vp[0]}x${shot.vp[1]}  ${(size / 1024).toFixed(0)}KB`);
  ok += 1;
}

console.log(`\nshots=${ok}/${SHOTS.length} errors=${errors.length}`);
if (errors.length) console.log('ERRORS:\n' + errors.slice(0, 10).join('\n'));
await browser.close();
process.exit(errors.length ? 1 : 0);
