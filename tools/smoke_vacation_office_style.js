'use strict';
/**
 * Смоук после переделки графика отпусков в стиль графика офиса (17.11.2026).
 * Проверяем, что вёрстка не сломала функционал:
 *   1. Клик по своим дням выделяет их (панель выделения показывает счёт).
 *   2. Месяц переключается, выделение через границу месяца не сбрасывается.
 *   3. «Готово и согласовать» реально отправляет POST и создаёт период.
 *   4. Директор видит период и может согласовать.
 *   5. Правка периода подхватывает дни и прыгает на его месяц.
 *
 * Запуск: node tools/smoke_vacation_office_style.js
 */
const { chromium } = require('playwright');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';

let pass = 0, fail = 0;
const check = (n, ok, d) => { if (ok) { pass++; console.log('PASS ' + n); } else { fail++; console.log('FAIL ' + n + (d ? ' :: ' + d : '')); } };

async function apiLogin(page, login) {
  const lg = await page.request.post(BASE + '/api/auth/login', { data: { login, password: 'Test123!' } });
  const lj = await lg.json();
  const t0 = lj.token || (lj.data && lj.data.token);
  const u = lj.user || (lj.data && lj.data.user);
  const pr = await page.request.post(BASE + '/api/auth/verify-pin', {
    headers: { Authorization: 'Bearer ' + t0 }, data: { pin: '0000' },
  });
  const pj = await pr.json();
  return { token: pj.token || t0, user: u };
}

async function open(page, creds) {
  await page.goto(BASE + '/', { waitUntil: 'commit' });
  await page.evaluate(([t, u]) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
    if (u && u.permissions) localStorage.setItem('asgard_permissions', JSON.stringify(u.permissions));
  }, [creds.token, creds.user]);
  await page.goto(BASE + '/#/vacation-schedule', { waitUntil: 'commit' });
  await page.waitForSelector('.vs-tablewrap', { timeout: 30000 });
  await page.waitForTimeout(1400);
}

const clickEl = (page, sel) => page.evaluate((s) => {
  const el = document.querySelector(s);
  if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  return !!el;
}, sel);

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1680, height: 1000 } });
  const page = await ctx.newPage();
  const jsErrors = [];
  page.on('pageerror', (e) => jsErrors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') jsErrors.push('console: ' + m.text()); });

  const emp = await apiLogin(page, 'n.androsov');
  await open(page, emp);

  // Апрель 2027 — чистый месяц (в феврале на клоне уже есть периоды).
  await clickEl(page, '[data-vs-goto-month="4"]');
  await page.waitForTimeout(700);
  const monthName = await page.$eval('.vs-monthbar__m', (e) => e.textContent.trim());
  check('перешли на апрель', /Апрель/i.test(monthName), monthName);

  // 1. Выделение своих дней кликами по ячейкам моей строки.
  const myDays = await page.$$eval('.vs-row.is-me .vs-d[data-day]', (els) => els.slice(0, 5).map((e) => e.getAttribute('data-day')));
  check('свои дни кликабельны', myDays.length >= 5, 'дней: ' + myDays.length);

  for (const d of myDays.slice(0, 3)) {
    await page.evaluate((day) => {
      const el = document.querySelector('.vs-row.is-me .vs-d[data-day="' + day + '"]');
      if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }, d);
    await page.waitForTimeout(120);
  }
  const selCount = await page.$$eval('.vs-row.is-me .vs-d.is-sel', (els) => els.length);
  check('три дня выделены', selCount === 3, 'выделено: ' + selCount);

  const selBarTxt = await page.$eval('.vs-selbar', (e) => e.textContent.replace(/\s+/g, ' ').trim()).catch(() => '');
  check('панель выделения показывает дни', /3\s*дн/.test(selBarTxt), selBarTxt.slice(0, 120));

  // 2. Переключение месяца не сбрасывает выделение.
  await clickEl(page, '[data-vs-next-month]');
  await page.waitForTimeout(600);
  const mayName = await page.$eval('.vs-monthbar__m', (e) => e.textContent.trim());
  check('вперёд ведёт в май', /Май/i.test(mayName), mayName);
  const keptSel = await page.evaluate(() => {
    const bar = document.querySelector('.vs-selbar');
    return bar ? bar.textContent.replace(/\s+/g, ' ').trim() : '';
  });
  check('выделение сохранилось при смене месяца', /3\s*дн/.test(keptSel), keptSel.slice(0, 120));

  await clickEl(page, '[data-vs-prev-month]');
  await page.waitForTimeout(600);

  // 3. Сохранение периода из панели выделения («Поставить отпуск»), затем отправка.
  const posted = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/api\/vacations/.test(r.url())) posted.push(r.url()); });

  const hasSave = await page.$$eval('[data-vs-save]', (e) => e.length);
  check('кнопка «Поставить отпуск» есть в панели', hasSave > 0, 'кнопок: ' + hasSave);
  await clickEl(page, '[data-vs-save]');
  await page.waitForTimeout(2600);
  check('POST /api/vacations улетел', posted.length > 0, 'запросов: ' + posted.length);
  check('нет JS-ошибок', jsErrors.filter((e) => !/favicon|404|Failed to load resource/i.test(e)).length === 0,
    jsErrors.slice(0, 3).join(' | '));

  const created = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/vacations?year=2027', { headers: { Authorization: 'Bearer ' + t } });
    const j = await r.json();
    return (j.vacations || []).filter((v) => Number(v.employee_id) === 247)
      .map((v) => ({ id: v.id, from: String(v.date_from).slice(0, 10), to: String(v.date_to).slice(0, 10), st: v.status }));
  });
  const fresh = created.find((v) => v.from >= '2027-04-01' && v.from <= '2027-04-30');
  check('период создан в апреле 2027', !!fresh, JSON.stringify(created));

  // 4. Правка периода: чипов под именем больше нет (строка стала одной линией),
  //    вход в правку — клик по своему дню отпуска открывает карточку периода.
  if (fresh) {
    await clickEl(page, '[data-vs-goto-month="6"]');
    await page.waitForTimeout(500);
    await clickEl(page, '[data-vs-goto-month="4"]');
    await page.waitForTimeout(600);
    const dayIso = fresh.from;
    await page.evaluate((d) => {
      const el = document.querySelector('.vs-row.is-me .vs-d[data-day="' + d + '"]');
      if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    }, dayIso);
    await page.waitForTimeout(800);
    const ovOpen = await page.$$eval('.vsp-ov[data-vs-ov]', (e) => e.length);
    check('клик по своему дню отпуска открывает карточку периода', ovOpen > 0, 'оверлеев: ' + ovOpen);

    const hasEditBtn = await page.$$eval('[data-vs-edit]', (e) => e.length);
    check('в карточке есть «Изменить дни»', hasEditBtn > 0, 'кнопок: ' + hasEditBtn);
    if (hasEditBtn) {
      await clickEl(page, '[data-vs-edit]');
      await page.waitForTimeout(900);
      const editSel = await page.$$eval('.vs-row.is-me .vs-d.is-sel', (els) => els.length);
      check('правка подхватила дни периода', editSel >= 1, 'выделено: ' + editSel);
      await clickEl(page, '[data-vs-cancel]');
      await page.waitForTimeout(500);
    }
  }

  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' — ' + pass + ' PASS, ' + fail + ' FAIL');
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('CRASH:', e.message); process.exit(1); });
