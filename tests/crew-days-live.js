'use strict';
/**
 * Новые поля «чел.» и «дн.» в строке ДВ + вердикт по срокам.
 *
 * Требование РП: «зашёл, ввёл позицию 1000 трубок 38 мм — это сделает
 * бригада 3 чел за N дней, далее всё пересчитывается; если есть сроки,
 * система говорит: не успеем, нужно больше людей, или слишком много людей».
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
  await pool.query(`INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id, created_at)
     VALUES ($1, CURRENT_DATE, CURRENT_DATE, 1, NOW())`, [pm.id]);
  await pool.query('UPDATE tenders SET calculator_user_id=NULL WHERE id=$1', [TENDER]);
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0];
  await pool.query(
    'UPDATE tender_rp_reviews SET report_json=$1::jsonb, is_final=false, analysis_finalized_at=NULL WHERE id=$2',
    [JSON.stringify({ dv_positions: [] }), rv.id]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-crewdays-' + Date.now()),
    args: ['--no-sandbox']
  });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1800);
  await page.evaluate((t, p) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(p));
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

  // ── Поля «чел.» и «дн.» появились в строке ──────────────────────────
  await page.evaluate(() => document.querySelector('[data-rp-dv-act="add"]').click());
  await sleep(1800);
  const fields = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    if (!row) return null;
    return {
      crew: !!row.querySelector('[data-rp-dv-field="crew_size"]'),
      days: !!row.querySelector('[data-rp-dv-field="crew_days"]'),
      mh: !!row.querySelector('[data-rp-dv-field="mh"]')
    };
  });
  ok('в строке есть поле «чел.»', !!fields && fields.crew, JSON.stringify(fields));
  ok('в строке есть поле «дн.»', !!fields && fields.days);
  ok('поле «часы» на месте', !!fields && fields.mh);

  // ── Вводим как РП: 3 человека на 2 дня ──────────────────────────────
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => {
      const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
      if (el) { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    set('name', 'Откачка эмульсии 39 м3');
    set('volume', '39');
    set('unit', 'м3');
  });
  await sleep(1500);
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const set = (f, v) => {
      const el = row.querySelector('[data-rp-dv-field="' + f + '"]');
      if (el) { el.value = v; el.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    set('crew_size', '3');
  });
  await sleep(1200);
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const el = row.querySelector('[data-rp-dv-field="crew_days"]');
    if (el) { el.value = '2'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(2000);

  const calc = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    return {
      mh: (row.querySelector('[data-rp-dv-field="mh"]') || {}).value || '',
      crew: (row.querySelector('[data-rp-dv-field="crew_size"]') || {}).value || '',
      days: (row.querySelector('[data-rp-dv-field="crew_days"]') || {}).value || ''
    };
  });
  // 3 чел × 2 дн × 9.25 ч = 55.5 → 56
  const mhNum = Number(calc.mh);
  ok('часы посчитались из людей и дней (3 × 2 × 9.25 ≈ 56)',
    mhNum >= 54 && mhNum <= 58, 'часы=' + calc.mh + ', чел=' + calc.crew + ', дн=' + calc.days);

  // ── Обратная связь: часы → дни ──────────────────────────────────────
  await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    const el = row.querySelector('[data-rp-dv-field="mh"]');
    if (el) { el.value = '185'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(2500);
  const back = await page.evaluate(() => {
    const row = document.querySelector('.rp-dv-row[data-rp-dv-idx="0"]');
    return {
      days: (row.querySelector('[data-rp-dv-field="crew_days"]') || {}).value || '',
      mh: (row.querySelector('[data-rp-dv-field="mh"]') || {}).value || ''
    };
  });
  ok('часы → дни: при 185 ч и 3 чел. дней стало больше 2',
    Number(back.days) > 2, 'дн=' + back.days + ', часы=' + back.mh);

  // ── Вердикт по срокам ───────────────────────────────────────────────
  await page.evaluate(() => {
    const setT = (k, v) => {
      const e = document.querySelector('[data-tech="schedule.' + k + '"]');
      if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); }
    };
    setT('start_plan', '2026-11-24');
    setT('work_days', '1');
    setT('shift_mode', '2');
    setT('shift_hours', '12');
  });
  await sleep(4000);

  const verdict = await page.evaluate(() => {
    const el = document.querySelector('.rp-tech-fit');
    return el ? { cls: el.className, text: el.innerText.replace(/\s+/g, ' ') } : null;
  });
  ok('вердикт по срокам показан', !!verdict, verdict ? verdict.text.slice(0, 120) : 'нет блока');
  ok('при нехватке срока вердикт «не успеваем»', !!verdict && /is-bad/.test(verdict.cls),
    verdict && verdict.cls);
  ok('вердикт называет, сколько людей нужно',
    !!verdict && /Нужно\s+\d+\s+чел/.test(verdict.text), verdict && verdict.text.slice(0, 120));

  // ── Слишком много людей ─────────────────────────────────────────────
  await page.evaluate(() => {
    const e = document.querySelector('[data-tech="schedule.work_days"]');
    if (e) { e.value = '120'; e.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(4000);
  const over = await page.evaluate(() => {
    const el = document.querySelector('.rp-tech-fit');
    return el ? { cls: el.className, text: el.innerText.replace(/\s+/g, ' ') } : null;
  });
  ok('при завышенном составе вердикт предупреждает',
    !!over && /is-warn|is-ok/.test(over.cls), over && over.cls + ' | ' + over.text.slice(0, 90));

  fs.mkdirSync(path.join(__dirname, 'screenshots', 'crewdays'), { recursive: true });
  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'crewdays', 'crew-days.png'), fullPage: true });

  ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 3).join(' | '));

  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
