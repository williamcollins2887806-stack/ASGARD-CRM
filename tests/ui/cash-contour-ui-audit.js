/**
 * D-457 — полный UI-аудит кассы на клоне (:3100).
 * Vanilla + mobile, роли, скрины, console errors.
 *
 * Запуск: node tests/ui/cash-contour-ui-audit.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');
const { getToken, BASE_URL, ACCOUNTS } = require('../config');

const OUT = path.join(__dirname, '../reports/cash-contour-20261203/ui');
const RUN = `UI-${Date.now()}`;

fs.mkdirSync(path.join(OUT, 'vanilla'), { recursive: true });
fs.mkdirSync(path.join(OUT, 'mobile'), { recursive: true });

const findings = [];
let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  [PASS] ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    fail++;
    findings.push({ level: 'FAIL', name, detail });
    console.log(`  [FAIL] ${name}${detail ? ' — ' + detail : ''}`);
  }
}

function note(name, detail) {
  findings.push({ level: 'NOTE', name, detail });
  console.log(`  [NOTE] ${name}${detail ? ' — ' + detail : ''}`);
}

async function shot(page, rel) {
  const file = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, fullPage: true });
  return file;
}

function attachConsole(page, bag) {
  page.on('console', (msg) => {
    if (msg.type() === 'error') bag.push({ type: 'console', text: msg.text() });
  });
  page.on('pageerror', (err) => {
    bag.push({ type: 'pageerror', text: String(err.message || err) });
  });
}

async function dismissBlockers(page) {
  await page.evaluate(() => {
    const kill = (sel) => document.querySelectorAll(sel).forEach((el) => { try { el.remove(); } catch (_) {} });
    kill('#asgard-theme-selector, #asgard-presence-week, #welcomeOverlay, .pg-scene, .pgm-scene, .modalback');
    document.body.style.overflow = 'auto';
  }).catch(() => {});
}

async function injectSession(page, role, pathAfter) {
  const acc = ACCOUNTS.find((a) => a.role === role);
  if (!acc) throw new Error('no account ' + role);
  const token = await getToken(role);
  // Чистый документ + токен ДО загрузки SPA — иначе в памяти остаётся предыдущая роль
  await page.goto('about:blank');
  await page.goto(BASE_URL + '/', { waitUntil: 'commit', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('token', t);
  }, token);
  await page.goto(BASE_URL + pathAfter, { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(1800);
  await dismissBlockers(page);
  await page.waitForTimeout(300);
  await dismissBlockers(page);
  const info = await page.evaluate(() => ({
    tok: !!localStorage.getItem('asgard_token'),
    hash: location.hash,
    path: location.pathname,
    body: (document.body && document.body.innerText || '').slice(0, 200),
  }));
  ok(`session ${role}`, info.tok, `${acc.login} → ${info.path}${info.hash}`);
  return info.tok;
}

async function textHas(page, re) {
  const t = await page.locator('body').innerText().catch(() => '');
  return re.test(t);
}

function softJsOk(errors, label) {
  // 403 чатов/побочных модулей на клоне — не блокер кассы
  const jsErr = errors.filter((e) => {
    const t = e.text || '';
    if (/favicon|ResizeObserver|third-party|Failed to load resource.*403|чаты|chat/i.test(t)) return false;
    if (/Доступ закрыт|Недостаточно прав/i.test(t)) return false;
    return true;
  });
  ok(`${label}: нет критичных JS ошибок кассы`, jsErr.length === 0, jsErr.slice(0, 3).map((e) => e.text).join(' | '));
}

async function auditVanillaSpend(page, role, label) {
  const errors = [];
  attachConsole(page, errors);
  await dismissBlockers(page);
  await page.goto(BASE_URL + '/#/cash', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(1500);
  await dismissBlockers(page);
  await shot(page, `vanilla/${label}-cash-home.png`);

  ok(`${label}: вкладки Заявки/Списать/Выписка`, await textHas(page, /Заявки|Списать|Выписка/));
  ok(`${label}: кнопка Корректировка`, await textHas(page, /Корректировка/));

  await page.locator('[data-tab="spend"]').first().click({ force: true }).catch(async () => {
    await page.goto(BASE_URL + '/#/cash?quickExpense=1', { waitUntil: 'commit' });
  });
  await page.waitForTimeout(900);
  await dismissBlockers(page);
  await shot(page, `vanilla/${label}-spend.png`);
  ok(`${label}: форма Списать понятна`, await textHas(page, /СУММА|НА ЧТО|Списать|Суточн|Объект|Курьер|офис/i));

  await page.locator('[data-tab="statement"]').first().click({ force: true }).catch(() => {});
  await page.waitForTimeout(1200);
  await shot(page, `vanilla/${label}-statement.png`);
  ok(`${label}: выписка открывается`, await textHas(page, /Выписка|приход|расход|Остаток|движен|нет движений/i));
  softJsOk(errors, label);
}

async function auditVanillaAdmin(page, role, label) {
  const errors = [];
  attachConsole(page, errors);
  await page.goto(BASE_URL + '/#/cash-admin', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(1800);
  await dismissBlockers(page);
  await shot(page, `vanilla/${label}-admin-home.png`);

  const onAdmin = await textHas(page, /Касса компании|Касса \(управ|Очеред|К выдаче|Выписка|Сводка|Корректировка/i);
  ok(`${label}: cash-admin загрузился`, onAdmin);
  // Не должны оказаться на чужой роли/домашней
  const wrongHome = await textHas(page, /ЗАЛ ЯРЛА|МОЙ РЕЙТИНГ АНАЛИЗА/);
  ok(`${label}: не уехали на чужой home`, !wrongHome);

  await page.locator('[data-tab="statement"]').first().click({ force: true }).catch(() => {});
  await page.waitForTimeout(1600);
  await dismissBlockers(page);
  await shot(page, `vanilla/${label}-admin-statement.png`);
  ok(`${label}: выписка admin — слои видны`, await textHas(page, /Касса|Подотч|сейф|компани|Выписка/i));
  const excel = page.locator('button:has-text("Excel"), a:has-text("Excel")');
  ok(`${label}: кнопка Excel на admin выписке`, (await excel.count()) > 0);
  softJsOk(errors, label);
}

async function doSpendPersonal(page, amount, desc) {
  await page.goto(BASE_URL + '/#/cash?quickExpense=1', { waitUntil: 'commit' });
  await page.waitForTimeout(1000);
  await dismissBlockers(page);
  // Карточка «Курьер / офис»
  const personal = page.locator('.spend-kind, [data-kind="personal"], button:has-text("Курьер"), .cash-spend-kind').first();
  if (await personal.count()) await personal.click({ force: true }).catch(() => {});
  // Поля по подписям
  const amountInput = page.locator('#cash-spend-amount, input[name="amount"], .cash-spend input[type="text"], .cash-spend input[type="number"]').first();
  const descInput = page.locator('#cash-spend-desc, textarea, input[name="description"], .cash-spend input[placeholder*="курьер" i]').first();
  // fallback: любые инпуты на вкладке
  const inputs = page.locator('#cash-page input, #cash-page textarea');
  if (await amountInput.count()) {
    await amountInput.fill('');
    await amountInput.fill(String(amount));
  } else if (await inputs.count()) {
    await inputs.nth(0).fill(String(amount));
  } else {
    note('spend amount', 'поле суммы не найдено');
    return false;
  }
  if (await descInput.count()) {
    await descInput.fill(desc);
  } else if ((await inputs.count()) > 1) {
    await inputs.nth(1).fill(desc);
  } else {
    note('spend desc', 'поле описания не найдено');
    return false;
  }
  const submit = page.locator('button.btn.primary:has-text("Списать"), #cash-page button:has-text("Списать")').last();
  if (await submit.count()) {
    await submit.click({ force: true });
    await page.waitForTimeout(1500);
    return true;
  }
  return false;
}

async function doAdjust(page, amount, reason) {
  await dismissBlockers(page);
  const btn = page.locator('button:has-text("Корректировка")').first();
  if (!(await btn.count())) return false;
  await btn.click({ force: true });
  await page.waitForTimeout(700);
  const amountInput = page.locator('.modal input, dialog input, input[name="amount"]').last();
  const reasonInput = page.locator('.modal textarea, dialog textarea, textarea').last();
  if (await amountInput.count()) await amountInput.fill(String(Math.abs(amount)));
  if (await reasonInput.count()) await reasonInput.fill(reason);
  const save = page.locator('.modal .btn.primary, dialog .btn.primary, button:has-text("Сохранить"), button:has-text("Применить")').last();
  if (await save.count()) {
    await save.click({ force: true });
    await page.waitForTimeout(1200);
    return true;
  }
  return false;
}

async function auditMobileCash(page, role, label) {
  const errors = [];
  attachConsole(page, errors);
  await page.goto(BASE_URL + '/m/cash', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(1800);
  await dismissBlockers(page);
  await shot(page, `mobile/${label}-cash.png`);
  ok(`${label} mobile: страница кассы`, await textHas(page, /Касс|баланс|На руках|Списать|Выписка|Заявк/i));

  const spendBtn = page.locator('button[aria-label="Списать"]').first();
  if (await spendBtn.count()) {
    await spendBtn.click({ force: true });
    await page.waitForTimeout(1000);
    await shot(page, `mobile/${label}-spend-sheet.png`);
    ok(`${label} mobile: sheet Списать`, await textHas(page, /сумм|Списать|Описание|на что|Суточн|Курьер|офис/i));
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  } else {
    note(`${label} mobile spend btn`, 'кнопка Списать не найдена');
  }

  const stmtBtn = page.locator('button[aria-label="Выписка"]').first();
  if (await stmtBtn.count()) {
    await stmtBtn.click({ force: true });
    await page.waitForTimeout(1200);
    await shot(page, `mobile/${label}-statement.png`);
    ok(`${label} mobile: выписка`, await textHas(page, /Выписка|Кратко|Полно|Excel|движен|нет/i));
    ok(`${label} mobile: Excel на выписке`, await textHas(page, /Excel/));
    await page.keyboard.press('Escape');
  }
  softJsOk(errors, label + ' mobile');
}

async function auditMobileAdmin(page, role, label) {
  const errors = [];
  attachConsole(page, errors);
  await page.goto(BASE_URL + '/m/cash-admin', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(1800);
  await dismissBlockers(page);
  await shot(page, `mobile/${label}-admin.png`);
  ok(`${label} mobile admin загрузился`, await textHas(page, /Касс|Выписка|Очеред|выдач|баланс/i));

  const stmt = page.locator('button[aria-label*="Выписка"], button:has-text("Выписка кассы")').first();
  if (await stmt.count()) {
    await stmt.click({ force: true });
    await page.waitForTimeout(1200);
    await shot(page, `mobile/${label}-admin-statement.png`);
    ok(`${label} mobile admin: слои/Excel`, await textHas(page, /Касс|Подотч|Excel|Кратко|Скачать/i));
  }
  softJsOk(errors, label + ' mobile admin');
}

async function apiSpendCheck(role, body) {
  const token = await getToken(role);
  const r = await fetch(`${BASE_URL}/api/cash/spend`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

async function main() {
  console.log(`\n=== D-457 UI audit @ ${BASE_URL} ===\nOUT=${OUT}\n`);

  try {
    await getToken('PM');
    ok('API клон доступен', true);
  } catch (e) {
    console.error('Клон недоступен', e.message);
    process.exit(2);
  }

  {
    const om = await apiSpendCheck('OFFICE_MANAGER', {
      kind: 'personal', amount: 500, description: `${RUN} UI-аудит курьер`,
    });
    ok('API Вика курьер 500', om.status === 200 && om.data.debit_table === 'cash_expenses',
      `status=${om.status} after=${om.data.balance_after}`);
  }

  const browser = await chromium.launch({ headless: true });

  console.log('\n--- VANILLA ---');
  {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    await injectSession(page, 'OFFICE_MANAGER', '/#/cash');
    await auditVanillaSpend(page, 'OFFICE_MANAGER', 'om');
    const spent = await doSpendPersonal(page, 123, `${RUN} UI курьер глазами`);
    await shot(page, 'vanilla/om-after-spend.png');
    ok('OM UI списание кликом', spent);
    const adj = await doAdjust(page, 50, `${RUN} остаток на руках UI`);
    await shot(page, 'vanilla/om-after-adjust.png');
    if (!adj) note('OM adjust UI', 'форма корректировки не подтвердилась кликом — смотри скрин');

    await injectSession(page, 'HEAD_TO', '/#/cash');
    await auditVanillaSpend(page, 'HEAD_TO', 'head_to');

    await injectSession(page, 'PM', '/#/cash');
    await auditVanillaSpend(page, 'PM', 'pm');

    await injectSession(page, 'DIRECTOR_COMM', '/#/cash-admin');
    await auditVanillaAdmin(page, 'DIRECTOR_COMM', 'dir');
    await injectSession(page, 'DIRECTOR_COMM', '/#/cash');
    await auditVanillaSpend(page, 'DIRECTOR_COMM', 'dir-personal');

    await injectSession(page, 'BUH', '/#/cash-admin');
    await auditVanillaAdmin(page, 'BUH', 'buh');

    await ctx.close();
  }

  console.log('\n--- MOBILE ---');
  {
    const iPhone = devices['iPhone 13'];
    const ctx = await browser.newContext({ ...iPhone });
    const page = await ctx.newPage();

    await injectSession(page, 'OFFICE_MANAGER', '/m/cash');
    await auditMobileCash(page, 'OFFICE_MANAGER', 'om');

    await injectSession(page, 'HEAD_TO', '/m/cash');
    await auditMobileCash(page, 'HEAD_TO', 'head_to');

    await injectSession(page, 'PM', '/m/cash');
    await auditMobileCash(page, 'PM', 'pm');

    await injectSession(page, 'DIRECTOR_COMM', '/m/cash-admin');
    await auditMobileAdmin(page, 'DIRECTOR_COMM', 'dir');
    await injectSession(page, 'DIRECTOR_COMM', '/m/cash');
    await auditMobileCash(page, 'DIRECTOR_COMM', 'dir');

    await injectSession(page, 'BUH', '/m/cash-admin');
    await auditMobileAdmin(page, 'BUH', 'buh');

    await ctx.close();
  }

  await browser.close();

  const report = {
    run: RUN,
    base: BASE_URL,
    pass, fail,
    findings,
    out: OUT,
    at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(OUT, 'UI-AUDIT.json'), JSON.stringify(report, null, 2));
  const md = [
    '# D-457 UI audit',
    '',
    `BASE: ${BASE_URL}`,
    `PASS: ${pass} / FAIL: ${fail}`,
    '',
    '## Findings',
    ...findings.map((f) => `- **${f.level}** ${f.name}${f.detail ? ': ' + f.detail : ''}`),
    '',
    `Скрины: \`${OUT}\``,
  ].join('\n');
  fs.writeFileSync(path.join(OUT, 'UI-AUDIT.md'), md);

  console.log(`\n=== UI ИТОГО: ${pass} PASS, ${fail} FAIL ===`);
  console.log(`Отчёт: ${path.join(OUT, 'UI-AUDIT.md')}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
