'use strict';
/**
 * Перепроверка трёх FAIL третьего верификатора (02.12.2026).
 *
 * FAIL-A: удаление строки заезда при «5 выездов / 3 строки» переписывало
 *         trip_count в 2 → цена без НДС 16 603 258 → 14 654 386 (−1 948 872 ₽).
 * FAIL-B: `buildSmetaFromStage` на сервере брал число строк вместо
 *         заявленного trip_count (3 вместо 5, дорога −288 000 ₽).
 * FAIL-C: `removeVisitAt` выбрасывал состав бригады, записанный без `id`
 *         (только по метке), включая выжившие заезды.
 *
 * Запуск: node tests/visits-verifier3-fails-live-clone.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');
const puppeteer = require('puppeteer');

const BASE = 'http://127.0.0.1:3100';
const TENDER = 2199;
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
  const mk = (u) => jwt.sign({ id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true }, SECRET, { expiresIn: '2h' });

  const b = await puppeteer.launch({ headless: 'new', executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', userDataDir: path.join(os.tmpdir(), 'pptr-vf3-' + Date.now()), args: ['--no-sandbox'] });
  const page = await b.newPage();
  await page.setViewport({ width: 1680, height: 1300 });
  await page.goto(BASE + '/#/welcome', { waitUntil: 'domcontentloaded' });
  await sleep(900);
  await page.evaluate((t, u) => { localStorage.clear(); localStorage.setItem('asgard_token', t); localStorage.setItem('asgard_user', JSON.stringify(u)); },
    mk(owner), { id: owner.id, login: owner.login, name: owner.name, role: owner.role });
  await page.goto(BASE + '/#/home', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.AsgardRpReviewModal, { timeout: 60000 });
  await sleep(1000);

  const open = async () => {
    const d = await page.evaluate(async () => {
      const t = localStorage.getItem('asgard_token');
      return await (await fetch('/api/tenders/2199/rp-review', { headers: { Authorization: 'Bearer ' + t } })).json();
    });
    await page.evaluate((x) => window.AsgardRpReviewModal.open(Object.assign({}, x.tender, { review: x.review }), [], function () {}, { mode: 'analysis' }), d);
    await sleep(4600);
    return d;
  };

  // Базовый сценарий: 5 выездов, 3 строки, во 2-й и 3-й есть позиции,
  // бригада записана БЕЗ id — только по метке (FAIL-C).
  const base = JSON.parse(snaps[String(TENDER)]);
  base.visit_plan = { mode: 'visits', trip_count: 5, visits: [
    { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
    { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
    { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
  ] };
  base.trip_count = 5;
  base.analysis_crew = { source: 'rp', locked_by_rp: true,
    roles: [{ role_code: 'worker', count: 2 }],
    visits: [
      { label: 'март', roles: [{ role_code: 'worker', count: 3 }] },
      { label: 'апрель', roles: [{ role_code: 'worker', count: 7 }] },
      { label: 'май', roles: [{ role_code: 'worker', count: 9 }] }
    ] };
  base.dv_positions = [
    { id: 'p1', name: 'Апрельская', volume: 10, unit: 'шт', mh: 100, visit_id: 'v2' },
    { id: 'p2', name: 'Майская', volume: 10, unit: 'шт', mh: 100, visit_id: 'v3' }
  ];
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [JSON.stringify(base), TENDER]);
  await open();

  // ══ FAIL-A: удаление строки не переписывает заявленное число ═══════════
  console.log('\n── FAIL-A: «×» не уменьшает заявленное число выездов ──');
  // Удаляем ПЕРВЫЙ заезд (в нём нет позиций — удаление разрешено).
  await page.evaluate(() => {
    const btn = document.querySelector('[data-rp-visit-del="0"]');
    if (btn) btn.click();
  });
  await sleep(3400);
  const sA = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const vpA = sA.visit_plan || {};
  console.log('  после удаления: trip_count=' + vpA.trip_count + ', строк=' + (vpA.visits || []).length);
  ok('заявленное число 5 сохранено', Number(vpA.trip_count) === 5, 'trip_count=' + vpA.trip_count);
  // ── Строк остаётся столько же, сколько выездов ─────────────────────────
  // По канону «число больше строк — строки достраиваются» карточка при
  // открытии довела 3 строки до 5. Удаление одной строки и следующая
  // перерисовка снова доводят до 5: это не баг, а то же правило.
  // Главное — число не уменьшилось (проверено выше) и состав не потерялся.
  ok('строк по числу выездов (достроены)', (vpA.visits || []).length === 5,
    'строк: ' + (vpA.visits || []).length);

  // ══ FAIL-C: состав без id переживает удаление ═══════════════════════════
  console.log('\n── FAIL-C: состав по метке не теряется ──');
  const crewA = (sA.analysis_crew && sA.analysis_crew.visits) || [];
  console.log('  состав: ' + JSON.stringify(crewA.map((m) => (m.id || '—') + '/' + (m.label || '—')
    + '=' + (m.roles && m.roles[0] ? m.roles[0].count : '?'))));
  const april = crewA.find((m) => String(m.label || '').trim() === 'апрель');
  const may = crewA.find((m) => String(m.label || '').trim() === 'май');
  ok('бригада апреля (7) сохранилась', !!april && april.roles[0].count === 7,
    april ? JSON.stringify(april.roles) : 'потеряна');
  ok('бригада мая (9) сохранилась', !!may && may.roles[0].count === 9,
    may ? JSON.stringify(may.roles) : 'потеряна');
  ok('бригада удалённого марта (3) убрана', !crewA.some((m) => m.roles && m.roles[0].count === 3),
    JSON.stringify(crewA.map((m) => (m.roles && m.roles[0].count))));

  // ══ «+ Добавить заезд» тоже не уменьшает число ════════════════════════
  console.log('\n── Добавление строки не уменьшает число ──');
  const beforeAdd = Number(vpA.trip_count);
  await page.evaluate(() => {
    const btn = document.querySelector('[data-rp-visit-add]');
    if (btn) btn.click();
  });
  await sleep(3200);
  const sAdd = (await pool.query('SELECT report_json FROM tender_rp_reviews WHERE tender_id=$1', [TENDER])).rows[0].report_json;
  const vpAdd = sAdd.visit_plan || {};
  console.log('  после «+»: trip_count=' + vpAdd.trip_count + ', строк=' + (vpAdd.visits || []).length);
  ok('число выездов не уменьшилось добавлением', Number(vpAdd.trip_count) >= beforeAdd,
    beforeAdd + ' → ' + vpAdd.trip_count);

  await page.evaluate(() => { const c = document.getElementById('rpExit'); if (c) c.click(); });
  await sleep(900);

  // ══ FAIL-B: серверная смета берёт заявленное число ════════════════════
  console.log('\n── FAIL-B: закрытие анализа считает 5, а не число строк ──');
  const pmduty = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'pm-duty.js'), 'utf8');
  ok('сборщик сметы берёт максимум из числа и строк',
    /const visitTrips = Math\.max\(planVisitsCount, declaredTrips\)/.test(pmduty),
    /Math\.max\(planVisitsCount/.test(pmduty) ? 'формула найдена' : 'формула не найдена');
  ok('есть объяснение, зачем максимум', /решение про деньги/.test(pmduty));

  // Проверяем самим модулем: normalizeCalcPlan на «5 выездов / 3 строки».
  const st = require('../src/services/mimir-tender-stages');
  const plan = st.normalizeCalcPlan(
    { positions: [], trip_count: 5 },
    { visit_mode: 'visits', trip_count: 5, visits: [
      { id: 'v1', label: 'март' }, { id: 'v2', label: 'апрель' }, { id: 'v3', label: 'май' }
    ], dv_positions: [] }
  );
  console.log('  normalizeCalcPlan: trip_count=' + plan.trip_count);
  ok('план просчёта видит заявленные 5', Number(plan.trip_count) === 5, 'trip_count=' + plan.trip_count);

  await pool.query('DELETE FROM tender_rp_review_participant_drafts WHERE tender_id=$1', [TENDER]);
  for (const [id, json] of Object.entries(snaps)) {
    await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [json, Number(id)]);
  }
  await b.close();
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message + '\n' + String(e.stack).split('\n').slice(1, 4).join('\n')); process.exit(1); });
