'use strict';
/**
 * D-560 (12.12.2026): живая проверка мобильного фильтра «Возвращены».
 *
 * Заказчик: «нет на телефоне отдельного фильтра по возвращённым, и не видно
 * комментариев». Чип в JSX — это ещё не работа: проверяем, что серверный
 * ответ `/api/my-requests` несёт `stage.code`/`return_reason`, а реестр
 * `/api/payment-invoices/returned` отдаёт ровно то, что покажет чип.
 *
 * Дополнительно: у инициатора НЕ должно быть чужих возвращённых, у директора —
 * должны быть все. Это и есть «видит инициатор + видят директора».
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const pool = new Pool({ connectionString: process.env.VERIFY_DATABASE_URL });
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); }
};
function tokenFor(u) {
  return jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
    process.env.JWT_SECRET || 'asgard-jwt-secret-2026', { expiresIn: '10m' });
}
async function api(pathname, user) {
  const r = await fetch(BASE + pathname, { headers: { Authorization: 'Bearer ' + tokenFor(user) } });
  const t = await r.text();
  let j = null; try { j = JSON.parse(t); } catch (_) { j = null; }
  return { status: r.status, body: j };
}

(async () => {
  const dir = (await pool.query(
    `SELECT id, login, name, role, email FROM users
      WHERE role='DIRECTOR_GEN' AND is_active IS NOT FALSE ORDER BY id LIMIT 1`)).rows[0];
  const owner = (await pool.query(
    `SELECT DISTINCT u.id, u.login, u.name, u.role, u.email
       FROM payment_invoices pi JOIN users u ON u.id = pi.created_by
      WHERE (pi.status IN ('rejected','rework') OR pi.payment_status='rework')
        AND u.role = 'OFFICE_MANAGER'
      LIMIT 1`)).rows[0];
  if (!dir || !owner) { console.log('Нет директора или инициатора — пропуск'); await pool.end(); process.exit(2); }

  // Ожидаемые наборы из БД (истина).
  const dirExpected = (await pool.query(
    `SELECT count(*)::int n FROM payment_invoices
      WHERE status IN ('rejected','rework') OR payment_status='rework'`)).rows[0].n;
  const ownerExpected = (await pool.query(
    `SELECT id FROM payment_invoices
      WHERE created_by=$1 AND (status IN ('rejected','rework') OR payment_status='rework')
      ORDER BY id`, [owner.id])).rows.map((r) => Number(r.id));

  console.log(`Директор: ${dir.name}; инициатор: ${owner.role} ${owner.name}`);
  console.log(`Возвращённых по БД: всего ${dirExpected}, у инициатора ${ownerExpected.length}\n`);

  console.log('=== Реестр директора ===');
  const rd = await api('/api/payment-invoices/returned', dir);
  ok('200', rd.status === 200, String(rd.status));
  const rdItems = (rd.body && rd.body.items) || [];
  ok(`реестр покрывает всех возвращённых (${rdExpectedLen(rdItems)} из ${dirExpected})`,
    rdItems.length === dirExpected, `${rdItems.length}`);
  ok('каждая строка — возвращённая',
    rdItems.every((i) => ['rejected', 'rework'].includes(i.stage && i.stage.code)));

  console.log('\n=== Реестр инициатора ===');
  const ro = await api('/api/payment-invoices/returned', owner);
  ok('200', ro.status === 200, String(ro.status));
  const roItems = (ro.body && ro.body.items) || [];
  const roIds = roItems.map((i) => Number(i.id));
  ok('инициатор видит ровно свои возвращённые',
    roIds.length === ownerExpected.length && ownerExpected.every((x) => roIds.includes(x)),
    `БД [${ownerExpected.join(',')}] / API [${roIds.join(',')}]`);
  ok('инициатор не видит чужих', roItems.every((i) => Number(i.created_by) === Number(owner.id)));
  ok('у инициатора причина в каждой строке, где она была',
    roItems.every((i) => i.return_reason || i.return_reason_missing),
    `с причиной ${roItems.filter((i) => i.return_reason).length}, старых ${roItems.filter((i) => i.return_reason_missing).length}`);

  console.log('\n=== /my-requests (что читает мобилка) ===');
  const mr = await api('/api/my-requests', owner);
  ok('200', mr.status === 200, String(mr.status));
  const mrItems = (mr.body && mr.body.invoices && mr.body.invoices.items) || [];
  const returnedInList = mrItems.filter((i) => ['rejected', 'rework'].includes(i.stage && i.stage.code));
  ok('в /my-requests возвращённые помечены этапом rejected/rework',
    returnedInList.length === ownerExpected.length,
    `${returnedInList.length} из ${ownerExpected.length}`);
  ok('у них есть return_reason или пометка «старый возврат»',
    returnedInList.every((i) => i.return_reason || i.return_reason_missing));

  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: МОБИЛЬНЫЙ РЕЕСТР ОК' : '  ИТОГ: ЕСТЬ ПРОВАЛЫ');
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('ПАДЕНИЕ:', e.message);
  try { await pool.end(); } catch (_) { /* */ }
  process.exit(2);
});

function rdExpectedLen(arr) { return arr.length; }
