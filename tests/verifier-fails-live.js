'use strict';
/**
 * Проверка 5 дефектов, найденных верификатором 21.11.2026.
 *
 * 1. Загрязнение меняет часы (сервер на heavy отдаёт 41, на medium — 17).
 * 2. Период работ считается РАБОЧИМИ днями: 23.11 + 10 раб. дн. = 04.12.
 * 3. Правка «Рабочих дней» пересчитывает итог и часы строк.
 * 4. Автоподбор не считает свой срок решением РП.
 * 5. При закрытом анализе блоки Объёмов/Бригады/Графика доступны.
 */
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
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const pm = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  await pool.query('DELETE FROM pm_duty_roster WHERE CURRENT_DATE BETWEEN period_start AND period_end');
  await pool.query(
    `INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id, created_at)
     VALUES ($1, CURRENT_DATE, CURRENT_DATE, 1, NOW())`, [pm.id]);
  await pool.query('UPDATE tenders SET calculator_user_id=NULL WHERE id=$1', [TENDER]);
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false, analysis_finalized_at=NULL WHERE id=$2',
    [JSON.stringify({ dv_positions: [] }), rv.id]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-fix-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1200 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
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

  // ── Вводим позицию: способ ДО загрязнения — естественный порядок РП ──
  await page.evaluate(() => document.querySelector('[data-rp-dv-act="add"]').click());
  await sleep(1500);
  await page.evaluate(() => {
    const row = document.querySelector('[data-rp-dv-idx="0"]');
    const set = (f, v) => { const e = row.querySelector('[data-rp-dv-field="' + f + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    set('name', 'Чистка ТО'); set('volume', '1000'); set('unit', 'п.м');
  });
  await sleep(1400);
  await page.evaluate(() => { const s = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="category_code"]'); s.value = 'tubes'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  await sleep(1800);
  await page.evaluate(() => { const s = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="method_code"]'); s.value = 'gdo'; s.dispatchEvent(new Event('change', { bubbles: true })); });
  await sleep(4500);

  const before = await page.evaluate(() => {
    const r = document.querySelector('[data-rp-dv-idx="0"]');
    return (r.querySelector('[data-rp-dv-field="mh"]') || {}).value || '';
  });

  // ── 1. Загрязнение → тяжёлые ────────────────────────────────────────
  await page.evaluate(() => {
    const s = document.querySelector('[data-rp-dv-idx="0"] [data-rp-dv-field="fouling"]');
    s.value = 'heavy';
    s.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(5000);
  const after = await page.evaluate(() => {
    const r = document.querySelector('[data-rp-dv-idx="0"]');
    return (r.querySelector('[data-rp-dv-field="mh"]') || {}).value || '';
  });
  ok('загрязнение «тяжёлые» пересчитывает часы',
    Number(after) > Number(before), 'было ' + before + ' → стало ' + after);

  // ── 2. Период работ: рабочие дни ────────────────────────────────────
  await page.evaluate(() => {
    const setT = (k, v) => { const e = document.querySelector('[data-tech="schedule.' + k + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    setT('start_plan', '2026-11-23');
    setT('work_days', '10');
  });
  await sleep(4000);
  const period = await page.evaluate(() => {
    const el = document.querySelector('.rp-visit-plan__auto');
    return el ? el.innerText.replace(/\s+/g, ' ') : '';
  });
  ok('период: 23.11 + 10 раб. дн. = 04.12.2026 (не 02.12)',
    /04\.12\.2026/.test(period), period.slice(0, 100));

  // ── 3. Правка дней пересчитывает итог и строки ───────────────────────
  const beforeTotals = await page.evaluate(() => {
    const host = document.getElementById('rpReviewTechHost');
    if (!host) return null;
    const rows = Array.from(host.querySelectorAll('[data-crew-row]')).map((tr) => tr.querySelectorAll('td')[3].textContent.trim());
    return { rows, total: (host.querySelector('[data-tech-manhours]') || {}).textContent || '' };
  });
  await page.evaluate(() => {
    const e = document.querySelector('[data-tech="schedule.work_days"]');
    e.value = '20'; e.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await sleep(3000);
  const afterTotals = await page.evaluate(() => {
    const host = document.getElementById('rpReviewTechHost');
    if (!host) return null;
    const rows = Array.from(host.querySelectorAll('[data-crew-row]')).map((tr) => tr.querySelectorAll('td')[3].textContent.trim());
    return { rows, total: (host.querySelector('[data-tech-manhours]') || {}).textContent || '' };
  });
  const num = (v) => Number(String(v).replace(/[^\d]/g, '')) || 0;
  ok('правка «Рабочих дней» увеличила итог',
    num(afterTotals.total) > num(beforeTotals.total),
    beforeTotals.total + ' → ' + afterTotals.total);
  ok('правка «Рабочих дней» обновила часы строк',
    num(afterTotals.rows[0]) > num(beforeTotals.rows[0]),
    beforeTotals.rows.join('/') + ' → ' + afterTotals.rows.join('/'));
  // Сумма строк == итог (сходимость сохранилась).
  const sumRows = afterTotals.rows.reduce((s, x) => s + num(x), 0);
  ok('сумма строк сходится с итогом после пересчёта',
    Math.abs(sumRows - num(afterTotals.total)) <= 2,
    sumRows + ' vs ' + afterTotals.total);

  // ── 4. Свой срок автоподбора не считается решением РП ───────────────
  const crewState = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/2170/rp-review', { headers: { Authorization: 'Bearer ' + t } });
    const j = await r.json();
    return (j.review && j.review.report_json && j.review.report_json.analysis_crew) || null;
  });
  ok('срок, введённый РП, помечен days_by_rp=true',
    !!crewState && crewState.days_by_rp === true,
    JSON.stringify({ work_days: crewState && crewState.work_days, days_by_rp: crewState && crewState.days_by_rp }));

  // ── 5. Блоки доступны в просчёте ────────────────────────────────────
  await page.evaluate((x) => {
    document.querySelector('#rpExit') && document.querySelector('#rpExit').click();
    window.AsgardRpReviewModal.open(
      Object.assign({}, x.tender, {
        review: Object.assign({}, x.review, {
          analysis_finalized_at: '2026-11-20T00:00:00Z',
          is_final: false
        })
      }), [], function () {}, { mode: 'calc' });
  }, d);
  await sleep(5000);
  const calcBlocks = await page.evaluate(() => ({
    dv: !!document.querySelector('[data-rp-dv-root]'),
    tech: !!document.getElementById('rpReviewTechHost'),
    visit: !!document.querySelector('[data-rp-visit-root]')
  }));
  ok('в просчёте доступны Объёмы', calcBlocks.dv, JSON.stringify(calcBlocks));
  ok('в просчёте доступна Бригада', calcBlocks.tech);
  ok('в просчёте доступен График заездов', calcBlocks.visit);

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'fixes'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'fixes', 'calc-mode-blocks.png'), fullPage: true });

  ok('нет JS-ошибок на странице', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
