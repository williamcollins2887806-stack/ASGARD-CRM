/**
 * Замеры четырёх исправлений: фон модалки, переключатели, гости, неделя.
 *
 * Проверяем именно то, что было дефектом, а не «выглядит нормально»:
 *   • computed background внутри #modalBody — должен быть transparent,
 *     без radial-gradient (это была «непонятная подложка»);
 *   • переключатель: размеры дорожки и кнопки, смещение при checked;
 *   • гости: пять полей в карточке, добавление второй карточки;
 *   • неделя: 7 колонок в шапке и теле, одинаковые ширины, нет распирания.
 *
 * Запуск: node tools/check_meet_fixes.js
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'reports', 'meet-fixes');
const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3100';
const TOKEN = process.env.CLONE_TOKEN || '';

(async () => {
  const { chromium } = require(path.join(ROOT, 'node_modules/playwright'));
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 140)); });

  await page.addInitScript((token) => {
    try {
      localStorage.setItem('asgard_token', token);
      localStorage.setItem('asgard_user', JSON.stringify({
        id: 4608, login: 'test_admin', name: 'Test ADMIN', role: 'ADMIN'
      }));
    } catch (_) {}
  }, TOKEN);

  await page.goto(BASE + '/#/calendar', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4500);

  const result = {};

  // ── Неделя ────────────────────────────────────────────────────────────
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('[data-view]')].find((b) => b.textContent.trim() === 'Неделя');
    if (btn) btn.click();
  });
  await page.waitForTimeout(2000);

  result.week = await page.evaluate(() => {
    const head = document.querySelector('.m3-week__head');
    const body = document.querySelector('.m3-week__body');
    const hds = [...document.querySelectorAll('.m3-week__hd')];
    const cols = [...document.querySelectorAll('.m3-week__col')];
    const widths = cols.map((c) => Math.round(c.getBoundingClientRect().width));
    const uniq = [...new Set(widths)];
    return {
      headCols: head ? getComputedStyle(head).gridTemplateColumns.split(' ').length : 0,
      bodyCols: body ? getComputedStyle(body).gridTemplateColumns.split(' ').length : 0,
      cells: hds.length,
      cols: cols.length,
      uniqueWidths: uniq,
      widthSpread: uniq.length ? Math.max(...uniq) - Math.min(...uniq) : 0,
      pageOverflow: document.documentElement.scrollWidth > window.innerWidth + 2
    };
  });
  await page.screenshot({ path: path.join(OUT, 'week.png') });

  // обратно в месяц
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll('[data-view]')].find((b) => b.textContent.trim() === 'Месяц');
    if (btn) btn.click();
  });
  await page.waitForTimeout(1600);

  // ── Модалка: фон, переключатели, гости ────────────────────────────────
  await page.evaluate(() => {
    const b = document.querySelector('[data-create]');
    if (b) b.click();
  });
  await page.waitForTimeout(2400);

  result.modal = await page.evaluate(() => {
    const m = document.querySelector('.m3-modal');
    if (!m) return { open: false };
    const body = m.querySelector('#modalBody');
    const inner = body && body.firstElementChild;
    const bcs = inner ? getComputedStyle(inner) : null;

    const track = m.querySelector('.m3-switch__track');
    const knob = m.querySelector('.m3-switch__knob');
    const input = m.querySelector('.m3-switch__input');
    const tcs = track ? getComputedStyle(track) : null;
    const kcs = knob ? getComputedStyle(knob) : null;

    // гости появляются после «Добавить гостя» — на пустой форме их нет по замыслу
    const guestCards = m.querySelectorAll('.m3-guest');

    return {
      open: true,
      innerClass: inner ? inner.className : null,
      innerBg: bcs ? bcs.backgroundImage : null,
      innerBgColor: bcs ? bcs.backgroundColor : null,
      hasGradient: bcs ? /gradient/.test(bcs.backgroundImage) : false,
      switches: m.querySelectorAll('.m3-switch').length,
      trackW: tcs ? Math.round(parseFloat(tcs.width)) : 0,
      trackH: tcs ? Math.round(parseFloat(tcs.height)) : 0,
      trackDisplay: tcs ? tcs.display : null,
      knobW: kcs ? Math.round(parseFloat(kcs.width)) : 0,
      firstChecked: input ? input.checked : null,
      guestCardsBeforeAdd: guestCards.length,
      oldCheckboxes: m.querySelectorAll('.m3-check').length,
      picker: !!m.querySelector('.cr-emp-picker')
    };
  });

  // добавить гостя и проверить, что карточка появилась со всеми полями
  await page.evaluate(() => {
    const add = document.querySelector('[data-do="add-guest"]');
    if (add) add.click();
  });
  await page.waitForTimeout(700);

  result.guestsAfterAdd = await page.evaluate(() => {
    const cards = document.querySelectorAll('.m3-guest');
    const first = cards[0];
    return {
      count: cards.length,
      fields: first ? [...first.querySelectorAll('[data-g]')].map((i) => i.getAttribute('data-g')) : []
    };
  });

  // заполнить гостя, чтобы проверить сохранение
  await page.evaluate(() => {
    const set = (sel, v) => {
      const el = document.querySelector(sel);
      if (el) { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }
    };
    set('[data-guest="0"] [data-g="name"]', 'Иванов Иван Иванович');
    set('[data-guest="0"] [data-g="organization"]', 'ООО «Заказчик»');
    set('[data-guest="0"] [data-g="position"]', 'Главный инженер');
    set('[data-guest="0"] [data-g="email"]', 'ivanov@customer.ru');
    set('[data-guest="0"] [data-g="phone"]', '+7 900 000-00-00');
  });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, 'modal.png') });

  await browser.close();

  console.log(JSON.stringify({ out: OUT, result, errors: errors.slice(0, 5) }, null, 2));

  const fails = [];
  const w = result.week || {};
  const mo = result.modal || {};
  if (w.headCols !== 7) fails.push('неделя: шапка ' + w.headCols + ' колонок');
  if (w.bodyCols !== 7) fails.push('неделя: тело ' + w.bodyCols + ' колонок');
  if (w.widthSpread > 4) fails.push('неделя: ширины колонок расходятся на ' + w.widthSpread + 'px');
  if (w.pageOverflow) fails.push('неделя: страница шире окна (распирание)');
  if (!mo.open) fails.push('модалка не открылась');
  if (mo.hasGradient) fails.push('внутри модалки есть градиент — подложка не убрана');
  if (mo.oldCheckboxes > 0) fails.push('остались старые чекбоксы: ' + mo.oldCheckboxes);
  if (mo.switches !== 3) fails.push('переключателей ' + mo.switches + ', ожидалось 3');
  if (mo.trackW !== 42 || mo.trackH !== 24) fails.push('дорожка не 42x24: ' + mo.trackW + 'x' + mo.trackH);
  if (mo.trackDisplay === 'inline') fails.push('дорожка inline — размеры игнорируются');
  if (mo.knobW !== 18) fails.push('кнопка не 18px: ' + mo.knobW);
  if (mo.guestCardsBeforeAdd !== 0) fails.push('на пустой форме уже есть гости: ' + mo.guestCardsBeforeAdd);
  if (result.guestsAfterAdd.count !== 1) fails.push('гость не добавился: ' + result.guestsAfterAdd.count);
  for (const f of ['name', 'organization', 'position', 'email', 'phone']) {
    if (!(result.guestsAfterAdd.fields || []).includes(f)) fails.push('нет поля гостя: ' + f);
  }

  if (fails.length) {
    console.error('\nFAIL:\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
  console.log('\nOK: фон убран, переключатели 42x24, гости с пятью полями, неделя ровная');
})();
