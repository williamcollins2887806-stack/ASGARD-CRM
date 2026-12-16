/**
 * Почему у кнопки «Завершить» 0 путей.
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const harnessSrc = readFileSync(join(root, 'tests', 'ting', 'verifiers', 'shot_matrix.js'), 'utf8');
const m = harnessSrc.match(/const HARNESS = `([\s\S]*?)`;\n/);
let h = m[1].replace(/\\\\/g, '\\').replace(/\\`/g, '`').replace(/\\\$/g, '$');
h = h.replace('<script src="/assets/js/ting_icons.js"></script>',
  '<script src="/assets/js/ting_icon_paths.js"></script>\n<script src="/assets/js/ting_icons.js"></script>');

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (url === '/' || url.endsWith('ting-harness.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(h); return;
  }
  try {
    const f = join(root, 'public', url.replace(/^\//, ''));
    res.writeHead(200, { 'Content-Type': TYPES[extname(f).toLowerCase()] || 'application/octet-stream' });
    res.end(readFileSync(f));
  } catch { res.writeHead(404); res.end('404'); }
});
await new Promise((r) => server.listen(8896, '127.0.0.1', r));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
await page.goto('http://127.0.0.1:8896/ting-harness.html#/ting?view=room&slug=k7m2qx', { waitUntil: 'load' });
await page.waitForTimeout(2500);

const res = await page.evaluate(() => {
  const out = {
    keys: Object.keys(window.TingIcons || {}),
    hasEndCall: typeof (window.TingIcons || {}).endCall,
    endCallResult: '',
    endCallLen: 0,
    btnHtml: '',
  };
  try {
    const s = window.TingIcons.endCall();
    out.endCallResult = String(s).slice(0, 160);
    out.endCallLen = String(s).length;
  } catch (e) {
    out.endCallResult = 'THROW: ' + String(e);
  }
  const btn = document.querySelector('[data-act="host-end-open"]');
  out.btnHtml = btn ? btn.innerHTML.slice(0, 200) : 'кнопки нет (isHost?)';
  out.isHost = !!btn;
  return out;
});

console.log('ключи:', res.keys.join(', '));
console.log('typeof endCall:', res.hasEndCall);
console.log('длина результата:', res.endCallLen);
console.log('результат:', res.endCallResult);
console.log('есть кнопка host-end:', res.isHost);
console.log('html кнопки:', res.btnHtml);

await browser.close();
server.close();
