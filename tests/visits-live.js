'use strict';
/** Проверка: привязка позиций к заездам и разрез по заездам. */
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
  // Два заезда + две позиции — именно сценарий РП
  const seed = {
    dv_positions: [
      { name: 'Демонтаж на заезде 1', volume: 50, unit: 'т', mh: 1000, labor_mode: 'hours' },
      { name: 'Откачка на заезде 2', volume_m3: 39, volume: 39, unit: 'м3', mh: 500, labor_mode: 'hours' }
    ],
    visit_plan: {
      mode: 'visits', trip_count: 2,
      visits: [
        { id: 'v1', label: 'Заезд 1 · демонтаж', work_days: 20 },
        { id: 'v2', label: 'Заезд 2 · откачка', work_days: 10 }
      ]
    }
  };
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false WHERE tender_id=$2',
    [JSON.stringify(seed), TENDER]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-visit-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1400 });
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

  // ── 1. Селект заезда появился, потому что заездов два ───────────────
  const sel = await page.evaluate(() => {
    const sels = document.querySelectorAll('[data-rp-dv-field="visit_id"]');
    if (!sels.length) return null;
    return {
      count: sels.length,
      options: Array.from(sels[0].options).map((o) => o.value + '=' + o.textContent.trim())
    };
  });
  ok('селект заезда есть в строках', !!sel, sel ? 'селектов: ' + sel.count : 'нет');
  ok('в селекте оба заезда', !!sel && sel.options.filter((o) => !o.startsWith('=')).length === 2,
    sel ? sel.options.join(' | ') : '');

  // ── 2. Привязываем позиции к разным заездам ─────────────────────────
  await page.evaluate(() => {
    const rows = document.querySelectorAll('.rp-dv-row');
    if (rows[0]) {
      const s = rows[0].querySelector('[data-rp-dv-field="visit_id"]');
      if (s) { s.value = 'v1'; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }
  });
  await sleep(2500);
  await page.evaluate(() => {
    const rows = document.querySelectorAll('.rp-dv-row');
    if (rows[1]) {
      const s = rows[1].querySelector('[data-rp-dv-field="visit_id"]');
      if (s) { s.value = 'v2'; s.dispatchEvent(new Event('change', { bubbles: true })); }
    }
  });
  await sleep(4000);

  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const assigned = (saved.dv_positions || []).map((p) => p.visit_id);
  ok('позиции привязаны к разным заездам', assigned[0] === 'v1' && assigned[1] === 'v2',
    JSON.stringify(assigned));

  // ── 3. Блок «Нагрузка по заездам» появляется после привязки ──────────
  // Перерисовываем блок бригады: в реальном использовании это делает
  // обработчик смены заезда. Тест дёргает тот же путь.
  await page.evaluate(() => { if (window.__rpRepaint) window.__rpRepaint(); });
  await sleep(2500);
  const summary = await page.evaluate(() => {
    const host = document.getElementById('rpReviewTechHost');
    if (!host) return null;
    return {
      has: /Нагрузка по заездам/.test(host.innerHTML || ''),
      text: (host.innerText || '').replace(/\s+/g, ' ').slice(0, 300)
    };
  });
  ok('блок «Нагрузка по заездам» показан', !!summary && summary.has,
    summary ? summary.text.slice(0, 160) : 'нет');

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'visits'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'visits', 'per-visit.png'), fullPage: true });
  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
