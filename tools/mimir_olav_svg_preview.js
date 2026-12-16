'use strict';
/** Рендер сетки SVG-кадров Олава в один PNG для просмотра. */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, 'public', 'game', 'art', 'olav-svg');
const CELL = 280;
const COLS = 5;

(async () => {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.svg')).sort();
  if (!files.length) { console.error('нет SVG'); process.exit(1); }

  const cells = files.map((f) => {
    const src = 'file:///' + path.join(DIR, f).replace(/\\/g, '/');
    const label = f.replace('olav-', '').replace('.svg', '');
    return `<div class="cell"><img src="${src}"><span>${label}</span></div>`;
  }).join('');

  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#141821}
    .grid{display:grid;grid-template-columns:repeat(${COLS},${CELL}px)}
    .cell{width:${CELL}px;height:${CELL + 26}px;display:flex;flex-direction:column;
      align-items:center;justify-content:flex-start;padding-top:6px;box-sizing:border-box}
    .cell img{max-width:100%;max-height:${CELL}px}
    .cell span{color:#8b95a8;font:11px sans-serif;margin-top:2px}
  </style></head><body><div class="grid">${cells}</div></body></html>`;

  const htmlPath = path.join(ROOT, 'tmp', 'olav-svg-grid.html');
  fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
  fs.writeFileSync(htmlPath, html, 'utf8');

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const page = await (await browser.newContext({ viewport: { width: 1600, height: 1200 }, deviceScaleFactor: 2 })).newPage();
  await page.goto('file:///' + htmlPath.replace(/\\/g, '/'), { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  const out = path.join(ROOT, 'tmp', 'olav-svg-grid.png');
  await page.screenshot({ path: out, fullPage: true });
  await browser.close();
  console.log(`сетка: ${path.relative(ROOT, out)}  (${files.length} кадров)`);
})().catch((e) => { console.error(e.message); process.exit(1); });
