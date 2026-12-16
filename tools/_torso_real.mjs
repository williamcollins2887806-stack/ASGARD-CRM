/**
 * Сравнение правого торса: исходная дуга против перерисованной капсулы,
 * на реальном размере иконки (24px) и в доке (52px кнопка).
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const full = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const headL = full.people[0];
const bodyL = full.people[2];
const headR = full.people[5];
const oldTorso = full.people[4];

const NEW_TORSO = 'M19.2 14 h0.8 a3.1 3.1 0 0 1 0 6.2 h-0.8 a3.1 3.1 0 0 1 0 -6.2 z';

const F = (d) => `<path fill="currentColor" d="${d}"/>`;
const base = F(headL) + F(bodyL) + F(headR);

const sizes = [24, 32, 52];
let rows = '';
for (const s of sizes) {
  rows += `<div class="row"><div class="lbl">${s}px</div>
    <div class="circle" style="width:${s + 14}px;height:${s + 14}px">
      <svg viewBox="0 0 24 24" width="${s}" height="${s}">${base + F(oldTorso)}</svg></div>
    <div class="circle" style="width:${s + 14}px;height:${s + 14}px">
      <svg viewBox="0 0 24 24" width="${s}" height="${s}">${base + F(NEW_TORSO)}</svg></div>
  </div>`;
}

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 12px system-ui}
 .wrap{padding:18px 22px}
 .hdr{display:flex;gap:80px;margin-bottom:12px;color:#C8A84E;font-size:11px;
   letter-spacing:.5px;text-transform:uppercase}
 .row{display:flex;align-items:center;gap:14px;margin-bottom:12px}
 .lbl{width:44px;color:rgba(244,246,248,.55);font-size:11px}
 .circle{border-radius:50%;background:rgba(255,255,255,.10);color:#F4F6F8;
   display:grid;place-items:center}
</style></head><body><div class="wrap">
<div class="hdr"><span>старый торс (дуга)</span><span>новый торс (капсула)</span></div>
${rows}</div></body></html>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 460, height: 300 }, deviceScaleFactor: 3 });
const f = join(dir, '_torso_real.html');
writeFileSync(f, html, 'utf8');
await page.goto('file:///' + f.replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.screenshot({ path: join(dir, 'right-torso-real.png'), fullPage: true });
console.log('скриншот: right-torso-real.png');
await browser.close();
