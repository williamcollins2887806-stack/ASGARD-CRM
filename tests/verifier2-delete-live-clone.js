'use strict';
/**
 * НЕЗАВИСИМАЯ живая проверка: удаление строки заезда при расхождении
 * «заявлено 5 выездов, строк 3».
 *
 * Правило правки (FAIL 2): число выездов не уменьшается никогда.
 * Проверяем глазами пользователя: открыли карточку (#2215-подобную),
 * нажали «×» на одной строке, дождались автосохранения, прочитали БД.
 *
 * Запуск: node tests/verifier2-delete-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const token = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true }, SECRET, { expiresIn: '2h' });

  // #2215-подобная карточка: заявлено 5, строк 3, подтверждения РП нет.
  const base = JSON.parse(snaps['2215']);
  base.schedule = { start_plan: '2027-03-01' };
  base.tech_json = Object.assign({}, base.tech_json || {}, {
    schedule: { start_plan: '2027-03-01', work_days: 60, trip_count: 5, shift_mode: 1, shift_hours: 12 },
    crew: [{ role_code: 'worker', role: 'Слесарь', count: 2 }]
  });
  base.visit_plan = {
    mode: 'visits', trip_count: 5, unconfirmed: true, source: 'ds',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ]
  };
  base.trip_count = 5;
  base.analysis_crew = {
    source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }],
    visits: [
      { id: 'v1', label: 'март', roles: [{ role_code: 'worker', role: 'Слесарь', count: 2 }] },
      { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', role: 'Слесарь', count: 5 }] },
      { id: 'v3', label: 'май', roles: [{ role_code: 'worker', role: 'Слесарь', count: 9 }] }
    ]
  };
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = 2215', [JSON.stringify(base)]);
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = 2215');

  const userDataDir = path.join(os.tmpdir(), 'pptr-vf2d-' + Date.now());
  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir, args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1200);
  await page.evaluate((t, u) => {
    Object.keys(localStorage).forEach((k) => { if (/rp[_-]?(review|stash|draft)/i.test(k)) localStorage.removeItem(k); });
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
  }, token, { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.AsgardRpReviewModal && window.AsgardSmeta), { timeout: 60000 });
  await sleep(1200);

  const d = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2215/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
  await sleep(4500);

  const before = await page.evaluate(() => ({
    rows: document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length,
    header: (document.querySelector('.rp-visit-plan__head') || {}).innerText || ''
  }));
  console.log('  до удаления: строк ' + before.rows + ', шапка: ' + before.header.replace(/\s+/g, ' ').slice(0, 120));

  // Удаляем СРЕДНЮЮ строку (апрель) — она без позиций в розыгрыше ниже.
  const clicked = await page.evaluate(() => {
    const btn = document.querySelector('[data-rp-visit-del="1"]');
    if (!btn) return false;
    btn.click();
    return true;
  });
  ok('1 кнопка удаления средней строки найдена', clicked === true, String(clicked));
  await sleep(3600);

  const after = await page.evaluate(() => ({
    rows: document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length,
    header: (document.querySelector('.rp-visit-plan__head') || {}).innerText || ''
  }));
  console.log('  после удаления: строк ' + after.rows + ', шапка: ' + after.header.replace(/\s+/g, ' ').slice(0, 120));
  ok('2 строк стало 2', after.rows === 2, String(after.rows));

  const saved = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2215')).rows[0].report_json;
  const tc = Number(saved.visit_plan && saved.visit_plan.trip_count);
  const rows = (saved.visit_plan && saved.visit_plan.visits) || [];
  console.log('  БД: trip_count=' + tc + ', строк=' + rows.length
    + ', метки=' + JSON.stringify(rows.map((v) => v.label)));
  ok('3 число выездов в БД не уменьшилось (было 5, удалили 1 → должно быть ≥4)', tc >= 4,
    'trip_count=' + tc + ' (было 5)');
  ok('4 нет пустых заездов, подставленных вместо удалённого', rows.length === 2,
    'строк=' + rows.length);

  const crew = (saved.analysis_crew && saved.analysis_crew.visits) || [];
  console.log('  состав: ' + JSON.stringify(crew.map((m) => m.id + '=' + (m.roles ? m.roles[0].count : '?'))));
  ok('5 состав апрельского заезда (5) удалён вместе с заездом',
    !crew.some((m) => m.roles && m.roles[0].count === 5), JSON.stringify(crew));
  ok('6 состав мартовского заезда (2) сохранился',
    crew.some((m) => m.roles && m.roles[0].count === 2), JSON.stringify(crew));
  ok('7 состав майского заезда (9) сохранился',
    crew.some((m) => m.roles && m.roles[0].count === 9), JSON.stringify(crew));

  const jsErrs = errs.filter((e) => !/favicon|manifest|sw\.js|net::ERR_|401|Failed to load resource/i.test(e));
  ok('8 нет JS-ошибок', jsErrs.length === 0, jsErrs.slice(0, 2).join(' | '));

  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id = 2215');
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
