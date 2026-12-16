/**
 * Проверка кликов в календаре: событие открывает карточку, день — форму.
 *
 * Отдельный скрипт, потому что именно это ломалось на проде: repaint()
 * перезаписывал DOM, и обработчики исчезали. Теперь делегирование — проверяем
 * поведением, а не чтением кода.
 *
 * Запуск: node tools/click_meet_clone.js
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3100';
const TOKEN = process.env.CLONE_TOKEN || '';

(async () => {
  const { chromium } = require(path.join(ROOT, 'node_modules/playwright'));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  await page.addInitScript((token) => {
    try {
      localStorage.setItem('asgard_token', token);
      localStorage.setItem('asgard_user', JSON.stringify({
        id: 4608, login: 'test_admin', name: 'Test ADMIN', role: 'ADMIN'
      }));
    } catch (_) {}
  }, TOKEN);

  await page.goto(BASE + '/#/calendar', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);

  const result = {};

  // 1. Клик по событию открывает карточку
  const evCount = await page.locator('.m3-ev[data-id]').count();
  result.eventsInGrid = evCount;

  if (evCount > 0) {
    await page.locator('.m3-ev[data-id^="m-"]').first().click();
    await page.waitForTimeout(2000);
    result.eventClick = await page.evaluate(() => {
      const m = document.querySelector('.m3-modal');
      return m ? {
        opened: true,
        title: (m.querySelector('#modalTitle') || {}).textContent || null,
        hasHero: !!m.querySelector('.m3mtg__top'),
        tabs: m.querySelectorAll('[data-tab]').length
      } : { opened: false };
    });
    // закрыть
    await page.keyboard.press('Escape');
    await page.waitForTimeout(800);
  }

  // 2. После переключения месяца клик по событию тоже работает (регресс repaint)
  await page.evaluate(() => {
    const next = document.querySelector('[data-nav="next"]');
    if (next) next.click();
  });
  await page.waitForTimeout(1800);
  await page.evaluate(() => {
    const prev = document.querySelector('[data-nav="prev"]');
    if (prev) prev.click();
  });
  await page.waitForTimeout(2200);

  const evAfter = await page.locator('.m3-ev[data-id]').count();
  result.eventsAfterNav = evAfter;
  if (evAfter > 0) {
    await page.locator('.m3-ev[data-id^="m-"]').first().click();
    await page.waitForTimeout(1800);
    result.eventClickAfterRepaint = await page.evaluate(() =>
      !!(document.querySelector('.m3-modal') && document.querySelector('.m3mtg__top')));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(600);
  }

  // 3. Клик по пустому дню открывает форму создания
  await page.evaluate(() => {
    const days = [...document.querySelectorAll('.m3-day[data-date]')];
    const empty = days.find((d) => !d.querySelector('[data-id]'));
    if (empty) empty.click();
  });
  await page.waitForTimeout(1800);
  result.dayClick = await page.evaluate(() => {
    const m = document.querySelector('.m3-modal');
    return m ? {
      opened: true,
      title: (m.querySelector('#modalTitle') || {}).textContent || null,
      hasPicker: !!m.querySelector('.cr-emp-picker')
    } : { opened: false };
  });

  await browser.close();
  console.log(JSON.stringify(result, null, 2));

  const fails = [];
  if (!result.eventClick || !result.eventClick.opened) fails.push('клик по событию не открыл карточку');
  if (result.eventClick && result.eventClick.opened && !result.eventClick.hasHero) fails.push('открылась не карточка встречи');
  if (!result.eventClickAfterRepaint) fails.push('после перерисовки клик перестал работать');
  if (!result.dayClick || !result.dayClick.opened) fails.push('клик по дню не открыл форму');
  if (result.dayClick && result.dayClick.opened && !result.dayClick.hasPicker) fails.push('в форме нет выбора сотрудников');

  if (fails.length) {
    console.error('\nFAIL:\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
  console.log('\nOK: клики работают до и после перерисовки, форма создания открывается');
})();
