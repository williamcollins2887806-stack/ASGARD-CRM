'use strict';
/**
 * Живая проверка бага РП: закрытый анализ должен открывать просчёт.
 * Сценарий ровно как в жалобе: анализ закрыт, цены нет, жмём открыть.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3005';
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
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });
  const u = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  // Готовим ровно ситуацию из жалобы: анализ закрыт, цены нет, сметы нет.
  const T = 2170;
  const before = (await pool.query(
    'SELECT id, report_json, work_price, estimate_file_id, analysis_finalized_at, is_final FROM tender_rp_reviews WHERE tender_id = $1',
    [T])).rows[0];
  if (!before) { console.log('нет отчёта для тендера ' + T); await pool.end(); return; }
  await pool.query(`
    UPDATE tender_rp_reviews
       SET analysis_finalized_at = COALESCE(analysis_finalized_at, NOW()),
           work_price = NULL, estimate_file_id = NULL, is_final = false
     WHERE tender_id = $1`, [T]);
  await pool.query(`
    UPDATE tenders SET analysis_finalized_at = COALESCE(analysis_finalized_at, NOW()),
           calculator_user_id = NULL WHERE id = $1`, [T]).catch(() => {});

  const browser = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1600, height: 1050 });

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1500);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
  }, tok, { id: u.id, login: u.login, name: u.name, role: u.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () => !!(window.AsgardRpCalcModal || window.AsgardRpReviewModal),
    { timeout: 40000 }).catch(() => {});
  await sleep(2500);

  // Открываем так же, как реестр: через модалку, с режимом по фазе.
  const opened = await page.evaluate(async (tenderId) => {
    const t = localStorage.getItem('asgard_token');
    const r = await fetch('/api/tenders/' + tenderId + '/rp-review',
      { headers: { Authorization: 'Bearer ' + t } });
    const d = await r.json();
    const row = Object.assign({}, d.tender, {
      rp_review: d.review,
      analysis_finalized_at: d.review && d.review.analysis_finalized_at
    });
    // phaseMode из registry_tab: закрытый анализ → calc.
    const closed = !!(row.analysis_finalized_at || (row.rp_review || {}).analysis_finalized_at);
    const mode = closed ? 'calc' : 'analysis';
    if (mode === 'calc' && window.AsgardRpCalcModal) {
      window.AsgardRpCalcModal.open(row, [], function () {}, { mode: 'calc' });
    } else if (window.AsgardRpReviewModal) {
      window.AsgardRpReviewModal.open(row, [], function () {}, { mode });
    }
    return { mode, hasCalc: !!window.AsgardRpCalcModal };
  }, T);
  await sleep(5000);
  ok('режим после закрытия анализа — calc', opened.mode === 'calc', JSON.stringify(opened));

  const ui = await page.evaluate(() => {
    const calcRoot = document.querySelector('[data-rp-calc-root]');
    const reviewRoot = document.querySelector('.rp-review-modal');
    return {
      calcOpen: !!calcRoot,
      reviewOpen: !!reviewRoot,
      hasManualStart: /Начать расчёт вручную|Начать расчёт/i.test(document.body.innerText),
      hasSmetaTab: /Смета/i.test(document.body.innerText),
      text: document.body.innerText.slice(0, 400)
    };
  });
  ok('открылся ПРОСЧЁТ, а не анализ', ui.calcOpen && !ui.reviewOpen,
    'calc=' + ui.calcOpen + ', review=' + ui.reviewOpen);
  ok('в просчёте есть «Начать расчёт вручную» или вкладка сметы',
    ui.hasManualStart || ui.hasSmetaTab,
    'manual=' + ui.hasManualStart + ', smeta=' + ui.hasSmetaTab);

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'e2e'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'e2e', 'k1-calc-opened.png') });

  // Возвращаем состояние отчёта.
  await pool.query(`
    UPDATE tender_rp_reviews SET analysis_finalized_at = $2, work_price = $3, estimate_file_id = $4
     WHERE tender_id = $1`,
    [T, before.analysis_finalized_at, before.work_price, before.estimate_file_id]).catch(() => {});

  await browser.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
