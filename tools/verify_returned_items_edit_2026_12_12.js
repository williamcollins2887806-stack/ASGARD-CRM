'use strict';
/**
 * D-562 (12.12.2026): правка позиций ВОЗВРАЩЁННОГО счёта.
 *
 * Заказчик: «без комментариев не должно быть… инициатор должен видеть
 * отозванные счета с комментарием» + «проверь, все ли могут менять позиции».
 * Значит инициатор должен иметь возможность ПОЧИНИТЬ возвращённый счёт по
 * замечанию. Проверяем на клоне:
 *
 *   1) инициатор может править позиции своего возвращённого (rejected/rework);
 *   2) причина возврата при этом НЕ стирается;
 *   3) статус остаётся возвращённым (счёт не «телепортируется» в согласование);
 *   4) negative control: чужой возвращённый инициатору недоступен (403);
 *   5) negative control: через правку позиций НЕЛЬЗЯ подменить сумму счёта.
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
    process.env.JWT_SECRET || 'asgard-jwt-secret-2026',
    { expiresIn: '15m' }
  );
}
async function call(method, pathname, user, body) {
  const r = await fetch(BASE + pathname, {
    method,
    headers: { Authorization: 'Bearer ' + tokenFor(user), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch (_) { j = null; }
  return { status: r.status, body: j, raw: text.slice(0, 300) };
}

(async () => {
  // Возвращённые с причиной и владельцем-пользователем раздела.
  const inv = (await pool.query(
    `SELECT pi.id, pi.created_by, pi.status, pi.payment_status, pi.amount,
            pi.dir_comment, pi.payment_comment,
            COALESCE(NULLIF(btrim(pi.dir_comment),''), NULLIF(btrim(pi.payment_comment),'')) AS reason,
            pi.line_items_json
       FROM payment_invoices pi
       JOIN users u ON u.id = pi.created_by
      WHERE (pi.status IN ('rejected','rework') OR pi.payment_status = 'rework')
        AND COALESCE(NULLIF(btrim(pi.dir_comment),''), NULLIF(btrim(pi.payment_comment),'')) IS NOT NULL
        AND u.role NOT IN ('FIELD_WORKER','BOT')
      ORDER BY pi.id DESC LIMIT 4`)).rows;
  if (!inv.length) { console.log('Нет возвращённых с причиной'); await pool.end(); process.exit(2); }

  for (const x of inv) {
    const owner = (await pool.query(
      'SELECT id, login, name, role, email FROM users WHERE id=$1', [x.created_by])).rows[0];
    const before = Array.isArray(x.line_items_json) ? x.line_items_json : [];
    console.log(`=== #${x.id} (${x.status}/${x.payment_status || '-'}) владелец ${owner.role} — ${owner.name} ===`);
    console.log(`  причина: «${String(x.reason).slice(0, 60)}»`);

    const lines = [{ name: 'Позиция после замечания', qty: 3, price: 100, sum: 300, unit: 'шт' }];
    const r = await call('PATCH', `/api/payment-invoices/${x.id}`, owner, { line_items_json: lines });
    ok(`#${x.id}: правка позиций возвращённого → 200`, r.status === 200, `${r.status} ${r.status !== 200 ? r.raw : ''}`);

    const after = (await pool.query(
      `SELECT status, payment_status, amount, dir_comment, payment_comment, line_items_json
         FROM payment_invoices WHERE id=$1`, [x.id])).rows[0];
    ok(`#${x.id}: позиции записались`, (after.line_items_json || []).length === 1
      && (after.line_items_json || [])[0]?.name === 'Позиция после замечания',
    `позиций ${(after.line_items_json || []).length}`);
    ok(`#${x.id}: причина возврата сохранилась`,
      String(after.dir_comment || '') === String(x.dir_comment || '')
      && String(after.payment_comment || '') === String(x.payment_comment || ''),
    `dir_comment «${String(after.dir_comment || '').slice(0, 30)}»`);
    ok(`#${x.id}: статус остался возвращённым`,
      after.status === x.status && String(after.payment_status || '') === String(x.payment_status || ''),
    `${after.status}/${after.payment_status || '-'}`);
    ok(`#${x.id}: сумма счёта не подменилась`, Number(after.amount) === Number(x.amount),
      `${after.amount} было ${x.amount}`);

    // Negative control: через правку позиций сумму не протащить.
    const hack = await call('PATCH', `/api/payment-invoices/${x.id}`, owner, {
      line_items_json: lines, amount: 1,
    });
    const afterHack = (await pool.query(
      'SELECT amount FROM payment_invoices WHERE id=$1', [x.id])).rows[0];
    ok(`#${x.id}: сумма не подменяется через PATCH позиций`,
      Number(afterHack.amount) === Number(x.amount),
    `amount=${afterHack.amount} (PATCH дал ${hack.status})`);

    // Negative control: чужой не правит.
    const stranger = (await pool.query(
      `SELECT id, login, name, role, email FROM users
        WHERE id <> $1 AND role IN ('PM','TO','OFFICE_MANAGER','WAREHOUSE')
        ORDER BY id LIMIT 1`, [x.created_by])).rows[0];
    if (stranger) {
      const rr = await call('PATCH', `/api/payment-invoices/${x.id}`, stranger, { line_items_json: lines });
      ok(`#${x.id}: чужой (${stranger.role}) не правит → 403`, rr.status === 403, String(rr.status));
    }

    // Вернуть как было — клон не должен накапливать мусор.
    await pool.query(
      `UPDATE payment_invoices SET line_items_json=$2::jsonb WHERE id=$1`,
      [x.id, JSON.stringify(before)]
    );
    console.log('');
  }

  console.log('──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: ПРАВКА ВОЗВРАЩЁННЫХ ОК' : '  ИТОГ: ЕСТЬ ПРОВАЛЫ');
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('ПАДЕНИЕ:', e.message, e.stack);
  try { await pool.end(); } catch (_) { /* */ }
  process.exit(2);
});
