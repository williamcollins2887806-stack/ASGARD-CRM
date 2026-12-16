/**
 * Снимки Meet 3.0 на клоне: календарь, модалка встречи, модалка протокола.
 *
 * Зачем Playwright, а не скриншот IDE-браузера: тот отдавал закешированный
 * кадр, и проверить тему/раскладку было нельзя.
 *
 * Запуск: node tools/shot_meet_clone.js
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'reports', 'meet-clone');
const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3100';
const TOKEN = process.env.CLONE_TOKEN || '';

(async () => {
  const { chromium } = require(path.join(ROOT, 'node_modules/playwright'));
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text().slice(0, 160)); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message.slice(0, 160)));

  // Авторизация через localStorage до загрузки SPA
  await page.addInitScript((token) => {
    try {
      localStorage.setItem('asgard_token', token);
      localStorage.setItem('asgard_user', JSON.stringify({
        id: 4608, login: 'test_admin', name: 'Test ADMIN', role: 'ADMIN'
      }));
    } catch (_) {}
  }, TOKEN);

  const facts = {};

  // ── Календарь ─────────────────────────────────────────────────────────
  await page.goto(BASE + '/#/calendar', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);

  facts.calendar = await page.evaluate(() => {
    const grid = document.querySelector('.m3-grid');
    const days = [...document.querySelectorAll('.m3-day')];
    const wd = [...document.querySelectorAll('.m3-cal__wd')];
    const gridCols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0;
    const wdCols = wd.length ? getComputedStyle(document.querySelector('.m3-cal__weekdays')).gridTemplateColumns.split(' ').length : 0;
    const heights = days.map((d) => Math.round(d.getBoundingClientRect().height));
    const uniq = [...new Set(heights)];
    const firstDayLeft = days.length ? Math.round(days[0].getBoundingClientRect().left) : 0;
    const firstWdLeft = wd.length ? Math.round(wd[0].getBoundingClientRect().left) : 0;
    return {
      days: days.length,
      weekdays: wd.length,
      gridCols,
      wdCols,
      uniqueHeights: uniq,
      heightSpread: uniq.length ? Math.max(...uniq) - Math.min(...uniq) : 0,
      firstDayLeft,
      firstWdLeft,
      alignDelta: Math.abs(firstDayLeft - firstWdLeft),
      eventsShown: document.querySelectorAll('.m3-ev').length,
      createButtons: document.querySelectorAll('[data-create]').length
    };
  });
  await page.screenshot({ path: path.join(OUT, 'calendar-light.png') });

  // Тёмная тема
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(OUT, 'calendar-dark.png') });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));

  // ── Модалка создания встречи ──────────────────────────────────────────
  const createBtn = await page.$('[data-create]');
  if (createBtn) {
    await createBtn.click();
    await page.waitForTimeout(1800);
    facts.modal = await page.evaluate(() => {
      const m = document.querySelector('.m3-modal');
      if (!m) return { open: false };
      const body = m.querySelector('.cr-m__body');
      const cs = body ? getComputedStyle(body) : null;
      return {
        open: true,
        picker: !!m.querySelector('.cr-emp-picker'),
        pickerTrigger: !!m.querySelector('.cr-emp-picker__trigger'),
        nativeSelect: m.querySelectorAll('select[multiple]').length,
        bodyScrolls: cs ? cs.overflowY : null,
        bodyHeight: body ? Math.round(body.getBoundingClientRect().height) : 0,
        modalHeight: Math.round(m.querySelector('.cr-m').getBoundingClientRect().height),
        viewportH: window.innerHeight,
        svgOversized: [...m.querySelectorAll('svg')]
          .filter((s) => s.getBoundingClientRect().width > 60).length
      };
    });
    await page.screenshot({ path: path.join(OUT, 'modal-meeting.png') });
  }

  // ── Протоколы ─────────────────────────────────────────────────────────
  await page.goto(BASE + '/#/protocols', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  facts.protocols = await page.evaluate(() => ({
    createButtons: document.querySelectorAll('[data-new]').length,
    rows: document.querySelectorAll('.m3-proto-row').length
  }));
  await page.screenshot({ path: path.join(OUT, 'protocols.png') });

  await browser.close();

  console.log(JSON.stringify({ out: OUT, facts, errors: errors.slice(0, 6) }, null, 2));

  const fails = [];
  const c = facts.calendar || {};
  if (c.weekdays !== 7) fails.push('шапка: ' + c.weekdays + ' дней вместо 7');
  if (c.gridCols !== 7) fails.push('сетка: ' + c.gridCols + ' колонок вместо 7');
  if (c.wdCols !== 7) fails.push('шапка: ' + c.wdCols + ' колонок вместо 7');
  if (c.alignDelta > 2) fails.push('шапка не выровнена с сеткой: Δ=' + c.alignDelta + 'px');
  if (c.heightSpread > 2) fails.push('высота ячеек разная: разброс ' + c.heightSpread + 'px');
  if (c.createButtons > 1) fails.push('кнопок создания в календаре: ' + c.createButtons);
  if (facts.modal && facts.modal.open) {
    if (!facts.modal.picker) fails.push('в модалке нет CREmployeePicker');
    if (facts.modal.nativeSelect) fails.push('остался нативный многовыбор');
    if (facts.modal.svgOversized) fails.push('в модалке SVG больше 60px: ' + facts.modal.svgOversized);
  }
  if (facts.protocols && facts.protocols.createButtons > 1) {
    fails.push('кнопок создания протокола: ' + facts.protocols.createButtons);
  }

  if (fails.length) {
    console.error('\nFAIL:\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
  console.log('\nOK: сетка, шапка, модалка и протоколы соответствуют ожиданиям');
})();
