'use strict';
/**
 * Прямая проверка: run_calc → make_excel(kind=smeta) → файл.
 * Если смета собирается при явном расчёте, значит проблема только в том,
 * что модель не доводит цепочку до run_calc.
 */
require('dotenv').config();
const { Pool } = require('pg');
const tools = require('../src/services/mimir-agent-tools');
const art = require('../src/services/mimir-artifacts');

const db = new Pool({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, max: 2
});

const call = async (user, name, args, label) => {
  let out = '';
  try { out = String(await tools.executeTool(db, user, name, args, {})); }
  catch (e) { out = 'не удалось: ' + e.message; }
  console.log('--- ' + label + ' ---');
  console.log(out.slice(0, 320));
  return out;
};

(async () => {
  const user = (await db.query(
    `SELECT id, role FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN')
      AND is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const uid = process.argv[2] || '1364e0fb-c492-4f5c-b209-672a408992b2';

  console.log('=== 1. edit_plan (создать план просчёта) ===');
  const plan = await call(user, 'edit_plan',
    { session_uid: uid, patch: { max_crews: 1, period_days: 30, shifts_per_day: 1 } }, 'план');

  console.log('\n=== 2. run_calc ===');
  const calc = await call(user, 'run_calc', { session_uid: uid }, 'расчёт');

  console.log('\n=== 3. make_excel kind=smeta ===');
  const xls = await call(user, 'make_excel',
    { session_uid: uid, kind: 'smeta' }, 'смета в Excel');

  console.log('\n=== 4. артефакты ===');
  const list = art.extractArtifacts('make_excel', xls);
  console.log('карточек: ' + list.length);
  for (const a of list) console.log('  ' + a.name + ' → ' + String(a.url).slice(0, 70));

  console.log('\n=== 4. что легло в сессию ===');
  const st = (await db.query(
    'SELECT stage_state->\'calc\' AS calc, length(COALESCE(stage_state->>\'calc\',\'\')) AS len '
    + 'FROM tkp_quick_sessions WHERE session_uid = $1', [uid])).rows[0];
  console.log('calc:', JSON.stringify(st && st.calc).slice(0, 200));

  await db.end();
  process.exit(list.length ? 0 : 1);
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
