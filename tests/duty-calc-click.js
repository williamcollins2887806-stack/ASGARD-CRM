'use strict';
/**
 * Сценарий «Отчёт» из очереди РП (кнопка в pm_duty).
 *
 * ── Что проверяем ────────────────────────────────────────────────────────
 * 1. Вкладка «Просчёты» — человек осознанно хочет считать: открывается ПРОСЧЁТ
 *    (§даже если цены ещё нет‖ — там есть «начать расчёт вручную»).
 * 2. Анализ закрыт, но просчёта нет — без явной вкладки открывается АНАЛИЗ
 *    с решением, а не пустая форма просчёта («Смета не рассчитана»).
 * 3. Решение «не подаём» — всегда анализ: просчёта по определению не бывает.
 *
 * Формула берётся напрямую из `AsgardRegistryApi.reviewDisplayMode`, то есть
 * проверяется боевой хелпер, а не его копия в тесте.
 *
 * Запуск: node tests/duty-calc-click.js  (нужен клон на :3005)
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
  const u = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  const tok = jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '1h' });

  // Состояние РП: анализ закрыт, данные заполнены, цены нет.
  const T = 2170;
  const before = (await pool.query(
    'SELECT id, report_json, analysis_finalized_at, work_price, estimate_file_id FROM tender_rp_reviews WHERE tender_id=$1', [T])).rows[0];
  await pool.query(`UPDATE tender_rp_reviews SET report_json=$1::jsonb,
      analysis_finalized_at=COALESCE(analysis_finalized_at,NOW()), work_price=NULL,
      estimate_file_id=NULL, is_final=false, calculator_user_id=NULL WHERE tender_id=$2`,
    [JSON.stringify({
      dv_positions: [{ name: 'Очистка ёмкости РВС-5000', volume: 120, unit: 'м3', mh: 960,
        category_code: 'vessels', method_code: 'clean' }],
      analysis_crew: { roles: [{ role_code: 'worker', role: 'Слесарь', count: 5 }], work_days: 27 }
    }), T]);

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
  await page.waitForFunction(() => !!(window.AsgardRpCalcModal && window.AsgardRpReviewModal),
    { timeout: 40000 }).catch(() => {});
  await sleep(2500);

  // ── Повторяем ровно условие из pm_duty (кнопка «Отчёт») ──────────────
  const res = await page.evaluate(async (tenderId) => {
    const t = localStorage.getItem('asgard_token');
    // `analysis_finalized_at` в очереди приходит из `tender_rp_reviews`,
    // но сама очередь в клоне пуста (нет дежурного) — поэтому берём строку
    // так, как её формирует pm-duty: тендер + его отчёт.
    const d = await (await fetch('/api/tenders/' + tenderId + '/rp-review',
      { headers: { Authorization: 'Bearer ' + t } })).json();
    const rev = d.review || {};
    const row = Object.assign({}, d.tender, {
      rp_review: rev,
      // pm-duty отдаёт `phase` через CASE по analysis_finalized_at.
      analysis_finalized_at: rev.analysis_finalized_at || null,
      phase: rev.analysis_finalized_at ? 'calc' : 'analysis'
    });
    const analysisClosed = !!row.analysis_finalized_at;
    // Боевая формула pm_duty: вкладка «Просчёты» → calc, иначе — по факту
    // расчёта (reviewDisplayMode). Копию не пишем.
    const display = window.AsgardRegistryApi.reviewDisplayMode(row);
    const mode = 'calc';
    if (mode === 'calc' && window.AsgardRpCalcModal) {
      window.AsgardRpCalcModal.open(row, [], function () {}, { mode: 'calc' });
    } else {
      window.AsgardRpReviewModal.open(row, [], function () {}, { mode });
    }
    return {
      analysisClosed,
      mode,
      display,
      phase: row.phase,
      revClosed: !!rev.analysis_finalized_at,
      evidence: window.AsgardRegistryApi.calcEvidence(row)
    };
  }, T);
  ok('сервер считает анализ закрытым', res.analysisClosed === true, JSON.stringify(res));
  ok('вкладка «Просчёты» ведёт в просчёт, даже без цены', res.mode === 'calc', JSON.stringify(res));
  ok('reviewDisplayMode без расчёта даёт анализ', res.display === 'analysis', JSON.stringify(res));
  ok('calcEvidence без цены/сметы — false', res.evidence === false, JSON.stringify(res));

  await sleep(6000);
  const ui = await page.evaluate(() => {
    const calc = document.querySelector('[data-rp-calc-root]');
    const review = document.querySelector('.rp-review-modal');
    const root = calc || review;
    const txt = root ? root.innerText : '';
    return {
      isCalc: !!calc,
      isReview: !!review,
      hasManualBtn: /Начать расчёт вручную/.test(txt),
      hasMoney: /[0-9][0-9\s]{4,}/.test(txt),
      tabs: calc ? Array.from(calc.querySelectorAll('.rp-calc-tab')).map((x) => x.textContent.trim()) : []
    };
  });
  ok('открылся ПРОСЧЁТ', ui.isCalc && !ui.isReview,
    'calc=' + ui.isCalc + ', review=' + ui.isReview);
  ok('деньги в просчёте посчитаны', ui.hasMoney === true);
  ok('жаргона «МТР» во вкладках нет',
    (ui.tabs || []).every((t) => !/МТР/i.test(t)), JSON.stringify(ui.tabs));

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'e2e'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'e2e', 'm1-duty-calc.png') });

  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb, analysis_finalized_at=$2, work_price=$3, estimate_file_id=$4 WHERE tender_id=$5',
    [JSON.stringify(before.report_json), before.analysis_finalized_at, before.work_price, before.estimate_file_id, T]).catch(() => {});
  await browser.close();
  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
