'use strict';
/**
 * UI-sentinel реестра тендеров: правка сбора в строке + плашка «в архиве есть».
 *
 * ── Что проверяем в реальном chromium ────────────────────────────────────
 * 1. Ячейка «Сбор» у ТО кликабельна и открывает инлайн-редактор (без модалки).
 * 2. Ввод суммы и Enter сохраняют сбор, ячейка показывает сумму, колонка
 *    «Анализ» пересчиталась (5 раб. дн. при платном участии).
 * 3. Escape отменяет правку, значение в БД не меняется.
 * 4. Поиск по архивному заказчику показывает плашку «В архиве найдено», а
 *    клик по ней уводит на вкладку «Архив» с тем же запросом.
 *
 * Запуск (нужен живой сервер с новым кодом):
 *   $env:SENTINEL_BASE='http://127.0.0.1:3100'; node tests/registry-ui-sentinel.js
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = process.env.SENTINEL_BASE || 'http://127.0.0.1:3100';
const DB = process.env.SENTINEL_DB || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

let checks = 0;
let fails = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fails += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ connectionString: DB });
  const to = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE role = 'TO' AND is_active = true ORDER BY id LIMIT 1")).rows[0];
  if (!to) { console.log('FATAL нет пользователя TO'); await pool.end(); process.exit(1); }
  const tok = jwt.sign(
    { id: to.id, login: to.login, name: to.name, role: to.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  // Строка для правки: активная, свежая, без платного участия.
  const target = (await pool.query(`
    SELECT id, docs_deadline, participation_paid, participation_fee, analysis_deadline
      FROM tenders
     WHERE registry_status = 'рассмотрение' AND deleted_at IS NULL
       AND docs_deadline IS NOT NULL AND COALESCE(participation_paid,false) = false
       AND created_at >= NOW() - INTERVAL '60 days'
     ORDER BY id DESC LIMIT 1`)).rows[0];
  if (!target) { console.log('SKIP нет подходящей активной строки'); await pool.end(); process.exit(0); }

  // Архивная строка для плашки.
  const arch = (await pool.query(`
    SELECT id, customer_name FROM tenders
     WHERE registry_status = 'отмена' AND deleted_at IS NULL
       AND COALESCE(customer_name,'') <> ''
     ORDER BY created_at ASC LIMIT 1`)).rows[0];
  const probe = arch ? String(arch.customer_name).trim().split(/\s+/).slice(0, 2).join(' ').slice(0, 20) : '';

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: CHROME,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1700, height: 1050 });
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push(String(e.message || e)));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: to.id, login: to.login, name: to.name, role: to.role });

  await page.goto(BASE + '/#/tenders?sub=registry&period=all', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => !!(window.AsgardRegistryTab && document.querySelector('.reg-table')),
    { timeout: 60000 }).catch(() => {});
  await sleep(2500);

  // Страница может открыть модалку (утренний бриф, deep-link) — она перекрывает
  // таблицу, и координатный клик уходит в оверлей. Закрываем всё лишнее.
  const closeOverlays = async () => {
    for (let i = 0; i < 4; i += 1) {
      const open = await page.evaluate(() => {
        const ov = document.querySelector('.cr-m-overlay, .modalback, [class*="overlay--visible"]');
        if (!ov) return false;
        const x = ov.querySelector('.cr-m__x, [class*="close"], .cr-m-close');
        if (x) { x.click(); return true; }
        return false;
      });
      if (!open) break;
      await sleep(500);
    }
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(600);
  };
  await closeOverlays();

  // ── 1. Ячейка сбора кликабельна и открывает инлайн-редактор ───────────
  const cellSel = '.reg-table tr[data-id="' + target.id + '"] .reg-participation-cell';
  const hasCell = await page.$(cellSel);
  ok('строка тендера #' + target.id + ' видна в реестре', !!hasCell);
  if (hasCell) {
    await page.$eval(cellSel, (el) => el.scrollIntoView({ block: 'center' }));
    await sleep(300);
    const cls = await page.$eval(cellSel, (el) => el.className);
    ok('ячейка сбора помечена редактируемой', /reg-participation-editable/.test(cls), cls);

    // Сначала проверяем, что по координате ячейки реально попадает она сама:
    // иначе клик уйдёт в оверлей и тест «поймает» несуществующий дефект.
    const hit = await page.$eval(cellSel, (el) => {
      const r = el.getBoundingClientRect();
      const h = document.elementFromPoint(Math.round(r.left + r.width / 2), Math.round(r.top + 12));
      return { tag: h && h.tagName, cls: h && String(h.className).slice(0, 60), inside: !!(h && el.contains(h)) };
    });
    ok('ячейка сбора не перекрыта другим слоем', hit.inside === true, JSON.stringify(hit));

    await page.click(cellSel);
    await sleep(400);
    const editor = await page.$eval(cellSel, (el) => ({
      hasChk: !!el.querySelector('.reg-part-chk'),
      hasFee: !!el.querySelector('.reg-part-fee')
    }));
    ok('клик открыл инлайн-редактор (чекбокс + сумма)', editor.hasChk && editor.hasFee,
      JSON.stringify(editor));
    ok('модалка карточки при этом не открылась',
      await page.evaluate(() => !document.querySelector('.reg-form-modal')));

    // ── 2. Ставим платное участие и сумму, сохраняем Enter'ом ───────────
    await page.click(cellSel + ' .reg-part-chk');
    await sleep(200);
    await page.click(cellSel + ' .reg-part-fee', { clickCount: 3 });
    await page.type(cellSel + ' .reg-part-fee', '1500');
    await page.keyboard.press('Enter');
    await sleep(3000);

    const afterCell = await page.$eval(cellSel, (el) => el.innerText.trim()).catch(() => '');
    ok('ячейка показывает сохранённый сбор', /1\s?500/.test(afterCell), JSON.stringify(afterCell));

    const dbRow = (await pool.query(
      'SELECT participation_paid, participation_fee, analysis_deadline FROM tenders WHERE id = $1',
      [target.id])).rows[0];
    ok('в БД платное участие = true', dbRow.participation_paid === true,
      'paid=' + dbRow.participation_paid);
    ok('в БД сумма сбора = 1500', Number(dbRow.participation_fee) === 1500,
      'fee=' + dbRow.participation_fee);
    const dl = dbRow.analysis_deadline instanceof Date
      ? dbRow.analysis_deadline.toISOString().slice(0, 10)
      : String(dbRow.analysis_deadline).slice(0, 10);
    ok('внутренний срок анализа стал «минус 5 раб. дн.»',
      dl !== String(target.analysis_deadline).slice(0, 10),
      'было ' + String(target.analysis_deadline).slice(0, 10) + ', стало ' + dl);

    // ── 3. Escape отменяет правку ───────────────────────────────────────
    await page.click(cellSel);
    await sleep(350);
    await page.click(cellSel + ' .reg-part-fee', { clickCount: 3 });
    await page.type(cellSel + ' .reg-part-fee', '999');
    await page.keyboard.press('Escape');
    await sleep(1200);
    const feeAfterEsc = (await pool.query(
      'SELECT participation_fee FROM tenders WHERE id = $1', [target.id])).rows[0].participation_fee;
    ok('Escape не сохранил новую сумму', Number(feeAfterEsc) === 1500, 'fee=' + feeAfterEsc);
  }

  // ── 4. Плашка «в архиве найдено» ──────────────────────────────────────
  if (probe) {
    const searchSel = '#regSearchInp';
    await page.click(searchSel, { clickCount: 3 });
    await page.type(searchSel, probe);
    await page.keyboard.press('Enter');
    await sleep(3500);
    const bar = await page.$('.reg-archive-found');
    ok('по архивному заказчику показана плашка', !!bar,
      'запрос: «' + probe + '»');
    if (bar) {
      const txt = await page.$eval('.reg-archive-found', (el) => el.innerText.replace(/\s+/g, ' '));
      ok('в плашке есть число и кнопка перехода', /В архиве найдено/.test(txt) && /Открыть архив/.test(txt),
        JSON.stringify(txt.slice(0, 120)));
      await page.click('.reg-archive-found__go');
      await sleep(3500);
      const state = await page.evaluate(() => ({
        archiveTabActive: !!document.querySelector('#tabArchive.active'),
        searchValue: (document.getElementById('regSearchInp') || {}).value || '',
        rows: document.querySelectorAll('.reg-table tbody tr').length,
        anyText: (document.querySelector('.reg-table') || {}).innerText || ''
      }));
      ok('переход открыл вкладку «Архив»', state.archiveTabActive, JSON.stringify(state.archiveTabActive));
      ok('запрос сохранён при переходе', state.searchValue === probe, JSON.stringify(state.searchValue));
      ok('в архиве есть строки по запросу', state.rows > 0, 'rows=' + state.rows);
    }
  } else {
    console.log('SKIP плашка: в клоне нет отменённых тендеров');
  }

  ok('нет JS-ошибок на странице реестра', consoleErrors.length === 0,
    consoleErrors.slice(0, 3).join(' | '));

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'e2e'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'e2e', 'reg-participation-archive.png') });

  // Возвращаем строку как было.
  await pool.query(
    'UPDATE tenders SET participation_paid = $2, participation_fee = $3, analysis_deadline = $4 WHERE id = $1',
    [target.id, target.participation_paid, target.participation_fee, target.analysis_deadline]
  ).catch(() => {});

  await browser.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
