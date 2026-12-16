'use strict';
/**
 * Сохранение правок карточки под ДЕЖУРНЫМ РП.
 *
 * Жалоба: «внёс позицию, а бригада и сроки пустые». Часть причины —
 * PUT отбивался 403, когда анализ закрыт, а просчёт никому не закреплён
 * (D-172). Дежурный должен закрепить карточку за собой и сохранить.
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
const ok = (n, c, e) => {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
};

(async () => {
  const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live' });

  // Делаем n.androsov дежурным на сегодня — как в реальной смене.
  const pm = (await pool.query("SELECT id,login,name,role FROM users WHERE login='n.androsov'")).rows[0];
  await pool.query('DELETE FROM pm_duty_roster WHERE CURRENT_DATE BETWEEN period_start AND period_end');
  await pool.query(
    `INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id, created_at)
     VALUES ($1, CURRENT_DATE, CURRENT_DATE, 1, NOW())`, [pm.id]);
  // Осиротевший просчёт: анализ закрыт, владелец не назначен.
  // `analysis_finalized_at` обязателен: `ensureCalcOwner` закрепляет просчёт
  // только в фазе calc (после закрытия анализа). Без этого тест проверял
  // несуществующий сценарий и падал на исправном коде (21.11.2026).
  await pool.query('UPDATE tenders SET calculator_user_id=NULL WHERE id=$1', [TENDER]);
  await pool.query('UPDATE tender_rp_reviews SET calculator_user_id=NULL, analysis_finalized_at=NOW() WHERE tender_id=$1', [TENDER]);
  const rv = (await pool.query('SELECT id FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE id=$2',
    [JSON.stringify({ dv_positions: [] }), rv.id]);

  const tok = jwt.sign({ id: pm.id, login: pm.login, name: pm.name, role: pm.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });

  const b = await puppeteer.launch({ headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    userDataDir: path.join(require('os').tmpdir(), 'pptr-save-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1600, height: 1200 });
  const saves = [];
  page.on('response', async (r) => {
    if (/rp-review$/.test(r.url()) && r.request().method() === 'PUT') {
      saves.push(r.status());
    }
  });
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

  // РП добавляет строку и выбирает норму.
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
  await sleep(6000);

  // Правит сроки — по ним строится график.
  await page.evaluate(() => {
    const setT = (k, v) => { const e = document.querySelector('[data-tech="schedule.' + k + '"]'); if (e) { e.value = v; e.dispatchEvent(new Event('change', { bubbles: true })); } };
    setT('start_plan', '2026-11-23');
    setT('work_days', '10');
  });
  await sleep(5000);

  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const tenderAfter = (await pool.query('SELECT calculator_user_id FROM tenders WHERE id=$1', [TENDER])).rows[0];

  console.log('  статусы PUT:', saves.join(', ') || 'нет');
  ok('сохранение прошло без 403', saves.includes(200), saves.join(','));
  ok('позиция сохранилась в БД',
    Array.isArray(saved.dv_positions) && saved.dv_positions.length > 0,
    'позиций: ' + ((saved.dv_positions || []).length));
  ok('часы по норме сохранились',
    Number((saved.dv_positions || [])[0] && (saved.dv_positions || [])[0].mh) > 0,
    'часы: ' + ((saved.dv_positions || [])[0] || {}).mh);
  const sch = (saved.tech_json && saved.tech_json.schedule) || {};
  ok('«Дата начала» сохранилась', !!sch.start_plan, JSON.stringify(sch));
  ok('«Рабочих дней» сохранились', Number(sch.work_days) > 0, 'дней=' + sch.work_days);
  ok('бригада сохранилась', !!saved.analysis_crew
    && Array.isArray(saved.analysis_crew.roles) && saved.analysis_crew.roles.length > 0,
    'ролей: ' + ((saved.analysis_crew && saved.analysis_crew.roles) || []).length);
  ok('просчёт закрепился за дежурным', Number(tenderAfter.calculator_user_id) === pm.id,
    'calculator_user_id=' + tenderAfter.calculator_user_id);

  // График строится по сохранённым срокам.
  const visit = await page.evaluate(() => {
    const v = document.querySelector('[data-rp-visit-root]');
    return { text: v ? v.innerText.replace(/\n+/g, ' | ') : 'нет', auto: !!document.querySelector('.rp-visit-plan__auto') };
  });
  ok('график показывает период работ', visit.auto, visit.text.slice(0, 120));

  await page.screenshot({ path: path.join(__dirname, 'screenshots', 'p5', 'saved-state.png') });
  await b.close(); await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
