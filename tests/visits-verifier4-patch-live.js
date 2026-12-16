'use strict';
/**
 * Живая перепроверка FAIL 1 (02.12.2026): кнопка «×» в Мимире идёт через
 * `POST /stage/patch` только с `{visits}` — заявленное число выездов не
 * должно уменьшаться.
 *
 * Запуск: node tests/visits-verifier4-patch-live.js
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = 'http://127.0.0.1:3100';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').match(/^JWT_SECRET=(.+)$/m) || [])[1].trim();
const TENDER = 2199;

let pass = 0; let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const pool = new Pool({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  const owner = (await pool.query('SELECT id, login, name, role FROM users WHERE id = 3474')).rows[0];
  const tok = jwt.sign({ id: owner.id, login: owner.login, name: owner.name, role: owner.role, pinVerified: true },
    SECRET, { expiresIn: '1h' });
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok };

  // ── Карточка: 5 заявленных выездов, 3 строки ─────────────────────────
  const snaps = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'visits-clone-baseline.json'), 'utf8'));
  const base = JSON.parse(snaps[String(TENDER)]);
  base.visit_plan = { mode: 'visits', trip_count: 5, visits: [
    { id: 'v1', label: 'март', period_start: '2027-03-01', period_end: '2027-03-20' },
    { id: 'v2', label: 'апрель', period_start: '2027-04-01', period_end: '2027-04-20' },
    { id: 'v3', label: 'май', period_start: '2027-05-01', period_end: '2027-05-20' }
  ] };
  base.trip_count = 5;
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [JSON.stringify(base), TENDER]);

  // ── Создаём сессию анализа этого тендера (как карточка) ──────────────
  const sq = await fetch(BASE + '/api/tenders/' + TENDER + '/rp-review/start-quick', {
    method: 'POST', headers: H, body: JSON.stringify({ phase: 'analysis' })
  });
  const sqd = await sq.json();
  const uid = sqd && sqd.session_uid;
  ok('сессия анализа получена', !!uid, uid ? 'uid ' + String(uid).slice(0, 8) + '…' : 'нет');
  if (!uid) { await pool.end(); return; }

  // Кладём в состояние сессии visit_plan с 5 выездами.
  const put = await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage/patch', {
    method: 'POST', headers: H,
    body: JSON.stringify({ visit_plan: { trip_count: 5, visits: base.visit_plan.visits } })
  });
  ok('исходное состояние записано', put.status === 200, 'status ' + put.status);

  const before = await (await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage', { headers: H })).json();
  const beforeTrips = Number(before.state && before.state.visit_plan && before.state.visit_plan.trip_count) || 0;
  console.log('  ДО: trip_count=' + beforeTrips + ', строк=' + ((before.state.visit_plan.visits || []).length));

  // ── Ровно то, что делает кнопка «×»: splice + отправка ТОЛЬКО visits ──
  const twoRows = base.visit_plan.visits.slice(0, 2);
  const patch = await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage/patch', {
    method: 'POST', headers: H,
    body: JSON.stringify({ visits: twoRows })
  });
  ok('patch «×» прошёл', patch.status === 200, 'status ' + patch.status);

  const after = await (await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid) + '/stage', { headers: H })).json();
  const afterTrips = Number(after.state && after.state.visit_plan && after.state.visit_plan.trip_count) || 0;
  const afterRows = (after.state.visit_plan.visits || []).length;
  console.log('  ПОСЛЕ: trip_count=' + afterTrips + ', строк=' + afterRows);

  ok('заявленные 5 выездов сохранены', afterTrips === 5, 'trip_count=' + afterTrips);
  ok('строк стало 2 (удаление сработало)', afterRows === 2, 'строк: ' + afterRows);

  // Уборка: восстанавливаем карточку и закрываем сессию.
  await pool.query('UPDATE tender_rp_reviews SET report_json=$1::jsonb WHERE tender_id=$2', [snaps[String(TENDER)], TENDER]);
  await pool.query("DELETE FROM tender_rp_review_participant_drafts WHERE tender_id=$1", [TENDER]);
  await fetch(BASE + '/api/tkp-quick/sessions/' + encodeURIComponent(uid), { method: 'DELETE', headers: H }).catch(() => {});
  await pool.end();
  console.log('\n' + (fail ? 'FAIL' : 'OK') + ': ' + pass + ' проверок, провалов ' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
