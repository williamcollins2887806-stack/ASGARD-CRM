/**
 * Построение сплошного силуэта из контурной иконки — с корректной геометрией.
 *
 * Два принципа:
 *
 * 1. ДЫРКИ. Каждый подпуть рендерим отдельно и снимаем getBBox(). Подпуть,
 *    чья рамка целиком внутри другой, — это дырка (зрачок, просвет). Их
 *    отбрасываем. Заливаем только внешние контуры, КАЖДЫЙ отдельным <path>:
 *    отдельные path-элементы не вырезают дырки друг в друге, поэтому не важна
 *    ориентация обхода и fill-rule.
 *
 * 2. ОТНОСИТЕЛЬНЫЕ КОМАНДЫ. В исходном d подпуть может начинаться с `m`
 *    (относительный move) — например у user-group пятый подпуть это
 *    `m-1.117 1.959...`. Относительный `m` считается от текущей точки, а если
 *    выдернуть подпуть отдельно — от (0,0), и иконка уедет. Поэтому ведём
 *    учёт текущей точки и пересчитываем стартовый move в абсолютный `M`.
 *
 * Запуск: node tools/make_solid_icons.mjs
 */
import { chromium } from 'playwright';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const reportDir = join(root, 'tests', 'reports', 'ting_desktop_clean');
mkdirSync(reportDir, { recursive: true });

const build = JSON.parse(readFileSync(join(reportDir, '_solid_build.json'), 'utf8'));

/* Число аргументов по командам SVG path. */
const ARGS = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

/**
 * Разбить d на подпути, приведя стартовый move к абсолютному.
 * Возвращает [{ d, startRel }], где startRel — был ли исходный move относительным.
 */
function splitAbsolute(d) {
  const tokens = d.match(/[a-zA-Z][^a-zA-Z]*/g) || [];
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  const out = [];
  let cur = '';
  let curStartRel = false;

  const pushCur = () => {
    if (cur.trim()) out.push({ d: cur.trim(), startRel: curStartRel });
    cur = '';
  };

  for (const tok of tokens) {
    const cmd = tok[0];
    const low = cmd.toLowerCase();
    const nums = (tok.slice(1).match(/[-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?\d+)?/g) || []).map(Number);
    const n = ARGS[low];

    if (low === 'z') {
      cur += 'Z ';
      cx = startX; cy = startY;
      continue;
    }

    if (n === 0) continue;

    // Команда может содержать несколько наборов аргументов — идём по ним.
    for (let i = 0; i + n <= nums.length; i += n) {
      const a = nums.slice(i, i + n);

      if (low === 'm') {
        // Новый подпуть: закрываем предыдущий.
        pushCur();
        const rel = cmd === 'm';
        const ax = rel ? cx + a[0] : a[0];
        const ay = rel ? cy + a[1] : a[1];
        curStartRel = rel && (cx !== 0 || cy !== 0);
        // Всегда пишем абсолютный M — именно это чинит «уехавшие» подпути.
        cur += `M${ax} ${ay} `;
        cx = ax; cy = ay;
        startX = ax; startY = ay;
        // Продолжение аргументов после M трактуется как L (line).
        continue;
      }

      if (low === 'l') {
        cur += (cmd === 'l' ? `l${a[0]} ${a[1]} ` : `L${a[0]} ${a[1]} `);
        cx = cmd === 'l' ? cx + a[0] : a[0];
        cy = cmd === 'l' ? cy + a[1] : a[1];
      } else if (low === 'h') {
        cur += (cmd === 'h' ? `h${a[0]} ` : `H${a[0]} `);
        cx = cmd === 'h' ? cx + a[0] : a[0];
      } else if (low === 'v') {
        cur += (cmd === 'v' ? `v${a[0]} ` : `V${a[0]} `);
        cy = cmd === 'v' ? cy + a[1] : a[0];
      } else if (low === 'c') {
        cur += (cmd === 'c' ? 'c' : 'C') + a.join(' ') + ' ';
        const lastX = cmd === 'c' ? cx + a[4] : a[4];
        const lastY = cmd === 'c' ? cy + a[5] : a[5];
        cx = lastX; cy = lastY;
      } else if (low === 's' || low === 'q') {
        cur += (cmd === cmd.toUpperCase() ? cmd : cmd) + a.join(' ') + ' ';
        const lx = cmd === low ? cx + a[n - 2] : a[n - 2];
        const ly = cmd === low ? cy + a[n - 1] : a[n - 1];
        cx = lx; cy = ly;
      } else if (low === 't') {
        cur += (cmd === low ? 't' : 'T') + a.join(' ') + ' ';
        cx = cmd === low ? cx + a[0] : a[0];
        cy = cmd === low ? cy + a[1] : a[1];
      } else if (low === 'a') {
        cur += (cmd === low ? 'a' : 'A') + a.join(' ') + ' ';
        cx = cmd === low ? cx + a[5] : a[5];
        cy = cmd === low ? cy + a[6] : a[6];
      }
    }
  }
  pushCur();
  return out;
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
await page.setContent('<body style="margin:0;background:#1a1a1d"></body>');

const wrap = (inner, size = 30) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;

const SOLID = {};
const ORIGINAL = {};

for (const [key, data] of Object.entries(build)) {
  const subs = [];
  for (const d of data.subpaths) subs.push(...splitAbsolute(d));

  const boxes = await page.evaluate((paths) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.style.cssText = 'position:fixed;left:-999px';
    document.body.appendChild(svg);
    const out = [];
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
      const b = p.getBBox();
      out.push({ x: b.x, y: b.y, w: b.width, h: b.height, area: b.width * b.height });
      svg.removeChild(p);
    }
    svg.remove();
    return out;
  }, subs.map((s) => s.d));

  // Дырка: рамка целиком внутри другой и строго меньше по площади.
  const hole = boxes.map((b, i) => boxes.some((o, j) => {
    if (i === j) return false;
    return b.x >= o.x - 0.06 && b.y >= o.y - 0.06
      && b.x + b.w <= o.x + o.w + 0.06 && b.y + b.h <= o.y + o.h + 0.06
      && b.area < o.area - 0.02;
  }));

  const outer = subs.filter((_, i) => !hole[i]).map((s) => s.d);
  const holes = subs.filter((_, i) => hole[i]).map((s) => s.d);
  SOLID[key] = outer;
  ORIGINAL[key] = data.subpaths;

  const fixedRel = subs.filter((s) => s.startRel).length;
  console.log(`${key.padEnd(8)} подпутей ${subs.length}: внешних ${outer.length}, дырок ${holes.length}, относительных стартов исправлено ${fixedRel}`);
}

