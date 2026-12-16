/**
 * Презентабельность блока документов на проде (структурно, без глаз):
 * у каждой строки — иконка вида, название, бейдж вида, размер файла, дата,
 * две кнопки; чипы-фильтры со счётчиками; сортировка паспорт → сертификат → прочее.
 */
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const BASE = process.env.PROD_BASE || 'https://asgard-crm.ru';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .split(/\r?\n/).find((l) => l.startsWith('JWT_SECRET=')) || '').slice('JWT_SECRET='.length).trim();

let pass = 0; let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const token = jwt.sign({ id: 1, role: 'ADMIN', login: 'verify_bot', pinVerified: true }, SECRET, { expiresIn: '2h' });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 980 } });
  await page.addInitScript((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 1, name: 'Проверка', role: 'ADMIN' }));
    localStorage.setItem('asgard_permissions', '{}');
  }, token);

  await page.goto(BASE + '/#/warehouse-v2', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500);
  for (let i = 0; i < 5; i += 1) {
    if (!(await page.locator('.cr-m-overlay--visible').count())) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const b = page.locator('.cr-m-overlay--visible .cr-m__close').first();
    if (await b.count()) await b.click({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
  }
  await page.waitForSelector('#wh2-m-grid .wh2-m-card', { timeout: 30000 });
  await page.waitForTimeout(1200);
  // Служебные модалки («вы отстаёте») перекрывают клики — гасим их до работы.
  await page.evaluate(() => {
    document.querySelectorAll('.cr-m-overlay--visible, .cr-m-overlay.modalback').forEach((el) => {
      el.classList.remove('cr-m-overlay--visible');
      el.style.display = 'none';
      el.remove();
    });
  });
  await page.waitForTimeout(500);
  await page.locator('#wh2-m-grid .wh2-m-card').first().click();
  await page.waitForTimeout(2000);
  await page.locator('#wh2p-tabs [data-pt="docs"]').first().click();
  await page.waitForTimeout(2800);

  const info = await page.evaluate(() => {
    const box = document.querySelector('#wh2-prod-docs');
    if (!box) return null;
    const rows = [...box.querySelectorAll('.wh2-doc')];
    return {
      total: rows.length,
      withIcon: rows.filter((r) => r.querySelector('.wh2-doc__ico')).length,
      withTitle: rows.filter((r) => (r.querySelector('.wh2-doc__name') || {}).textContent?.trim()).length,
      withKind: rows.filter((r) => r.querySelector('.wh2-doc__kind')).length,
      withMeta: rows.filter((r) => (r.querySelector('.wh2-doc__meta') || {}).textContent?.trim().length > 3).length,
      withSize: rows.filter((r) => /(КБ|МБ|Б)/.test((r.querySelector('.wh2-doc__meta') || {}).textContent || '')).length,
      withDate: rows.filter((r) => /\d{2}\.\d{2}\.\d{4}/.test((r.querySelector('.wh2-doc__meta') || {}).textContent || '')).length,
      withTwoButtons: rows.filter((r) => r.querySelectorAll('.wh2-doc__btn').length === 2).length,
      kindsOrder: rows.map((r) => (r.querySelector('.wh2-doc__kind') || {}).textContent?.trim()),
      chips: [...box.querySelectorAll('.wh2-docs__chip')].map((c) => c.textContent.trim()),
      heading: (box.querySelector('.wh2-docs__title, .wh2-docs__head') || {}).textContent?.trim() || '',
    };
  });

  ok(info && info.total > 0, 'строки документов отрисованы', 'штук=' + (info ? info.total : 0));
  ok(info && info.withIcon === info.total, 'у каждой строки иконка вида', info ? info.withIcon + '/' + info.total : '-');
  ok(info && info.withTitle === info.total, 'у каждой строки название', info ? info.withTitle + '/' + info.total : '-');
  ok(info && info.withKind === info.total, 'у каждой строки бейдж вида (паспорт/сертификат/…)', info ? info.withKind + '/' + info.total : '-');
  ok(info && info.withMeta === info.total, 'у каждой строки мета-строка', info ? info.withMeta + '/' + info.total : '-');
  ok(info && info.withSize > 0, 'виден размер файла', info ? info.withSize + '/' + info.total : '-');
  ok(info && info.withDate === info.total, 'видна дата', info ? info.withDate + '/' + info.total : '-');
  ok(info && info.withTwoButtons === info.total, 'у каждой строки «Открыть» + «Скачать»', info ? info.withTwoButtons + '/' + info.total : '-');
  ok(info && info.chips.length >= 2, 'чипы-фильтры по видам со счётчиками', info ? info.chips.join(' | ') : '-');

  const order = info ? info.kindsOrder : [];
  const rank = { Паспорт: 0, Сертификат: 1, Руководство: 2, Поверка: 3, Документ: 4 };
  const ranks = order.map((k) => (rank[k] == null ? 9 : rank[k]));
  const sorted = ranks.every((v, i) => i === 0 || ranks[i - 1] <= v);
  ok(sorted, 'сортировка: паспорт → сертификат → руководство', order.slice(0, 6).join(' → '));

  await browser.close();
  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})();
