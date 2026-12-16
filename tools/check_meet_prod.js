/**
 * Замеры прода: сетка календаря и модалка встречи.
 *
 * Отличие от версии для клона: на проде поверх страницы может висеть чужая
 * модалка (например «График офиса»), которая перехватывает клики. Поэтому
 * перед замерами чистим оверлеи, а не пытаемся сквозь них кликнуть.
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'reports', 'meet-prod');
const BASE = process.env.PROD_URL || 'https://asgard-crm.ru';
const TOKEN = process.env.PROD_TOKEN || '';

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
        id: 1, login: 'prod-check', name: 'Prod Check', role: 'ADMIN'
      }));
    } catch (_) {}
  }, TOKEN);

  await page.goto(BASE + '/#/calendar', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(6000);

  // Убираем чужие оверлеи, если они есть
  const closed = await page.evaluate(() => {
    let n = 0;
    document.querySelectorAll('.cr-m-overlay, .modalback, .pg-scene').forEach((o) => {
      if (o.offsetParent !== null || o.style.display !== 'none') { o.remove(); n++; }
    });
    document.body.classList.remove('hg-dock-open');
    return n;
  });

  await page.waitForTimeout(600);

  const grid = await page.evaluate(() => {
    const g = document.querySelector('.m3-grid');
    const days = [...document.querySelectorAll('.m3-day')];
    const wd = [...document.querySelectorAll('.m3-cal__wd')];
    const heights = days.map((d) => Math.round(d.getBoundingClientRect().height));
    const uniq = [...new Set(heights)];
    return {
      days: days.length,
      weekdays: wd.length,
      gridCols: g ? getComputedStyle(g).gridTemplateColumns.split(' ').length : 0,
      wdCols: wd.length ? getComputedStyle(document.querySelector('.m3-cal__weekdays')).gridTemplateColumns.split(' ').length : 0,
      uniqueHeights: uniq,
      heightSpread: uniq.length ? Math.max(...uniq) - Math.min(...uniq) : 0,
      alignDelta: Math.abs(
        (days.length ? days[0].getBoundingClientRect().left : 0) -
        (wd.length ? wd[0].getBoundingClientRect().left : 0)
      ),
      eventsShown: document.querySelectorAll('.m3-ev').length,
      createButtons: document.querySelectorAll('[data-create]').length,
      hasUserFilter: !!document.querySelector('[data-filter-user]'),
      userOptions: (() => {
        const s = document.querySelector('[data-filter-user]');
        return s ? s.options.length : 0;
      })()
    };
  });

  await page.screenshot({ path: path.join(OUT, 'prod-calendar.png') });

  // Модалка создания
  const modal = await page.evaluate(() => {
    const btn = document.querySelector('[data-create]');
    if (btn) btn.click();
    return true;
  });
  await page.waitForTimeout(2500);

  const modalFacts = await page.evaluate(() => {
    const m = document.querySelector('.m3-modal');
    if (!m) return { open: false };
    const body = m.querySelector('.cr-m__body');
    const pickerEl = m.querySelector('.cr-emp-picker');
    return {
      open: true,
      picker: !!pickerEl,
      pickerEmployees: pickerEl ? pickerEl.getAttribute('data-count') : null,
      nativeSelect: m.querySelectorAll('select[multiple]').length,
      bodyScrolls: body ? getComputedStyle(body).overflowY : null,
      svgOversized: [...m.querySelectorAll('svg')].filter((s) => s.getBoundingClientRect().width > 60).length
    };
  });

  await page.screenshot({ path: path.join(OUT, 'prod-modal.png') });

  await browser.close();

  console.log(JSON.stringify({ out: OUT, closedOverlays: closed, grid, modalFacts, errors: errors.slice(0, 5) }, null, 2));

  const fails = [];
  if (grid.weekdays !== 7) fails.push('шапка: ' + grid.weekdays + ' дней');
  if (grid.gridCols !== 7) fails.push('сетка: ' + grid.gridCols + ' колонок');
  if (grid.wdCols !== 7) fails.push('шапка: ' + grid.wdCols + ' колонок');
  if (grid.alignDelta > 2) fails.push('шапка не выровнена: Δ=' + grid.alignDelta);
  if (grid.heightSpread > 2) fails.push('высота ячеек разная: ' + grid.heightSpread);
  if (grid.createButtons > 1) fails.push('кнопок создания: ' + grid.createButtons);
  if (!grid.hasUserFilter) fails.push('нет фильтра по сотруднику');
  if (!modalFacts.open) fails.push('модалка не открылась');
  if (modalFacts.open) {
    if (!modalFacts.picker) fails.push('нет CREmployeePicker');
    if (modalFacts.nativeSelect) fails.push('нативный многовыбор остался');
    if (modalFacts.svgOversized) fails.push('SVG больше 60px: ' + modalFacts.svgOversized);
  }

  if (fails.length) {
    console.error('\nFAIL:\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
  console.log('\nOK: прод — сетка ровная, шапка выровнена, модалка с пикером');
})();
