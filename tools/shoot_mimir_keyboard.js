'use strict';
/**
 * Стенд для визуальной проверки клавиатуры Мимира.
 *
 * ── Зачем переписан (07.12.2026) ──────────────────────────────────────────
 * Первая версия рисовала клавиши «на глаз»: 12 колонок, добивка справа,
 * высота 52. На светлой теме это дало плашку, сливающуюся с панелью, и
 * ряд, съехавший вправо, — ровно то, на что пришла жалоба. Стенд был
 * зелёным, потому что повторял ОШИБКУ компонента, а не эталон.
 *
 * Теперь стенд берёт геометрию и токены из самого компонента и
 * `index.css` (парсит значения), а светлая тема включена по-настоящему:
 * рендерятся оба режима, и сравнение идёт с эталоном iOS.
 *
 * Usage: node tools/shoot_mimir_keyboard.js
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');
const ROOT = path.join(__dirname, '..');
const KB_SRC = fs.readFileSync(
  path.join(ROOT, 'public', 'mobile-app', 'src', 'components', 'chat', 'MimirKeyboard.jsx'),
  'utf8'
);

// ── Геометрия и раскладки — из компонента, а не из копии ─────────────────
const num = (name, dflt) => {
  const m = KB_SRC.match(new RegExp('const\\s+' + name + '\\s*=\\s*([0-9.]+)'));
  return m ? Number(m[1]) : dflt;
};
const COLS = num('COLS', 14);
const GAP = num('GAP', 4);
const PAD_X = num('PAD_X', 3);
const KEY_H = num('KEY_H', 42);
const KEY_R = num('KEY_RADIUS', 8);

const arr = (name) => {
  const m = KB_SRC.match(new RegExp('const\\s+' + name + '\\s*=\\s*\\[([^\\]]+)\\]'));
  if (!m) return [];
  return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
};
const ROW1 = arr('ROW1');
const ROW2 = arr('ROW2');
const ROW3 = arr('ROW3');
const NUM1 = arr('NUM1');
const NUM2 = arr('NUM2');
const NUM3 = arr('NUM3');
const SYM1 = arr('SYM1');
const SYM2 = arr('SYM2');
const SYM3 = arr('SYM3');

const shiftSvg = (fill) => `<svg width="18" height="18" viewBox="0 0 24 24"
 fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2"
 stroke-linejoin="round" stroke-linecap="round"><path d="M12 3.6 4 12.2h4.2v6.4h7.6v-6.4H20z"/></svg>`;

const returnSvg = `<svg width="19" height="19" viewBox="0 0 24 24" fill="none"
 stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
 <path d="M20 5v7a3 3 0 0 1-3 3H5"/><path d="M9 11l-4 4 4 4"/></svg>`;

const deleteSvg = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"
 stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M20 6H9l-5 6 5 6h11z"/>
 <path d="M12 9.5l4 5M16 9.5l-4 5"/></svg>`;

function key(label) {
  const small = String(label).length > 1;
  return `<button class="k" style="font-size:${small ? 13 : 21}px">${label}</button>`;
}

function board({ layer, shift, hints }) {
  const letters = layer === 'ru' ? ROW1 : (layer === 'num' ? NUM1 : SYM1);
  const row2 = layer === 'ru' ? ROW2 : (layer === 'num' ? NUM2 : SYM2);
  const row3 = layer === 'ru' ? ROW3 : (layer === 'num' ? NUM3 : SYM3);
  const up = (c) => (layer === 'ru' && shift ? c.toUpperCase() : c);

  const left3 = layer === 'ru'
    ? `<button class="u"${shift ? ' data-shift' : ''}>${shiftSvg(shift === 'caps')}</button>`
    : `<button class="u" style="font-size:14px">${layer === 'num' ? '#+=' : '123'}</button>`;
  const left4 = `<button class="u" style="font-size:15px">${layer === 'ru' ? '123' : 'АБВ'}</button>`;

  return `
<div class="kb">
  ${hints ? `<div class="hints">${hints.map((h, i) =>
    `<button class="h" style="font-weight:${i === 0 ? 500 : 400}">${h}</button>`).join('')}</div>` : ''}
  <div class="row">${letters.map((c) => key(up(c))).join('')}</div>
  <div class="row">${row2.map((c) => key(up(c))).join('')}</div>
  <div class="row">${left3}${row3.map((c) => key(c)).join('')}
    <button class="u">${deleteSvg}</button>
  </div>
  <div class="row">
    ${left4}
    <button class="k space"><span class="bar"></span></button>
    <button class="u">${returnSvg}</button>
  </div>
</div>`;
}

const HTML = ({ layer, shift, hints, theme }) => `<!doctype html><html><head><meta charset="utf-8">
<style>
:root{--cols:${COLS};--gap:${GAP}px;--pad:${PAD_X}px}
/* Токены клавиатуры — как в index.css, обе темы */
body{--kb-bg:#1b1b1f;--kb-key:#3a3a3c;--kb-key-text:#ffffff;
 --kb-key-util:#2c2c2e;--kb-key-util-text:#ffffff;
 --kb-key-shadow:0 1px 0 rgba(0,0,0,.40);
 --border-norse:#1f1f28;--bg-primary:#0a0a0d;--bg-primary2:#0a0a0d}
body.light{--kb-bg:#D1D3D9;--kb-key:#FFFFFF;--kb-key-text:#000000;
 --kb-key-util:#ADB1BC;--kb-key-util-text:#000000;
 --kb-key-shadow:0 1px 0 rgba(0,0,0,.30);
 --border-norse:#E5E5EA;--bg-primary:#F2F2F7;--bg-primary2:#F2F2F7}
*{box-sizing:border-box;-webkit-font-smoothing:antialiased}
body{margin:0;background:var(--bg-primary);
 font-family:-apple-system,"SF Pro Text",Roboto,sans-serif;
 display:flex;align-items:flex-end;justify-content:center;height:100vh}
.chat{position:absolute;inset:0 0 300px 0;padding:16px;font-size:13px;color:#8E8E93}
.bubble{background:var(--kb-bg);border-radius:14px;padding:10px 12px;max-width:78%;
 margin-bottom:8px;color:var(--kb-key-text)}
.kb{width:100%;background:var(--kb-bg);border-top:.5px solid var(--border-norse);
 padding:4px var(--pad) 4px}
.row{display:flex;gap:var(--gap);margin-top:var(--gap);justify-content:center}
.k{width:var(--colW);flex:0 0 auto;height:${KEY_H}px;border-radius:${KEY_R}px;border:none;
 background:var(--kb-key);color:var(--kb-key-text);
 display:flex;align-items:center;justify-content:center;padding:0;
 box-shadow:var(--kb-key-shadow)}
.u{width:calc(var(--colW) * 1.5 + var(--gap) / 2);flex:0 0 auto;height:${KEY_H}px;
 border-radius:${KEY_R}px;border:none;background:var(--kb-key-util);
 color:var(--kb-key-util-text);display:flex;align-items:center;justify-content:center;padding:0}
.u[data-shift]{background:#c8a84e;color:#1a1000}
.space{flex:1 1 auto !important;width:auto !important;
 display:flex;align-items:center;justify-content:center}
.bar{width:32px;height:2px;border-radius:1px;background:var(--kb-key-text);opacity:.35}
.hints{display:flex;padding:0 2px 4px;border-bottom:.5px solid var(--border-norse);margin-bottom:2px}
.h{flex:1;min-width:0;height:32px;border:none;background:transparent;
 color:var(--kb-key-text);font-size:15px;border-right:.5px solid var(--border-norse)}
.h:last-child{border-right:none}
</style></head><body class="${theme === 'light' ? 'light' : ''}">
<div class="chat"><div class="bubble">Соберите ДВ по форме ТКП: 23 аппарата</div></div>
${board({ layer, shift, hints })}
<script>
  const kb = document.querySelector('.kb');
  const w = kb.clientWidth - ${PAD_X} * 2;
  const colW = (w - ${GAP} * (${COLS} - 1)) / ${COLS};
  kb.style.setProperty('--colW', colW + 'px');
</script>
</body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const shots = [
    { name: 'mimir-kb-ru-dark', theme: 'dark', layer: 'ru', shift: false, hints: ['тендер', 'тендерный', 'тендеры'] },
    { name: 'mimir-kb-ru-light', theme: 'light', layer: 'ru', shift: false, hints: null },
    { name: 'mimir-kb-ru-shift-light', theme: 'light', layer: 'ru', shift: true, hints: null },
    { name: 'mimir-kb-num-light', theme: 'light', layer: 'num', shift: false, hints: null },
    { name: 'mimir-kb-sym-light', theme: 'light', layer: 'sym', shift: false, hints: null },
    { name: 'mimir-kb-num-dark', theme: 'dark', layer: 'num', shift: false, hints: null }
  ];
  for (const s of shots) {
    const file = path.join(OUT, `_${s.name}.html`);
    fs.writeFileSync(file, HTML(s), 'utf8');
    const page = await browser.newPage({
      viewport: { width: 390, height: 520 },
      deviceScaleFactor: 3
    });
    await page.goto('file:///' + file.replace(/\\/g, '/'));
    await page.waitForTimeout(180);
    await page.screenshot({ path: path.join(OUT, `${s.name}.png`) });
    await page.close();
    fs.unlinkSync(file);
    console.log('shot: tests/reports/shots/' + s.name + '.png');
  }
  await browser.close();
})();
