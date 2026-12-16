'use strict';
/** Проверка: поля Ø и L для трубных пучков и расчёт по норме. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3005';
const TENDER = 2170;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
let checks = 0; let fails = 0;
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const pm = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  await pool.query('DELETE FROM pm_duty_roster WHERE CURRENT_DATE BETWEEN period_start AND period_end');
  await pool.query(`INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id, created_at)
     VALUES ($1, CURRENT_DATE, CURRENT_DATE, 1, NOW())`, [pm.id]);
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false WHERE tender_id=$2',
    [JSON.stringify({ dv_positions: [] }), TENDER]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-geo-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1600);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: pm.id, login: pm.login, name: pm.name, role: pm.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 45000 }).catch(() => {});
  await sleep(1500);
  const d = await page.evaluate(async (id) => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/' + id + '/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  }, TENDER);
  await page.evaluate((x) => window.AsgardRpReviewModal.open(
    Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(5000);

  await page.evaluate(() => document.querySelector('[data-rp-dv-act="add"]').click());
  await sleep(1700);
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => { const e = row.querySelector('[data-rp-dv-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    set('name', 'Промывка трубок'); set('volume', '3388'); set('unit', 'шт'); set('fouling', 'heavy');
  });
  await sleep(1500);
  await page.evaluate(() => { const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="category_code"]'); if (s) { s.value = 'tubes'; s.dispatchEvent(new Event('change', { bubbles: true })); } });
  await sleep(2500);

  // ── Поля геометрии появились после выбора категории tubes ───────────
  const geo = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    return {
      dn: !!row.querySelector('[data-rp-dv-field="diameter_mm"]'),
      len: !!row.querySelector('[data-rp-dv-field="tube_length_mm"]')
    };
  });
  ok('поле Ø появилось для трубных пучков', geo.dn, JSON.stringify(geo));
  ok('поле длины появилось', geo.len);

  // Заполняем и способ
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => { const e = row.querySelector('[data-rp-dv-field="' + f + '"]'); if (e) { e.value = String(v); e.dispatchEvent(new Event('change', { bubbles: true })); } };
    set('diameter_mm', 38); set('tube_length_mm', 3995);
  });
  await sleep(2500);
  await page.evaluate(() => { const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="method_code"]'); if (s) { s.value = 'gdo'; s.dispatchEvent(new Event('change', { bubbles: true })); } });
  await sleep(6000);

  const res = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    return {
      out: (row.querySelector('[data-rp-dv-hours-out]') || {}).textContent || '',
      hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || ''
    };
  });
  console.log('  результат:', JSON.stringify(res));
  const mh = Number(String(res.out).replace(/[^\d.]/g, ''));
  ok('часы посчитались по норме (≈263)', mh > 200 && mh < 350, 'чел·ч=' + mh);
  ok('источник указан', res.hint.length > 5, res.hint.slice(0, 50));

  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const p0 = (saved.dv_positions || [])[0] || {};
  ok('Ø сохранён', Number(p0.diameter_mm) === 38, 'diameter=' + p0.diameter_mm);
  ok('длина сохранена', Number(p0.tube_length_mm) === 3995, 'len=' + p0.tube_length_mm);

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'geo'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'geo', 'tubes-geo.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
