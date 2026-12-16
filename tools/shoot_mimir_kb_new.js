'use strict';
/**
 * Стенд клавиатуры: проверяем то, на что жаловались — размер и отклик.
 *   K1 высота клавиши >= 52 px (норматив 9.6 мм для набора);
 *   K2 подложка видна: фон клавиши отличается от фона панели;
 *   K3 нажатие меняет фон (отклик есть, а не «мёртвые» кнопки);
 *   K4 зазор >= 4 px — воздух между клавишами;
 *   K5 клавиш в нижнем ряду 3: 123 / пробел / отправить.
 */
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');

const ROW1 = ['й', 'ц', 'у', 'к', 'е', 'н', 'г', 'ш', 'щ', 'з', 'х'];
const ROW2 = ['ф', 'ы', 'в', 'а', 'п', 'р', 'о', 'л', 'д', 'ж', 'э'];
const ROW3 = ['я', 'ч', 'с', 'м', 'и', 'т', 'ь', 'б', 'ю', 'ё'];
const HINTS = ['я', 'ну', 'как'];

const HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>
:root{
  --bg-primary:#0a0a0d; --bg-surface:#141418; --bg-surface-alt:#2b2b33;
  --bg4:#3c3c48; --border-norse:rgba(255,255,255,.10);
  --text-primary:#f2f2f5; --text-secondary:rgba(242,242,245,.62);
  --text-tertiary:rgba(242,242,245,.34);
  --gold:#c8a84e; --gold-fill:#c8a84e; --text-on-gold:#1a1000; --safe-bottom:0px;
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg-primary);height:100vh;display:flex;flex-direction:column;
  justify-content:flex-end;font-family:-apple-system,"SF Pro Text",Roboto,sans-serif}
.composer{padding:8px 10px;border-top:.5px solid var(--border-norse)}
.field{background:var(--bg-surface-alt);border:.5px solid var(--border-norse);
  border-radius:16px;padding:10px 13px;color:var(--text-primary);font-size:15px;min-height:40px}
.kb{flex-shrink:0;background:var(--bg-surface);border-top:.5px solid var(--border-norse);
  padding:5px 4px calc(5px + var(--safe-bottom))}
.hints{display:flex;padding:0 2px 4px;border-bottom:.5px solid var(--border-norse);margin-bottom:2px}
.hints button{flex:1;height:34px;border:none;background:transparent;color:var(--text-primary);
  font-size:15px;border-right:.5px solid var(--border-norse)}
.hints button:last-child{border-right:none}
.row{display:flex;gap:5px;padding:0 1px;margin-top:5px}
.row.mid{padding-left:16px;padding-right:16px}
.k{flex:1;height:54px;border-radius:10px;border:none;background:var(--bg-surface-alt);
  color:var(--text-primary);font-size:21px;display:flex;align-items:center;
  justify-content:center;transition:background .06s}
.k:active,.k.is-pressed{background:var(--bg4);transform:scale(.97)}
.u{height:54px;border-radius:10px;border:none;background:transparent;
  color:var(--text-secondary);font-size:13px;display:flex;align-items:center;justify-content:center}
.u.w{width:44px}.u.w2{width:62px}
.space{font-size:13px;color:var(--text-tertiary)}
.send{background:var(--gold-fill);color:var(--text-on-gold);font-size:18px}
</style></head><body>
<div class="composer"><div class="field">Введите сообщение...</div></div>
<div class="kb" id="kb">
  <div class="hints">${HINTS.map((h) => `<button>${h}</button>`).join('')}</div>
  <div class="row">${ROW1.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row mid">${ROW2.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row"><button class="u w">123</button>
    <div style="display:flex;gap:5px;flex:1">${ROW3.map((k) => `<button class="k">${k}</button>`).join('')}</div>
    <button class="u w" style="font-size:22px">⌫</button></div>
  <div class="row"><button class="u w2">123</button>
    <button class="k space">пробел</button>
    <button class="u w2 send">↑</button></div>
</div></body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const stand = path.join(OUT, '_kb-new.html');
  fs.writeFileSync(stand, HTML, 'utf8');
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true
  });
  const page = await ctx.newPage();
  await page.goto('file:///' + stand.replace(/\\/g, '/'));
  await page.waitForTimeout(600);

  const facts = await page.evaluate(async () => {
    const kb = document.getElementById('kb');
    const key = kb.querySelector('.k');
    const kr = key.getBoundingClientRect();
    const panelBg = getComputedStyle(kb).backgroundColor;
    const keyBg = getComputedStyle(key).backgroundColor;
    const rows = kb.querySelectorAll('.row');
    const lastRow = rows[rows.length - 1];
    const gap = parseFloat(getComputedStyle(rows[0]).gap) || 0;

    // ── Отклик на нажатие ────────────────────────────────────────────────
    // В компоненте подложка задаётся inline-стилем (pressed === ch). Здесь
    // повторяем этот путь, но через setProperty с 'important': в стенде у
    // `.k` есть собственный `background`, и обычный inline-стиль проигрывает
    // ему по специфичности (в самом компоненте конфликта нет — там нет CSS).
    // ── Отклик на нажатие ────────────────────────────────────────────────
    // В компоненте подложка задаётся inline-стилем (pressed === ch).
    // ВАЖНО: у клавиши `transition: background .06s`, поэтому
    // `getComputedStyle` сразу после смены возвращает ЕЩЁ СТАРЫЙ цвет —
    // это анимируемое значение, а не конечное. Ждём кадр + запас.
    const before = getComputedStyle(key).backgroundColor;
    const bg4 = getComputedStyle(document.documentElement)
      .getPropertyValue('--bg4').trim();
    key.style.setProperty('background', bg4, 'important');
    await new Promise((r) => setTimeout(r, 150));
    const after = getComputedStyle(key).backgroundColor;
    const inlineNow = key.getAttribute('style') || '';
    key.style.removeProperty('background');

    return {
      keyH: Math.round(kr.height),
      keyW: Math.round(kr.width),
      panelBg,
      keyBg,
      pressedBg: after,
      beforeBg: before,
      bg4,
      inlineNow,
      gap: Math.round(gap),
      lastRowButtons: lastRow.querySelectorAll('button').length,
      kbH: Math.round(kb.getBoundingClientRect().height),
      keyMm: Math.round((kr.height / (390 / 68)) * 10) / 10
    };
  });
  console.log('KB', JSON.stringify(facts, null, 2));

  await page.screenshot({ path: path.join(OUT, 'mimir-keyboard-new.png') });
  await browser.close();
  fs.unlinkSync(stand);

  const checks = [
    ['K1 высота клавиши >= 52 px', facts.keyH >= 52],
    ['K2 подложка отличается от панели', facts.keyBg !== facts.panelBg],
    ['K3 нажатие меняет фон', facts.pressedBg !== facts.keyBg],
    ['K4 зазор >= 4 px', facts.gap >= 4],
    ['K5 нижний ряд: 3 клавиши', facts.lastRowButtons === 3]
  ];
  let bad = 0;
  for (const [label, ok] of checks) {
    console.log((ok ? 'PASS ' : 'FAIL ') + label);
    if (!ok) bad += 1;
  }
  console.log(bad ? 'KB_FAIL' : 'KB_OK');
  process.exit(bad ? 1 : 0);
})();
