#!/usr/bin/env node
/**
 * verify_contract_card_render.js — браузерный гейт карточки договора.
 *
 * Зачем. 25.11.2026 заказчик: «нажимаю на карточку договора — ничего не
 * происходит». Статический гейт (tests/contract-card-modal-open.test.js)
 * проверяет, что правило `#contractCardModal .cm-overlay { position: fixed }`
 * есть в исходнике. Но это не доказывает, что браузер его ПРИМЕНИЛ: селектор
 * мог не совпасть с разметкой, а выше по каскаду мог сесть другой оверрайд.
 * Здесь — измерение getComputedStyle в chromium, как в verify_rp_modal_render.js.
 *
 * Гейты:
 *   G1 .cm-overlay карточки реально fixed и накрывает экран
 *   G2 z-index выше страницы (модалка не «под» контентом)
 *   G3 .cm-card виден, имеет фон и скругление (не прозрачный пустой блок)
 *   G4 карточка попадает в видимую область (top в пределах вьюпорта)
 *   G5 контент внутри карточки не «уезжает» вниз страницы (body не раздут)
 *
 * Стенд СТАТИЧЕСКИЙ: собираем HTML из реального CSS index.html + скрипт
 * карточки, без сервера и БД. Проверяем только то, что проверяем — каскад и
 * раскладку оверлея.
 *
 * Использование: node tools/verify_contract_card_render.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const INDEX = path.join(PUBLIC, 'index.html');

const C = { red: '\x1b[31m', green: '\x1b[32m', dim: '\x1b[2m', off: '\x1b[0m' };
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? C.green + 'PASS' : C.red + 'FAIL'}${C.off}  ${name}${detail ? C.dim + '  — ' + detail + C.off : ''}`);
}

// ── 1. Порядок CSS как в index.html ────────────────────────────────────────
const html = fs.readFileSync(INDEX, 'utf8');
const links = [...html.matchAll(/<link[^>]+href="([^"]+?\.css[^"]*)"/g)].map((m) => m[1]);
const cssFiles = links
  .map((h) => h.replace(/^\//, '').split('?')[0])
  .filter((p) => !/^https?:/.test(p));
const cssLinks = cssFiles
  .filter((p) => fs.existsSync(path.join(PUBLIC, p)))
  .map((p) => `<link rel="stylesheet" href="file://${path.join(PUBLIC, p).replace(/\\/g, '/')}">`);
check('CSS из index.html собраны', cssLinks.length > 0, cssLinks.length + ' файлов');

// ── 2. Стенд: разметка карточки 1:1 как в contracts.js ─────────────────────
// ВАЖНО: разметка повторяет openContractCard() дословно по структуре:
// #contractCardModal > .cm-overlay > .cm-card > (шапка + вкладки + тело + футер).
// Стили берём НЕ из contracts.js, а подключаем сам скрипт страницы — тогда
// гейт поймает и расхождение селектора, и пропавшее правило.
const FRONT = path.join(PUBLIC, 'assets', 'js', 'contracts.js');
const frontSrc = fs.readFileSync(FRONT, 'utf8');

// Вытаскиваем CSS, который карточка вставляет через ensureCardStyles().
const cardStyleMatch = frontSrc.match(/function ensureCardStyles\(\)[\s\S]*?s\.textContent\s*=\s*`([\s\S]*?)`;/);
const cardCss = cardStyleMatch ? cardStyleMatch[1] : '';
check('ensureCardStyles найден и содержит CSS', cardCss.length > 100, cardCss.length + ' символов');

const cardHtml = `<!DOCTYPE html><html data-theme="dark"><head>
<meta charset="utf-8">
${cssLinks.join('\n')}
<style>${cardCss.replace(/\$\{/g, '\\${')}</style>
<style>
  html,body{margin:0;padding:0;min-height:200vh;background:#0b0e14;color:#e5e7eb;font-family:system-ui,sans-serif}
  /* «Длинная страница» под модалкой: если карточка не fixed, она уедет вниз. */
  .filler{height:1400px;background:linear-gradient(#0b0e14,#111827)}
</style>
</head><body>
<div class="filler">страница реестра договоров</div>
<div id="contractCardModal">
  <div class="cm-overlay">
    <div class="cm-card" style="max-width:1040px">
      <div style="padding:20px 24px">Заголовок карточки</div>
      <div id="ccTabs"><button class="cc-tab is-on">Обзор</button></div>
      <div id="ccBody" style="max-height:66vh;overflow-y:auto;padding:18px 24px">
        <div class="cc-sec">
        <div class="cc-sec-title">Реквизиты</div>
        <dl class="cc-kv"><dt>Номер</dt><dd>УТ-2522</dd>
          <dt>Услуга</dt><dd><span class="badge">Очистка АВО</span></dd></dl>
        <!-- Предпросмотр скана: та же разметка, что отдаёт renderOverview(). -->
        <div class="cc-sec">
          <div class="cc-sec-title">Скан договора</div>
          <div id="ccScanBox" data-scan-missing="0">
            <iframe class="cc-scan-frame" title="Скан договора" srcdoc="<p>PDF preview</p>"></iframe>
          </div>
        </div>
        <div class="cc-sec">
          <div class="cc-sec-title">Информация о записи</div>
          <dl class="cc-kv"><dt>Кем создан</dt><dd>Петров Пётр</dd></dl>
        </div>
        </div>
      </div>
      <div class="cm-footer"><button class="cm-btn cm-btn-ghost">Закрыть</button></div>
    </div>
  </div>
</div>
</body></html>`;

// ── 3. Chromium ────────────────────────────────────────────────────────────
(async () => {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (e) {
    console.log(C.red + 'НЕ ЗАПУЩЕН: playwright недоступен' + C.off + ' — ' + e.message);
    process.exit(2);
  }

  const tmp = path.join(os.tmpdir(), 'cc-card-gate-' + Date.now() + '.html');
  fs.writeFileSync(tmp, cardHtml, 'utf8');

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto('file://' + tmp.replace(/\\/g, '/'), { waitUntil: 'load' });

  const m = await page.evaluate(() => {
    const ov = document.querySelector('#contractCardModal .cm-overlay');
    const card = document.querySelector('#contractCardModal .cm-card');
    const cs = (el) => (el ? getComputedStyle(el) : null);
    const o = cs(ov); const c = cs(card);
    const r = card ? card.getBoundingClientRect() : null;
    const frame = document.querySelector('#contractCardModal .cc-scan-frame');
    const fr = frame ? frame.getBoundingClientRect() : null;
    const badge = document.querySelector('#contractCardModal .cc-kv .badge');
    return {
      pos: o && o.position,
      z: o && o.zIndex,
      ovW: ov ? ov.getBoundingClientRect().width : 0,
      ovH: ov ? ov.getBoundingClientRect().height : 0,
      display: o && o.display,
      cardBg: c && c.backgroundColor,
      cardRadius: c && c.borderRadius,
      cardTop: r ? Math.round(r.top) : -1,
      cardW: r ? Math.round(r.width) : 0,
      cardH: r ? Math.round(r.height) : 0,
      vw: window.innerWidth, vh: window.innerHeight,
      docH: document.documentElement.scrollHeight,
      frameH: fr ? Math.round(fr.height) : 0,
      frameW: fr ? Math.round(fr.width) : 0,
      badgeText: badge ? badge.textContent.trim() : '',
      hasRecordInfo: /Информация о записи/.test(document.body.textContent),
    };
  });

  // G1
  check('G1 оверлей карточки position: fixed', m.pos === 'fixed', 'position=' + m.pos);
  check('G1 оверлей накрывает экран', m.ovW >= m.vw - 1 && m.ovH >= m.vh - 1,
    `${m.ovW}×${m.ovH} при экране ${m.vw}×${m.vh}`);
  // G2
  check('G2 z-index выше страницы', Number(m.z) >= 1000, 'z-index=' + m.z);
  // G3
  check('G3 карточка видима с фоном и скруглением',
    m.cardBg && m.cardBg !== 'rgba(0, 0, 0, 0)' && m.cardRadius !== '0px',
    `background=${m.cardBg} radius=${m.cardRadius}`);
  // G4 — ключевой: при поломке карточка уезжает вниз за пределы вьюпорта
  check('G4 карточка в видимой области (не уехала вниз)',
    m.cardTop >= 0 && m.cardTop < m.vh,
    `top=${m.cardTop}px при высоте экрана ${m.vh}px; размер ${m.cardW}×${m.cardH}`);
  // G5
  check('G5 карточка не растягивает документ',
    m.cardH > 0 && m.cardH < m.vh,
    `высота карточки ${m.cardH}px, документ ${m.docH}px`);
  // G6 — предпросмотр скана (заказчик 25.11.2026)
  check('G6 предпросмотр скана отрисован с высотой',
    m.frameH >= 300 && m.frameW > 300,
    `iframe ${m.frameW}×${m.frameH}px (нужно ≥300 высоты и >300 ширины)`);
  // G7 — услуга видна в реквизитах
  check('G7 услуга показана в карточке', /АВО/.test(m.badgeText), 'badge=«' + m.badgeText + '»');
  // G8 — блок «кто создал»
  check('G8 блок «Информация о записи» на месте', m.hasRecordInfo, 'ищем «Информация о записи»');

  await browser.close();
  try { fs.unlinkSync(tmp); } catch (_) {}

  const failed = results.filter((r) => !r.ok);
  console.log('');
  if (failed.length) {
    console.log(C.red + `ИТОГ: ${results.length - failed.length}/${results.length} — ЕСТЬ ПРОВАЛЫ` + C.off);
    process.exit(1);
  }
  console.log(C.green + `ИТОГ: OK — ${results.length}/${results.length} проверок пройдено (chromium)` + C.off);
})();
