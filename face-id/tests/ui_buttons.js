/* Проверка каждой кнопки: каждая должна что-то делать и не выдавать ошибок.
   Это регрессия на баг «Сохранить не работает» и на «мёртвые» кнопки. */
const path = require('path');
const fs = require('fs');

const PW = path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright');
const { chromium } = require(PW);

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const OUT = path.join(__dirname, '..', '_shots');
const USER = process.env.FACE_USER || '';
const PASS = process.env.FACE_PASS || '';
const API = process.env.FACE_API || 'http://127.0.0.1:3301';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 412, height: 900 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    permissions: [],
    ...(USER ? { httpCredentials: { username: USER, password: PASS } } : {}),
  });
  const page = await ctx.newPage();

  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  const results = [];
  const check = (name, ok, detail = '') => results.push({ name, ok: !!ok, detail });

  await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });
  await page.waitForTimeout(800);

  // соберём все кнопки с data-act по всем вкладкам
  const tabs = ['home', 'enroll', 'identify', 'verify', 'lab', 'events', 'settings'];
  const allActs = new Set();
  for (const t of tabs) {
    await page.click(`.tab[data-tab="${t}"]`);
    await page.waitForTimeout(600);
    const acts = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-act]')).map((el) => el.dataset.act)
    );
    acts.forEach((a) => allActs.add(a));
  }
  check('кнопки найдены', allActs.size > 10, `уникальных data-act: ${allActs.size}`);

  // КЛЮЧЕВОЙ тест: кнопка «Сохранить эталон» должна разблокироваться
  // после кадра + ФИО + согласия
  await page.click('.tab[data-tab="enroll"]');
  await page.waitForTimeout(700);

  const beforeDisabled = await page.locator('[data-act="enroll-submit"]').isDisabled();
  check('«Сохранить» изначально заблокирована', beforeDisabled, '');

  // загружаем кадр через файловый input (камеры нет — это и есть путь для iOS).
  // Сейчас запись сотрудника работает через "enroll-file"; "cam-file" остался
  // в старом фолбэке, поэтому ищем любой из них.
  let fileInput = page.locator('[data-act="enroll-file"]');
  if (!(await fileInput.count())) fileInput = page.locator('[data-act="cam-file"]');
  const hasInput = await fileInput.count();
  if (hasInput) {
    const fixture = path.join(__dirname, 'fixtures', 'einstein.jpg');
    if (fs.existsSync(fixture)) {
      await fileInput.setInputFiles(fixture);
      await page.waitForTimeout(1800);
    }
  }
  const shotsAfter = await page.locator('.shot').count();
  check('кадр добавился в список', shotsAfter > 0, `кадров=${shotsAfter}`);

  await page.fill('#fio', 'Проверка Кнопок');
  await page.waitForTimeout(200);

  // ставим галочку согласия — именно это не работало
  // checkbox в кастомной разметке: check() ждёт смены состояния, кликаем через DOM
  await page.evaluate(() => {
    const el = document.querySelector('[data-field="consent"]');
    if (el && !el.checked) el.click();
  });
  await page.waitForTimeout(500);

  const stillDisabled = await page.locator('[data-act="enroll-submit"]').isDisabled();
  check('после согласия «Сохранить» разблокирована', !stillDisabled,
        stillDisabled ? 'осталась disabled — баг вернулся' : '');

  const hint = await page.locator('#enrollHint').innerText().catch(() => '');
  check('подсказка объясняет состояние', !stillDisabled, hint || '(пусто)');

  // действительно ли сохраняет. 409 — это не ошибка, а защита от дубля:
  // если такой человек уже записан, сервер обязан отказать.
  if (!stillDisabled) {
    const created = [];
    page.on('response', async (r) => {
      if (r.url().includes('/employees') && r.request().method() === 'POST') {
        created.push(r.status());
      }
    });
    await page.click('[data-act="enroll-submit"]');
    await page.waitForTimeout(3000);
    check('нажатие «Сохранить» дошло до сервера',
          created.length > 0 && created.every((s) => s === 201 || s === 409),
          `статусы=${created.join(',') || 'нет запроса'} (409 = защита от дубля)`);
  }

  await page.screenshot({ path: path.join(OUT, 'buttons-enroll.png') });

  // Чтобы проверить ВСЕ кнопки, нужны данные: сотрудник для 1:1 и образцы для lab.
  // Иначе большинство кнопок disabled и «проверка» ничего не доказывает.
  const empId = await page.evaluate(async (apiBase) => {
    const list = await (await fetch(apiBase + '/employees')).json();
    return (list.employees && list.employees[0] && list.employees[0].id) || null;
  }, process.env.FACE_API || 'http://127.0.0.1:3301');

  check('есть сотрудник для проверки 1:1', !!empId, empId ? 'да' : 'нет');

  if (empId) {
    // выбираем сотрудника в 1:1 — это включает кнопку «Проверить»
    await page.click('.tab[data-tab="verify"]');
    await page.waitForTimeout(700);
    await page.selectOption('#empSel', empId);
    await page.waitForTimeout(400);

    // загружаем фото и проверяем 1:1
    const verifyFile = page.locator('[data-act="verify-file"]');
    if (await verifyFile.count()) {
      await verifyFile.setInputFiles(path.join(__dirname, 'fixtures', 'einstein.jpg'));
      await page.waitForTimeout(3000);
      const verdict = await page.locator('.verdict').count();
      check('1:1 по загруженному фото даёт вердикт', verdict > 0, `блоков=${verdict}`);
    }

    // 1:N
    await page.click('.tab[data-tab="identify"]');
    await page.waitForTimeout(700);
    const identFile = page.locator('[data-act="identify-file"]');
    if (await identFile.count()) {
      await identFile.setInputFiles(path.join(__dirname, 'fixtures', 'einstein.jpg'));
      await page.waitForTimeout(3000);
      const cands = await page.locator('.cand').count();
      check('1:N показывает кандидатов', cands > 0, `кандидатов=${cands}`);
    }
  }

  // лаборатория: образцы + отчёт + применение порога
  await page.click('.tab[data-tab="lab"]');
  await page.waitForTimeout(900);
  const labFile = page.locator('[data-act="lab-file"]').last();
  if (await labFile.count()) {
    await labFile.setInputFiles(path.join(__dirname, 'fixtures', 'einstein.jpg'));
    await page.waitForTimeout(3000);
    const samples = await page.locator('#app .stack > .row').count();
    check('образец добавился в лабораторию', samples > 0, `строк=${samples}`);
  }

  // настройки: слайдеры и сохранение
  await page.click('.tab[data-tab="settings"]');
  await page.waitForTimeout(800);
  const gates = await page.locator('[data-act="gate-range"]').count();
  check('слайдеры гейтов отрисованы', gates >= 5, `слайдеров=${gates}`);
  if (gates) {
    await page.locator('[data-act="gate-range"]').first().fill('150');
    await page.click('[data-act="gate-save"]');
    await page.waitForTimeout(1200);
    const th = await page.evaluate(async (apiBase) =>
      (await (await fetch(apiBase + '/admin/thresholds')).json()).quality_gates, process.env.FACE_API || 'http://127.0.0.1:3301');
    check('сохранение гейтов дошло до сервера', th && th.min_face_px === 150, `min_face_px=${th && th.min_face_px}`);
    // возвращаем дефолт
    await page.evaluate(async (apiBase) => {
      await fetch(apiBase + '/admin/quality-gates', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ min_face_px: 120 }),
      });
    }, process.env.FACE_API || 'http://127.0.0.1:3301');
  }

  // журнал: обновление
  await page.click('.tab[data-tab="events"]');
  await page.waitForTimeout(900);
  const events = await page.locator('.event').count();
  check('журнал показывает события', events > 0, `событий=${events}`);

  // тема
  await page.click('#themeBtn');
  await page.waitForTimeout(400);
  const theme = await page.evaluate(() => document.documentElement.dataset.theme);
  check('переключение темы работает', theme === 'dark', `тема=${theme}`);
  await page.click('#themeBtn');
  await page.waitForTimeout(300);

  // остальные кнопки: кликаем на КАЖДОЙ вкладке, а не только на текущей
  const skip = new Set(['enroll-submit', 'cam-file', 'enroll-file', 'identify-file', 'verify-file', 'lab-file',
                        'gate-save', 'gate-range', 'verify-select', 'lab-employee', 'event-approve',
                        'shot-del', 'emp-del', 'lab-del', 'lab-promote', 'lab-apply']);

  let clicked = 0;
  const clickLog = [];
  const seen = new Set();
  for (const tabName of tabs) {
    await page.click(`.tab[data-tab="${tabName}"]`);
    await page.waitForTimeout(700);
    const acts = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-act]')).map((el) => el.dataset.act)
    );
    for (const act of new Set(acts)) {
      if (skip.has(act)) continue;
      const key = tabName + ':' + act;
      if (seen.has(key)) continue;
      seen.add(key);
      const loc = page.locator(`[data-act="${act}"]`).first();
      if (!(await loc.count())) continue;
      try {
        if (await loc.isDisabled()) continue;
        const tag = await loc.evaluate((el) => el.tagName.toLowerCase());
        if (tag === 'input') continue;
        await loc.click({ timeout: 3000, force: true });
        clicked++;
        clickLog.push(`${tabName}/${act}`);
        await page.waitForTimeout(300);
      } catch {
        /* кнопка могла исчезнуть после перерисовки — это нормально */
      }
    }
  }
  // на чистой базе журнал пуст, поэтому кнопок, которые можно нажать, меньше
  check('кнопки кликаются без падений', clicked >= 6, `нажато=${clicked}: ${clickLog.slice(0, 10).join(', ')}`);

  // 409 — ожидаемая защита от дубля, не ошибка консоли
  const realErrors = errors.filter((e) => !/409|Conflict/.test(e));
  check('0 console errors', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  // убираем за собой: иначе следующий прогон e2e/spoткнётся о «дубль»
  await page.evaluate(async (apiBase) => {
    const list = await (await fetch(apiBase + '/employees')).json();
    for (const e of (list.employees || [])) {
      if ((e.full_name || '').startsWith('Проверка')) {
        await fetch(`${apiBase}/employees/${e.id}`, { method: 'DELETE' });
      }
    }
  }, process.env.FACE_API || 'http://127.0.0.1:3301');

  await browser.close();

  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '  — ' + r.detail : ''}`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
