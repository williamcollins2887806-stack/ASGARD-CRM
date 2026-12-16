'use strict';
/**
 * Стенд клавиатуры Мимира: те же токены темы и та же геометрия, что в
 * MimirKeyboard.jsx (44 px клавиша, 6 px зазор, 8 px радиус). Нужен для
 * визуальной приёмки раскладки без логина на телефоне.
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const OUT = path.join(__dirname, '..', 'tests', 'reports', 'shots');

const ROW1 = ['й', 'ц', 'у', 'к', 'е', 'н', 'г', 'ш', 'щ', 'з', 'х'];
const ROW2 = ['ф', 'ы', 'в', 'а', 'п', 'р', 'о', 'л', 'д', 'ж', 'э'];
const ROW3 = ['я', 'ч', 'с', 'м', 'и', 'т', 'ь', 'б', 'ю', 'ё'];
const QUICK = ['тендер', 'просчёт', 'смета', 'МТР', 'срок'];

const HTML = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<style>
:root{
  --bg-primary:#0b0b0f; --bg-surface:#141418; --bg-surface-alt:#1e1e25;
  --border-norse:rgba(200,168,78,.16); --text-primary:#F5F5F7;
  --text-secondary:rgba(245,245,247,.60); --text-tertiary:rgba(245,245,247,.34);
  --gold:#c8a84e; --gold-fill:#c8a84e; --text-on-gold:#1a1000; --safe-bottom:0px;
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg-primary);height:100vh;display:flex;flex-direction:column;
  justify-content:flex-end;font-family:-apple-system,"SF Pro Text","Segoe UI",Roboto,sans-serif}
.chat{padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.bub{max-width:78%;padding:9px 13px;border-radius:17px;font-size:15px;line-height:1.35}
.me{align-self:flex-end;background:#1b4a8a;color:#fff;border-bottom-right-radius:5px}
.ai{align-self:flex-start;background:var(--bg-surface);color:var(--text-primary);border-bottom-left-radius:5px}
.composer{display:flex;align-items:flex-end;gap:8px;padding:8px 10px;
  background:var(--bg-primary);border-top:.5px solid var(--border-norse)}
.attach{width:34px;height:34px;border-radius:17px;border:none;background:var(--bg-surface-alt);
  color:var(--text-secondary);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.field{flex:1;display:flex;align-items:flex-end;background:var(--bg-surface-alt);
  border:.5px solid var(--border-norse);border-radius:17px;padding:7px 6px 7px 13px;min-height:36px}
.field span{flex:1;font-size:15px;color:var(--text-primary);padding-right:8px}
.send{width:32px;height:32px;border-radius:16px;border:none;background:var(--gold-fill);
  color:var(--text-on-gold);display:flex;align-items:center;justify-content:center;flex-shrink:0}
.kb{flex-shrink:0;background:var(--bg-surface);border-top:.5px solid var(--border-norse);
  padding:6px 3px calc(6px + var(--safe-bottom))}
.quick{display:flex;gap:6px;padding:0 3px 2px;overflow-x:auto}
.quick b{flex-shrink:0;height:26px;padding:0 11px;border-radius:13px;background:var(--bg-surface-alt);
  color:var(--text-tertiary);font-size:12px;font-weight:500;display:flex;align-items:center}
.row{display:flex;gap:6px;padding:0 3px;margin-top:6px}
.row.mid{padding-left:28px;padding-right:28px}
.row .k{flex:1;height:44px;border-radius:8px;border:none;background:var(--bg-surface-alt);
  color:var(--text-primary);font-size:19px;display:flex;align-items:center;justify-content:center}
.row .u{height:44px;border-radius:8px;border:none;background:transparent;
  color:var(--text-secondary);font-size:13px;display:flex;align-items:center;justify-content:center}
.row .u.wide{width:50px}
.row .u.narrow{width:58px;font-size:11px}
.row .k.space{font-size:14px;color:var(--text-tertiary)}
</style></head><body>
<div class="chat">
  <div class="bub ai">Готово — викинг в кольчуге, со щитом и топором на фоне северных скал.</div>
  <div class="bub me">А в чате можешь схемой викинга нарисовать</div>
  <div class="bub ai">Вот схема — фронтальный контурный чертёж с выносками по экипировке.</div>
</div>
<div class="composer">
  <button class="attach" aria-label="Прикрепить">📎</button>
  <div class="field"><span>Разбери тендер 2218 и скажи, что не сходится</span>
    <button class="send" aria-label="Отправить">➤</button>
  </div>
</div>
<div class="kb" id="kb" role="group" aria-label="Клавиатура Мимира">
  <div class="quick">${QUICK.map((w) => `<b>${w}</b>`).join('')}<b style="margin-left:auto;width:34px">⌃</b></div>
  <div class="row">${ROW1.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row mid">${ROW2.map((k) => `<button class="k">${k}</button>`).join('')}</div>
  <div class="row">
    <button class="u wide">123</button>
    <div style="display:flex;gap:6px;flex:1">${ROW3.map((k) => `<button class="k">${k}</button>`).join('')}</div>
    <button class="u wide">⌫</button>
  </div>
  <div class="row">
    <button class="u narrow">ввод</button>
    <button class="k space">пробел</button>
    <button class="u narrow">.</button>
  </div>
</div>
</body></html>`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const stand = path.join(OUT, '_kb.html');
  fs.writeFileSync(stand, HTML, 'utf8');
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true
  });
  const page = await ctx.newPage();
  await page.goto('file:///' + stand.replace(/\\/g, '/'));
  await page.waitForTimeout(700);

  const facts = await page.evaluate(() => {
    const kb = document.getElementById('kb');
    const r = kb.getBoundingClientRect();
    const keys = kb.querySelectorAll('button').length;
    const send = document.querySelector('[aria-label="Отправить"]');
    const sr = send.getBoundingClientRect();
    const fr = document.querySelector('.field').getBoundingClientRect();
    return {
      keys,
      kbTop: Math.round(r.top),
      kbHeight: Math.round(r.height),
      viewportH: window.innerHeight,
      sendInsideField: sr.right <= fr.right + 1 && sr.bottom <= fr.bottom + 1,
      sendSize: Math.round(sr.width),
      rows: kb.querySelectorAll('.row').length
    };
  });
  console.log('KB', JSON.stringify(facts));
  await page.screenshot({ path: path.join(OUT, 'mimir-mobile-keyboard.png') });
  console.log('SHOT ok');
  await browser.close();
  fs.unlinkSync(stand);

  const ok = facts.keys >= 30 && facts.rows === 4 && facts.sendInsideField
    && facts.sendSize >= 30 && facts.sendSize <= 34 && facts.kbHeight < 260;
  console.log(ok ? 'KB_OK' : 'KB_FAIL');
  process.exit(ok ? 0 : 1);
})();
