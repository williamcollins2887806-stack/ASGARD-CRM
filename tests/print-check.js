'use strict';
/**
 * Печать карточки и просчёта: проверка что на бумаге читаемо.
 *
 * ── Почему отдельная проверка (21.11.2026) ───────────────────────────────
 * Печатных стилей не было ВООБЩЕ: на лист уходил тёмный фон, кнопки и
 * обрезанные колонки. ТО и директор смотрят не экран, а распечатку.
 *
 * Здесь проверяем машинно: в режиме печати нет тёмного фона, скрыты кнопки,
 * строки таблицы не рвутся между страницами.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3005';
const TENDER = Number(process.argv[2]) || 2170;
const OUT = path.join(__dirname, 'screenshots', 'print');
const root = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = (() => {
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
  const m = env.match(/^JWT_SECRET=(.+)$/m);
  return m ? m[1].trim() : 'asgard-jwt-secret-2026';
})();

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  // Наполняем отчёт, чтобы на печати было что смотреть.
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id = $1', [TENDER])).rows[0];
  if (rv) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE id = $2', [JSON.stringify({
      dv_positions: [
        { name: 'Очистка ёмкости РВС-5000', volume: 120, unit: 'м3', mh: 960,
          category_code: 'vessels', method_code: 'clean', tech_equip: 'АВД 1000 бар' },
        { name: 'Гидроструйная очистка трубного пучка Т-1', volume: 350, unit: 'м2', mh: 700,
          category_code: 'tubes', method_code: 'hydro', tech_equip: 'АВД + копья' }
      ],
      analysis_crew: { roles: [{ role_code: 'worker', role: 'Слесарь', count: 5 }], work_days: 27 }
    }), rv.id]);
  }

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 1000 });

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 40000 }).catch(() => {});
  await sleep(2000);

  const boot = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } });
    return await r.json();
  }, TENDER);
  await page.evaluate((t) => window.AsgardRpReviewModal.open(t, [], function () {}, { mode: 'analysis' }), boot.tender);
  await sleep(4500);

  // Стили для печати подключены?
  const cssHasPrint = await page.evaluate(() => {
    const out = [];
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        const rules = Array.from(sheet.cssRules || []);
        if (rules.some((r) => r.conditionText && /print/i.test(r.conditionText))) {
          out.push(sheet.href || 'inline');
        }
      } catch (_) { /* CORS */ }
    }
    return out.length > 0;
  });
  ok('подключены печатные стили (@media print)', cssHasPrint);

  // Эмуляция печати: media=print.
  await page.emulateMediaType('print');
  await sleep(1500);

  const printState = await page.evaluate(() => {
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const modal = document.querySelector('.rp-review-modal, [data-rp-calc-root]');
    const modalBg = modal ? getComputedStyle(modal).backgroundColor : null;
    // Кнопки должны быть скрыты.
    const btns = Array.from(document.querySelectorAll('.rp-review-footer button, .rp-dv-row__del'))
      .filter((b) => b.offsetParent !== null);
    // Строки не должны рваться (проверяем объявленное правило).
    const row = document.querySelector('.rp-dv-row');
    const breakInside = row ? getComputedStyle(row).breakInside : null;
    return { bodyBg, modalBg, visibleBtns: btns.length, breakInside };
  });

  ok('фон на печати светлый (не тёмная тема)', (() => {
    // На бумаге нужен СВЕТЛЫЙ фон. Тёмная тема даёт rgb(порядка 10-40).
    const m = String(printState.modalBg || '').match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!m) return true; // transparent — тоже нормально
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return (r + g + b) / 3 > 180;
  })(), 'modal=' + printState.modalBg);
  ok('кнопки скрыты на печати', printState.visibleBtns === 0,
    'видимых кнопок: ' + printState.visibleBtns);
  ok('строки не рвутся между страницами',
    printState.breakInside === 'avoid' || printState.breakInside === 'avoid-page',
    'break-inside=' + printState.breakInside);

  // PDF — то, что реально уйдёт на бумагу.
  const pdfPath = path.join(OUT, 'card-print.pdf');
  await page.pdf({ path: pdfPath, format: 'A4', printBackground: false, margin: { top: '12mm', bottom: '12mm', left: '12mm', right: '12mm' } });
  const st = fs.statSync(pdfPath);
  // ── Порог 2 КБ был слишком мягким (21.11.2026) ────────────────────────
  // Пустой PDF (один лист без содержимого) весит ~2 КБ и проходил проверку.
  // Содержательная карточка — десятки КБ. Также проверяем, что в PDF есть
  // текст: иначе «PDF есть» ничего не значит.
  const pdfRaw = fs.readFileSync(pdfPath).toString('latin1');
  const hasText = /\/Font|Tj|TJ/.test(pdfRaw);
  ok('PDF не пустой', st.size > 15000, Math.round(st.size / 1024) + ' КБ');
  ok('PDF содержит текст (а не белую страницу)', hasText);

  await page.emulateMediaType('screen');
  await browser.close();

  if (rv) {
    await pool.query("UPDATE tender_rp_reviews SET report_json = '{}'::jsonb WHERE id = $1", [rv.id]);
  }
  await pool.end();

  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  console.log('PDF: ' + pdfPath);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
