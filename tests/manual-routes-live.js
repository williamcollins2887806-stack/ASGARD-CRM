'use strict';
/**
 * Живая проверка роутов ручного режима: norm-preview и ensure-tender.
 *
 * norm-preview: выбрал категорию+метод+объём → пришли часы и срок.
 * ensure-tender: заявка → тендер, идемпотентно, с названием работ.
 *
 * Запуск: node tests/manual-routes-live.js
 * Требует: приложение на :3005 с клоном БД.
 */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.CLONE_URL || 'http://127.0.0.1:3005';
const DB = process.env.ASGARD_DB_URL || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';
const root = path.join(__dirname, '..');
const SECRET = (() => {
  try {
    const env = fs.readFileSync(path.join(root, '.env'), 'utf8');
    const m = env.match(/^JWT_SECRET=(.+)$/m);
    return m ? m[1].trim() : 'asgard-jwt-secret-2026';
  } catch (_) { return 'asgard-jwt-secret-2026'; }
})();

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

async function api(method, url, body, token) {
  const o = { method, headers: { 'Content-Type': 'application/json' } };
  if (token) o.headers.Authorization = 'Bearer ' + token;
  if (body) o.body = JSON.stringify(body);
  const r = await fetch(BASE + url, o);
  const t = await r.text();
  let d = null; try { d = JSON.parse(t); } catch { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, data: d };
}

const pool = new Pool({ connectionString: DB });

(async () => {
  const u = (await pool.query(
    "SELECT id, login, name, role FROM users WHERE login='n.androsov'")).rows[0];
  const token = jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, pinVerified: true },
    SECRET, { expiresIn: '2h' });
  console.log('  РП: ' + u.login);

  // ── norm-preview ─────────────────────────────────────────────────────
  const start = await api('POST', '/api/tenders/2170/rp-review/start-quick',
    { phase: 'analysis' }, token);
  const uid = start.data && start.data.session_uid;
  ok('сессия анализа получена', !!uid, 'status ' + start.status);

  if (uid) {
    const np = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage/norm-preview', {
      category_code: 'vessels', method_code: 'clean',
      volume: 120, unit: 'м3', fouling: 'medium',
      name: 'Очистка ёмкости РВС-5000'
    }, token);
    ok('norm-preview отвечает', np.status === 200, 'status ' + np.status);
    ok('вернул часы', !!(np.data && np.data.ok && Number(np.data.mh) > 0),
      JSON.stringify(np.data).slice(0, 200));
    ok('вернул срок', !!(np.data && Number(np.data.days) >= 0),
      'days=' + (np.data && np.data.days));
    ok('указал источник', !!(np.data && np.data.source),
      np.data && np.data.source);

    // Без категории — понятная ошибка, а не 500.
    const bad = await api('POST', '/api/tkp-quick/sessions/' + uid + '/stage/norm-preview',
      { volume: 10, unit: 'м3' }, token);
    ok('без категории — 400 с объяснением',
      bad.status === 400 && /вид работ/i.test(String((bad.data || {}).error || '')),
      'status ' + bad.status + ' ' + JSON.stringify(bad.data).slice(0, 120));

    await pool.query('DELETE FROM tkp_quick_sessions WHERE session_uid = $1', [uid]);
  }

  // ── ensure-tender ────────────────────────────────────────────────────
  const card = (await pool.query(
    `SELECT c.id, c.entity_kind, c.entity_id, c.owner_user_id
       FROM personal_kanban_cards c
      WHERE c.entity_kind IN ('pre_tender','inbox_application')
        AND c.entity_id IS NOT NULL AND c.is_closed = false
      ORDER BY c.id DESC LIMIT 1`)).rows[0];
  if (!card) {
    console.log('  SKIP ensure-tender: подходящей карточки нет');
  } else {
    const et = await api('POST', '/api/personal-kanban/cards/' + card.id + '/ensure-tender', {}, token);
    ok('ensure-tender отвечает', et.status === 200,
      'status ' + et.status + ' ' + JSON.stringify(et.data).slice(0, 160));
    const tid = et.data && et.data.tender_id;
    ok('вернул tender_id', !!tid, 'tender_id=' + tid);
    if (tid) {
      const row = (await pool.query(
        'SELECT id, tender_title, customer_name FROM tenders WHERE id = $1', [tid])).rows[0];
      ok('тендер создан с названием работ',
        !!(row && String(row.tender_title || '').trim()),
        row && ('«' + String(row.tender_title).slice(0, 60) + '»'));
      // Идемпотентность: второй вызов не создаёт новый тендер.
      const et2 = await api('POST', '/api/personal-kanban/cards/' + card.id + '/ensure-tender', {}, token);
      ok('повторный вызов не создаёт второй тендер',
        et2.data && Number(et2.data.tender_id) === Number(tid),
        'было ' + tid + ', стало ' + (et2.data && et2.data.tender_id));
    }
  }

  await pool.end();
  console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
  process.exitCode = fails ? 1 : 0;
})().catch(async (e) => {
  console.error('FATAL ' + e.message);
  try { await pool.end(); } catch (_) {}
  process.exitCode = 1;
});