const fillAll = (paths) => paths.map((d) => `<path fill="currentColor" d="${d}"/>`).join('');
const asOutline = (paths) => paths.map((d) => `<path fill="none" stroke="currentColor" stroke-width="1.6" d="${d}"/>`).join('');

const refMic = [
  'M12 2a5 5 0 0 0-5 5v4a5 5 0 0 0 10 0V7a5 5 0 0 0-5-5',
  'M10.546 18.868A8 8 0 0 1 4 11h1.5a6.5 6.5 0 1 0 13 0H20a8 8 0 0 1-6.546 7.868L13 22.5h-2z',
];

const ICONS = [['Люди', 'people'], ['Чат', 'chat']];
let rows = '';
for (const [label, key] of ICONS) {
  rows += `<div class="row">
    <div class="lbl">${label}</div>
    <div class="cell"><div class="circle">${wrap(asOutline(ORIGINAL[key]), 30)}</div><div class="cap">как сейчас</div></div>
    <div class="cell"><div class="circle">${wrap(fillAll(SOLID[key]), 30)}</div><div class="cap">сплошной силуэт</div></div>
  </div>`;
}

const html = `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><title>Сплошные иконки</title>
<style>
 body{margin:0;background:#1a1a1d;color:#F4F6F8;font:600 13px/1.4 Manrope,system-ui,sans-serif}
 .wrap{padding:24px 28px}
 h2{font-size:15px;margin:0 0 3px}
 .sub{color:rgba(244,246,248,.55);font-size:12px;font-weight:500;margin-bottom:16px}
 .ref{display:flex;align-items:center;gap:14px;padding:9px 13px;margin-bottom:18px;
   background:rgba(255,255,255,.05);border-radius:14px;width:fit-content}
 .refcap{font-size:11px;color:#C8A84E;font-weight:800;letter-spacing:.6px;text-transform:uppercase}
 .row{display:flex;align-items:center;gap:16px;margin-bottom:10px}
 .lbl{width:80px;font-size:12px;color:rgba(244,246,248,.72)}
 .cell{width:140px;text-align:center}
 .circle{width:60px;height:60px;border-radius:50%;background:rgba(255,255,255,.10);
   display:grid;place-items:center;margin:0 auto 7px;color:#F4F6F8}
 .cap{font-size:10.5px;color:rgba(244,246,248,.6)}
</style></head><body><div class="wrap">
<h2>Люди и Чат: сплошной силуэт</h2>
<div class="sub">Внешние контуры залиты целиком, внутренние дырки отброшены, относительные старты пересчитаны в абсолютные.</div>
<div class="ref"><div class="refcap">Эталон</div>
  <div class="cell"><div class="circle">${wrap(fillAll(refMic), 30)}</div><div class="cap">микрофон (solid)</div></div></div>
${rows}</div></body></html>`;

writeFileSync(join(reportDir, '_solid_compare.html'), html, 'utf8');
await page.goto('file:///' + join(reportDir, '_solid_compare.html').replace(/\\/g, '/'), { waitUntil: 'load' });
await page.waitForTimeout(300);
await page.screenshot({ path: join(reportDir, 'icon-solid.png'), fullPage: true });

writeFileSync(join(reportDir, '_solid_paths.json'), JSON.stringify(SOLID, null, 2), 'utf8');
console.log('\nскриншот: ting_desktop_clean/icon-solid.png');
console.log(JSON.stringify(SOLID, null, 2).slice(0, 200));

await browser.close();
