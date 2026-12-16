'use strict';
/**
 * Стенд клавиатуры с T9: полоса предсказаний + раскладка.
 * Геометрия и токены — как в MimirKeyboard.jsx.
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');
const ROW1 = ['й', 'ц', 'у', 'к', 'е', 'н', 'г', 'ш', 'щ', 'з', 'х'];
const ROW2 = ['ф', 'ы', 'в', 'а', 'п', 'р', 'о', 'л', 'д', 'ж', 'э'];
const ROW3 = ['я', 'ч', 'с', 'м', 'и', 'т', 'ь', 'б', 'ю', 'ё'];
const QUICK = ['тендер', 'просчёт', 'смета', 'МТР', 'срок'];
const HINTS = ['тендер', 'тендерный', 'тендеры'];

const HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>
:root{--bg-primary:#0b0b0f;--bg-surface:#141418;--bg-surface-alt:#1e1e25;
 --border-norse:rgba(200,168,78,.16);--text-primary:#F5F5F7;
 --text-secondary:rgba(245,245,247,.60);--text-tertiary:rgba(245,245,247,.34);
 --gold:#c8a84e;--gold-fill:#c8a84e;--text-on-gold:#1a1000;--safe-bottom:0px}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg-primary);height:100vh;display:flex;flex-direction:column;
 justify-content:flex-end;font-family:-apple-system,"SF Pro Text",Roboto,sans-serif}
.chat{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.bub{max-width:78%;padding:9px 13px;border-radius:17px;font-size:15px;line-height:1.35}
.ai{align-self:flex-start;background:var(--bg-surface);color:var(--text-primary);border-bottom-left-radius:5px}
.composer{padding:8px 10px;border-top:.5px solid var(--border-norse);display:flex;gap:8px;align-items:flex-end}
.field{flex:1;background:var(--bg-surface-alt);border:.5px solid var(--border-norse);
 border-radius:17px;padding:7px 40px 7px 13px;min-height:36px;position:relative;font-size:15px;color:var(--text-primary)}
.send{position:absolute;right:5px;bottom:4px;width:30px;height:30px;border-radius:15px;border:none;
 background:var(--gold-fill);color:var(--text-on-gold);font-size:14px}
.kb{flex-shrink:0;background:var(--bg-surface);border-top:.5px solid var(--border-norse);
 padding:6px 3px calc(6px + var(--safe-bottom))}
.t9{display:flex;gap:4px;padding:0 3px 4px;border-bottom:.5px solid var(--border-norse);margin-bottom:2px}
.t9 b{flex:1;height:30px;border-radius:7px;display:flex;align-items:center;justify-content:center;
 font-size:14px;font-weight:400;color:var(--text-secondary);overflow:hidden;white-space:nowrap}
.t9 b:first-child{background:var(--bg-surface-alt);color:var(--text-primary);font-weight:500}
.quick{display:flex;gap:6px;padding:0 3px 2px}
.quick b{height:26px;padding:0 11px;border-radius:13px;background:var(--bg-surface-alt);
 color:var(--text-tertiary);font-size:12px;display:flex;align-items:center}
.row{display:flex;gap:6px;padding:0 3px;margin-top:6px}
.row.mid{padding-left:28px;padding-right:28px}
.row .k{flex:1;height:44px;border-radius:8px;border:none;background:var(--bg-surface-alt);
 color:var(--text-primary);font-size:19px;display:flex;align-items:center;justify-content:center}
.row .u{height:44px;border-radius:8px;border:none;background:transparent;
 color:var(--text-secondary);font-size:13px;display:flex;align-items:center;justify-content:center}
.wide{width:50px}.narrow{width:58px;font-size:11px}
.space{font-size:14px;color:var(--text-tertiary)}
</style></head><body>
<div class="chat"><div class="bub ai">Ведомость объёмов по тендеру 2218 — 42 позиции. Что сверить?</div></div>
<div class="composer"><div class="field">Проверь тенд<span class="send">➤</span></div></div>
<div class="kb">
  <div class="t9">${HINTS.map((h) => `<b>${h}</b>`).join('')}</div>
  <div class="quick">${QUICK.map((w) => `<b>${w}</b>`).join('')}</div>
  <div class="row">${ROW1.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row mid">${ROW2.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row"><button class="u wide">123</button>
    <div style="display:flex;gap:6px;flex:1">${ROW3.map((k) => `<button class="k">${k}</button>`).join('')}</div>
    <button class="u wide">⌫</button></div>
  <div class="row"><button class="u narrow">ввод</button>
    <button class="k space">пробел</button><button class="u narrow">.</button></div>
</div></body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const stand = path.join(OUT, '_kb-t9.html');
  fs.writeFileSync(stand, HTML, 'utf8');
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true
  });
  const page = await ctx.newPage();
  await page.goto('file:///' + stand.replace(/\\/g, '/'));
  await page.waitForTimeout(700);

  const facts = await page.evaluate(() => {
    const kb = document.querySelector('.kb');
    const r = kb.getBoundingClientRect();
    const t9 = document.querySelectorAll('.t9 b').length;
    return {
      t9, keys: kb.querySelectorAll('button').length,
      height: Math.round(r.height), bottom: Math.round(r.bottom),
      viewportH: window.innerHeight
    };
  });
  console.log('KB', JSON.stringify(facts));
  await page.screenshot({ path: path.join(OUT, 'mimir-mobile-keyboard-t9.png') });
  await browser.close();
  fs.unlinkSync(stand);
  const ok = facts.t9 === 3 && facts.height < 300 && facts.bottom <= facts.viewportH + 1;
  console.log(ok ? 'KB_T9_OK' : 'KB_T9_FAIL');
  process.exit(ok ? 0 : 1);
})();
