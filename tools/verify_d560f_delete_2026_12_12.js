'use strict';
/**
 * D-560f: удаление возвращённого счёта.
 *
 * FAIL 2 аудита: счета, возвращённые бухгалтерией (`status='pending_payment'` +
 * `payment_status='rework'`), нельзя было удалить — 409, хотя интерфейс рисовал
 * кнопку «Удалить возвращённый счёт» и обещал, что скан и запись пропадут.
 *
 * Проверяем на СИНТЕТИЧЕСКИХ строках, а не на живых: удаление необратимо.
 * Каждая строка создаётся, дёргается DELETE, ожидается код, остаток убирается.
 */
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
require('dotenv').config();

const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
const BASE = 'http://127.0.0.1:3100';
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' - ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' - ' + e : ''}`); }
};

const tok = (u) => jwt.sign(
  { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
  process.env.JWT_SECRET || 'asgard-secret', { expiresIn: '30m' });

async function userByRole(role) {
  return (await pool.query(
    'SELECT id, login, name, role, email FROM users WHERE role=$1 ORDER BY id LIMIT 1', [role])).rows[0];
}

async function mk(createdBy, status, paymentStatus, tag) {
  const { rows } = await pool.query(
    `INSERT INTO payment_invoices (status, payment_status, supplier_name, amount, created_by)
     VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [status, paymentStatus, `ПРОВЕРКА D-560f ${tag}`, 100, createdBy]);
  return rows[0].id;
}

async function del(id, token) {
  const r = await fetch(`${BASE}/api/payment-invoices/${id}`, {
    method: 'DELETE', headers: { Authorization: 'Bearer ' + token },
  });
  let body = null;
  try { body = await r.json(); } catch (_) { /* пусто */ }
  return { status: r.status, code: body && body.code, error: body && body.error };
}

(async () => {
  const owner = await userByRole('OFFICE_MANAGER');
  const other = await userByRole('PM');
  if (!owner || !other) { console.log('нет тестовых пользователей'); process.exit(1); }
  console.log(`Владелец: ${owner.name} (${owner.role}) · Чужой: ${other.name} (${other.role})\n`);
  const tOwner = tok(owner); const tOther = tok(other);
  const made = [];

  console.log('=== A. Черновик — удаляется (как и раньше) ===');
  {
    const id = await mk(owner.id, 'draft', null, 'draft'); made.push(id);
    const r = await del(id, tOwner);
    ok('draft: DELETE принят', r.status === 200, `HTTP ${r.status}`);
    const gone = (await pool.query('SELECT 1 FROM payment_invoices WHERE id=$1', [id])).rowCount === 0;
    ok('draft: строки в БД больше нет', gone);
  }

  console.log('\n=== B. Возврат бухгалтерии (pending_payment + rework) — ГЛАВНЫЙ ДЕФЕКТ ===');
  {
    const id = await mk(owner.id, 'pending_payment', 'rework', 'buh-return'); made.push(id);
    const r = await del(id, tOwner);
    ok('buh-возврат: DELETE принят (было 409)', r.status === 200, `HTTP ${r.status} ${r.code || r.error || ''}`);
    const gone = (await pool.query('SELECT 1 FROM payment_invoices WHERE id=$1', [id])).rowCount === 0;
    ok('buh-возврат: строки в БД больше нет', gone);
  }

  console.log('\n=== C. Возврат директора (rejected) — удаляется ===');
  {
    const id = await mk(owner.id, 'rejected', null, 'dir-return'); made.push(id);
    const r = await del(id, tOwner);
    ok('rejected: DELETE принят', r.status === 200, `HTTP ${r.status}`);
  }

  console.log('\n=== D. Ждёт оплаты БЕЗ возврата — удалять НЕЛЬЗЯ (защита денег) ===');
  {
    const id = await mk(owner.id, 'pending_payment', null, 'waiting-pay'); made.push(id);
    const r = await del(id, tOwner);
    ok('ждёт оплаты: 409', r.status === 409, `HTTP ${r.status} ${r.code || ''}`);
    const alive = (await pool.query('SELECT 1 FROM payment_invoices WHERE id=$1', [id])).rowCount === 1;
    ok('ждёт оплаты: строка на месте', alive);
  }

  console.log('\n=== E. Оплаченный — удалять НЕЛЬЗЯ ===');
  {
    const id = await mk(owner.id, 'paid', 'paid', 'paid'); made.push(id);
    const r = await del(id, tOwner);
    ok('оплаченный: 409', r.status === 409, `HTTP ${r.status} ${r.code || ''}`);
  }

  console.log('\n=== E2. D-560g: оплаченный счёт, вернувшийся в rework (деньги!) ===');
  {
    /* Воспроизведение дефекта второго аудита: директор жмёт «на доработку» у
       ОПЛАЧЕННОГО счёта, approvalService ставит status='rework', не трогая
       payment_status='paid'. Раньше DELETE проходил и стирал оплаченный счёт. */
    const id = await mk(owner.id, 'rework', 'paid', 'rework-after-paid'); made.push(id);
    await pool.query(
      `UPDATE payment_invoices SET pp_number='PP-AUDIT-1', pp_date='2026-12-01',
              buh_acted_at=NOW() WHERE id=$1`, [id]);
    const r = await del(id, tOwner);
    ok('оплаченный → rework: удаление запрещено', r.status === 409,
      `HTTP ${r.status} ${r.code || ''}`);
    const alive = (await pool.query(
      'SELECT pp_number FROM payment_invoices WHERE id=$1', [id])).rows[0];
    ok('оплаченный → rework: платёжка на месте', !!alive && alive.pp_number === 'PP-AUDIT-1',
      alive ? String(alive.pp_number) : 'СТРОКА УДАЛЕНА');
  }

  console.log('\n=== E3. D-560g: status=paid + payment_status=rework ===');
  {
    const id = await mk(owner.id, 'paid', 'rework', 'paid-plus-rework'); made.push(id);
    await pool.query(
      `UPDATE payment_invoices SET pp_number='PP-AUDIT-2', pp_date='2026-12-02' WHERE id=$1`, [id]);
    const r = await del(id, tOwner);
    ok('paid + rework: удаление запрещено', r.status === 409, `HTTP ${r.status} ${r.code || ''}`);
    const alive = (await pool.query(
      'SELECT 1 FROM payment_invoices WHERE id=$1', [id])).rowCount === 1;
    ok('paid + rework: строка на месте', alive);
  }

  console.log('\n=== E4. D-560g: любой след ПП запрещает удаление ===');
  {
    // Возврат для доработки, но платёжка уже есть — значит деньги ушли.
    const id = await mk(owner.id, 'rework', 'rework', 'rework-with-pp'); made.push(id);
    await pool.query(`UPDATE payment_invoices SET pp_file_path='/uploads/pp/audit.pdf' WHERE id=$1`, [id]);
    const r = await del(id, tOwner);
    ok('rework со сканом ПП: удаление запрещено', r.status === 409,
      `HTTP ${r.status} ${r.code || ''}`);
  }

  console.log('\n=== E5. Возврат без следов оплаты — по-прежнему удаляется ===');
  {
    const id = await mk(owner.id, 'rework', 'rework', 'clean-rework'); made.push(id);
    const r = await del(id, tOwner);
    ok('чистый rework: 200', r.status === 200, `HTTP ${r.status} ${r.code || ''}`);
  }

  console.log('\n=== F. Возврат бухгалтерии на ЧУЖОМ счёте — 403 ===');
  {
    const id = await mk(owner.id, 'pending_payment', 'rework', 'foreign'); made.push(id);
    const r = await del(id, tOther);
    ok('чужой buh-возврат: 403', r.status === 403, `HTTP ${r.status} ${r.error || ''}`);
    const alive = (await pool.query('SELECT 1 FROM payment_invoices WHERE id=$1', [id])).rowCount === 1;
    ok('чужой buh-возврат: строка на месте', alive);
  }

  // Уборка: то, что не удалили в тестах.
  const left = (await pool.query(
    'SELECT id FROM payment_invoices WHERE supplier_name LIKE $1', ['ПРОВЕРКА D-560f%'])).rows;
  if (left.length) {
    await pool.query('DELETE FROM payment_invoices WHERE supplier_name LIKE $1', ['ПРОВЕРКА D-560f%']);
  }
  ok('временные строки убраны', (await pool.query(
    'SELECT count(*)::int n FROM payment_invoices WHERE supplier_name LIKE $1', ['ПРОВЕРКА D-560f%'])).rows[0].n === 0);

  await pool.end();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'УДАЛЕНИЕ ВОЗВРАЩЁННЫХ РАБОТАЕТ' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  process.exit(fail === 0 ? 0 : 1);
})();
