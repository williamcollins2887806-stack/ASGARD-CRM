'use strict';
/** Проверка: карточка показывает альтернативную норму, когда цифры расходятся. */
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
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false WHERE tender_id=$2',
    [JSON.stringify({ dv_positions: [] }), TENDER]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-alt-' + Date.now()), args: ['--no-sandbox'] });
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

  // Позиция зачистки ёмкости — тут две нормы расходятся
  await page.evaluate(() => document.querySelector('[data-rp-dv-act="add"]').click());
  await sleep(1600);
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => { const e = row.querySelector('[data-rp-dv-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    set('name', 'Откачка эмульсии'); set('volume', '39'); set('unit', 'м3');
  });
  await sleep(1400);
  await page.evaluate(() => { const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="category_code"]'); if (s) { s.value = 'vessels'; s.dispatchEvent(new Event('change', { bubbles: true })); } });
  await sleep(2500);
  await page.evaluate(() => { const s = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"] [data-rp-dv-field="method_code"]'); if (s) { s.value = 'clean'; s.dispatchEvent(new Event('change', { bubbles: true })); } });
  await sleep(5000);

  const res = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    return {
      out: (row.querySelector('[data-rp-dv-hours-out]') || {}).textContent || '',
      hint: (row.querySelector('[data-rp-dv-norm-hint]') || {}).textContent || '',
      alt: (row.querySelector('.rp-dv-norm-alt') || {}).textContent || ''
    };
  });
  console.log('  строка:', JSON.stringify(res));
  ok('часы посчитались', Number(String(res.out).replace(/[^\d.]/g, '')) > 0, res.out);
  ok('показан другой вариант нормы', /другой вариант/.test(res.alt), res.alt || 'нет');

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'alts'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'alts', 'norm-alt.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
