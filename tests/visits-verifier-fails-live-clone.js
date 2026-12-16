'use strict';
/**
 * Перепроверка трёх FAIL верификатора на клоне прод-базы.
 *
 * FAIL 1: удаление заезда съезжало привязками (позиции/бригада на чужой заезд).
 * FAIL 2: на #2215 обычное сохранение резало trip_count 5 → 3 (−1,69 млн ₽).
 * FAIL 3: снятые даты-цитаты 2021/2022 всё равно уходили в просчёт (+4,06 млн ₽).
 *
 * Запуск: node tests/visits-verifier-fails-live-clone.js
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

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-vf-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(1000);
  await page.evaluate((t, u) => { localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(u)); }, token,
    { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!(window.AsgardRpReviewModal && window.AsgardSmeta), { timeout: 60000 });
  await sleep(1000);

  const open = async (rj, tenderId) => {
    await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
    await sleep(700);
    // Кладём подготовленный отчёт В БАЗУ: карточка читает состояние оттуда,
    // а не из подсунутого объекта. Иначе тест правит одну модель, сохраняет
    // другую и проверяет третью.
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
      [JSON.stringify(rj), tenderId || 2199]);
    const d = await page.evaluate(async (tid) => {
      const t = localStorage.getItem('asgard_token');
      return await (await fetch('/api/tenders/' + tid + '/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    }, tenderId || 2199);
    await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4400);
  };

  // ══ FAIL 1: удаление заезда ════════════════════════════════════════════
  console.log('\n── FAIL 1: удаление заезда не съезжает привязками ──');
  const base1 = JSON.parse(snaps['2199']);
  base1.visit_plan = { mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
      { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
      { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
    ] };
  base1.trip_count = 3;
  base1.analysis_crew = { source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', count: 1 }],
    visits: [
      { id: 'v1', label: 'март', roles: [{ role_code: 'worker', count: 1 }] },
      { id: 'v2', label: 'апрель', roles: [{ role_code: 'worker', count: 7 }] },
      { id: 'v3', label: 'май', roles: [{ role_code: 'worker', count: 9 }] }
    ] };
  // Позиции: апрель и май заняты, март — нет (его и будем удалять).
  base1.dv_positions = [
    { id: 'p1', name: 'Апрельская работа', volume: 10, unit: 'шт', mh: 100, visit_id: 'v2' },
    { id: 'p2', name: 'Майская работа', volume: 10, unit: 'шт', mh: 100, visit_id: 'v3' }
  ];
  await open(base1);

  const before1 = await page.evaluate(() => document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length);
  ok('три заезда до удаления', before1 === 3, String(before1));
  await page.evaluate(() => {
    const btn = document.querySelector('[data-rp-visit-del="0"]');
    if (btn) btn.click();
  });
  await sleep(3200);
  const after1 = await page.evaluate(() => ({
    rows: document.querySelectorAll('[data-rp-visit-root] [data-rp-visit-idx]').length,
    labels: Array.from(document.querySelectorAll('.rp-visit-row__name')).map((e) => e.value || e.textContent),
    crew: Array.from(document.querySelectorAll('.rp-visit-row__crew')).map((e) => e.textContent.trim())
  }));
  ok('после удаления 2 заезда', after1.rows === 2, String(after1.rows));
  ok('апрель унёс СВОЮ бригаду (7), а не мартовскую', /7/.test(after1.crew.join(' ')),
    JSON.stringify(after1.crew));

  const saved1 = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2199')).rows[0].report_json;
  const vv = (saved1.visit_plan && saved1.visit_plan.visits) || [];
  const cc = (saved1.analysis_crew && saved1.analysis_crew.visits) || [];
  console.log('  в базе: ' + JSON.stringify(vv.map((v) => v.id + '=' + v.label))
    + ' | бригада ' + JSON.stringify(cc.map((m) => m.id + '=' + (m.roles ? m.roles[0].count : '?'))));
  const p1 = (saved1.dv_positions || []).find((p) => p.id === 'p1');
  ok('позиция апреля осталась в апреле', p1 && p1.visit_id === 'v1',
    p1 ? p1.visit_id : 'нет позиции');
  const aprilCrew = cc.find((m) => m.id === 'v1');
  ok('бригада апреля = 7 слесарей', aprilCrew && aprilCrew.roles && aprilCrew.roles[0].count === 7,
    JSON.stringify(aprilCrew && aprilCrew.roles));

  // ══ FAIL 2: #2215 не теряет число выездов ══════════════════════════════
  console.log('\n── FAIL 2: trip_count не уменьшается при сохранении ──');
  const base2 = JSON.parse(snaps['2215']);
  base2.visit_plan = { mode: 'visits', trip_count: 5, visits: [
    { id: 'v1', label: 'старт 1', period_start: null, period_end: null },
    { id: 'v2', label: 'старт 2', period_start: null, period_end: null },
    { id: 'v3', label: 'старт 3', period_start: null, period_end: null }
  ] };
  base2.trip_count = 5;
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
    [JSON.stringify(base2), 2215]);
  const d2 = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2215/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d2);
  await sleep(4600);
  // Обычное сохранение: правим «Рабочих дней».
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.work_days"]');
    if (el) { el.value = '7'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3600);
  const saved2 = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2215')).rows[0].report_json;
  const t2 = saved2.visit_plan || {};
  console.log('  после сохранения: trip_count=' + t2.trip_count + ', строк=' + (t2.visits || []).length);
  ok('число выездов 5 не уменьшилось', Number(t2.trip_count) === 5, 'trip_count=' + t2.trip_count);
  ok('строк стало 5 (достроены до заявленного числа)', (t2.visits || []).length === 5,
    'строк: ' + (t2.visits || []).length);

  // ══ FAIL 3: снятые даты не уходят в просчёт ═══════════════════════════
  console.log('\n── FAIL 3: даты-цитаты не уходят в смету ──');
  const base3 = JSON.parse(snaps['2199']);
  base3.schedule = { start_plan: '2027-03-01' };
  base3.tech_json = Object.assign({}, base3.tech_json || {}, { schedule: { start_plan: '2027-03-01', trip_count: 3 } });
  base3.visit_plan = { mode: 'visits', trip_count: 3, confirmed_by: 'rp', unconfirmed: false, source: 'rp',
    visits: [
      { id: 'v1', label: 'август 2021', period_start: '2021-08-01', period_end: '2021-08-31' },
      { id: 'v2', label: 'июль 2022', period_start: '2022-07-01', period_end: '2022-07-31' },
      { id: 'v3', label: 'ноябрь 2022', period_start: '2022-11-01', period_end: '2022-11-30' }
    ] };
  base3.trip_count = 3;
  base3.analysis_crew = { source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', count: 3 }],
    visits: [
      { id: 'v1', label: 'август 2021', roles: [{ role_code: 'worker', count: 3 }] },
      { id: 'v2', label: 'июль 2022', roles: [{ role_code: 'worker', count: 3 }] },
      { id: 'v3', label: 'ноябрь 2022', roles: [{ role_code: 'worker', count: 3 }] }
    ] };
  await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2',
    [JSON.stringify(base3), 2199]);
  const d3 = await page.evaluate(async () => {
    const t = localStorage.getItem('asgard_token');
    return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
  });
  await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d3);
  await sleep(4600);
  // Обычное сохранение, чтобы чистка дат уехала в модель.
  await page.evaluate(() => {
    const el = document.querySelector('[data-tech="schedule.work_days"]');
    if (el) { el.value = '6'; el.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await sleep(3600);
  const saved3 = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2199')).rows[0].report_json;
  const vv3 = (saved3.visit_plan && saved3.visit_plan.visits) || [];
  console.log('  даты в базе: ' + JSON.stringify(vv3.map((v) => ({ id: v.id, s: v.period_start, was: v.dropped_period }))));
  ok('даты-цитаты сняты в МОДЕЛИ, а не только на экране',
    vv3.every((v) => !v.period_start), JSON.stringify(vv3.map((v) => v.period_start)));
  ok('что было — сохранено для подсказки', vv3.every((v) => !!v.dropped_period),
    JSON.stringify(vv3.map((v) => v.dropped_period)));
  ok('строки заездов не исчезли', vv3.length === 3, 'строк: ' + vv3.length);

  // ── Уборка ────────────────────────────────────────────────────────────
  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json = $1::jsonb WHERE tender_id = $2', [json, Number(id)]);
  }
  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id IN (2199,2215)');
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL', e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
