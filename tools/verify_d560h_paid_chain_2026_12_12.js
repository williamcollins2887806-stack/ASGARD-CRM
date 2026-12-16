'use strict';
/**
 * D-560h — гейт на цепочку «оплачено → доработка → переподача», найденную
 * третьим L3-аудитом 12.12.2026. Все пять находок — класс «деньги».
 *
 * F1. `resubmit` обнулял `payment_status`/`payment_comment`/`buh_acted_at` —
 *     след оплаты стирался.
 * F2. Оплаченный счёт можно было вернуть в `rework`, затем `resubmit` +
 *     `reject` + `DELETE` — счёт уничтожался.
 * F3. После `resubmit` счёт снова попадал в `pending_payment`, и `pay-bank`
 *     оплачивал его ВТОРОЙ раз.
 * F4. Предикат удаления не покрывал `cash_issued`/`payment_doc_id` — след
 *     выдачи наличных удалялся.
 * F5. `returnReasonOf` считал комментарий об оплате причиной возврата —
 *     оплаченный счёт подписывался «Возвращён бухгалтерией» и предлагал
 *     «подать заново».
 *
 * Каждый шаг — на синтетической строке, за собой убираем.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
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

async function call(method, url, token, body) {
  const r = await fetch(BASE + url, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await r.json(); } catch (_) { /* пусто */ }
  return { status: r.status, json };
}

(async () => {
  const owner = await userByRole('OFFICE_MANAGER');
  const dir = await userByRole('DIRECTOR_GEN');
  const buh = await userByRole('BUH');
  if (!owner || !dir || !buh) { console.log('нет ролей'); process.exit(1); }
  const tOwner = tok(owner); const tDir = tok(dir); const tBuh = tok(buh);

  async function mk(over = {}) {
    const { rows } = await pool.query(
      `INSERT INTO payment_invoices
         (status, payment_status, supplier_name, amount, created_by, submitted_at,
          pp_number, pp_date, payment_doc_id, payment_comment, buh_acted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [over.status || 'paid', over.payment_status || 'paid',
        'ПРОВЕРКА D-560h', 1000, owner.id, over.submitted_at === undefined ? new Date() : over.submitted_at,
        over.pp_number || null, over.pp_date || null, over.payment_doc_id || null,
        over.payment_comment || null, over.buh_acted_at || null]);
    return rows[0].id;
  }
  const rowOf = async (id) => (await pool.query(
    `SELECT status, payment_status, pp_number, payment_comment, buh_acted_at, payment_doc_id
       FROM payment_invoices WHERE id=$1`, [id])).rows[0];
  const made = [];

  console.log('=== F1. Оплаченный счёт нельзя вернуть на доработку ===');
  {
    const id = await mk({ status: 'paid', payment_status: 'paid', pp_number: 'PP-H1' }); made.push(id);
    const r = await call('POST', `/api/approval/payment_invoices/${id}/rework`, tDir,
      { comment: 'вернуть на доработку оплаченный' });
    ok('директор: оплаченный → доработка запрещена', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const row = await rowOf(id);
    ok('статус оплаты не тронут', row && row.payment_status === 'paid',
      row ? `${row.status}/${row.payment_status}` : 'СТРОКА УДАЛЕНА');

    const r2 = await call('POST', `/api/approval/payment_invoices/${id}/rework`, tBuh,
      { comment: 'бухгалтерия: вернуть оплаченный' });
    ok('бухгалтерия: оплаченный → доработка запрещена', r2.status === 409,
      `HTTP ${r2.status} ${(r2.json && r2.json.code) || ''}`);
  }

  console.log('\n=== F1b. Наличные (cash_issued) — тоже нельзя в доработку ===');
  {
    const id = await mk({ status: 'rework', payment_status: 'cash_issued' }); made.push(id);
    const r = await call('POST', `/api/approval/payment_invoices/${id}/rework`, tDir, { comment: 'наличные' });
    ok('cash_issued → доработка запрещена', r.status === 409, `HTTP ${r.status}`);
  }

  console.log('\n=== F2. Оплаченный счёт нельзя переподать ===');
  {
    const id = await mk({ status: 'rework', payment_status: 'rework', payment_comment: 'старый возврат' }); made.push(id);
    // имитируем «оплаченный, но помеченный rework» (старый путь)
    await pool.query(
      `UPDATE payment_invoices SET pp_number='PP-H2', payment_comment='Оплачено, п/п нет' WHERE id=$1`, [id]);
    const r = await call('POST', `/api/approval/payment_invoices/${id}/resubmit`, tOwner, {});
    ok('оплаченный → переподача запрещена', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const row = await rowOf(id);
    ok('след оплаты на месте', row && row.pp_number === 'PP-H2' && row.payment_comment === 'Оплачено, п/п нет',
      row ? `pp=${row.pp_number}, comment=${row.payment_comment}` : 'СТРОКА УДАЛЕНА');
  }

  console.log('\n=== F3. Законная переподача неоплаченного работает ===');
  {
    const id = await mk({ status: 'rework', payment_status: 'rework', payment_comment: 'исправьте дату' }); made.push(id);
    const r = await call('POST', `/api/approval/payment_invoices/${id}/resubmit`, tOwner, {});
    ok('неоплаченный → переподача принята', r.status === 200, `HTTP ${r.status}`);
    const row = await rowOf(id);
    ok('статус стал awaiting_dir', row && row.status === 'awaiting_dir', row ? row.status : '—');
    ok('причина возврата снята', row && row.payment_status === null, row ? String(row.payment_status) : '—');
  }

  console.log('\n=== F4. Удаление: наличные и платёжный документ защищают ===');
  {
    const idCash = await mk({ status: 'rework', payment_status: 'cash_issued' }); made.push(idCash);
    const r1 = await call('DELETE', `/api/payment-invoices/${idCash}`, tOwner);
    ok('cash_issued: удаление запрещено', r1.status === 409, `HTTP ${r1.status} ${(r1.json && r1.json.code) || ''}`);
    ok('cash_issued: строка жива', !!(await rowOf(idCash)));

    const idDoc = await mk({ status: 'rework', payment_status: null, pp_number: 'PP-H4-DOC' }); made.push(idDoc);
    /* payment_doc_id ссылается на documents — берём реальный id, иначе FK. */
    const docId = (await pool.query('SELECT id FROM documents ORDER BY id LIMIT 1')).rows[0];
    if (docId) {
      await pool.query('UPDATE payment_invoices SET pp_number=NULL, payment_doc_id=$2 WHERE id=$1', [idDoc, docId.id]);
      const r2 = await call('DELETE', `/api/payment-invoices/${idDoc}`, tOwner);
      ok('payment_doc_id: удаление запрещено', r2.status === 409, `HTTP ${r2.status} ${(r2.json && r2.json.code) || ''}`);
      ok('payment_doc_id: строка жива', !!(await rowOf(idDoc)));
    } else {
      ok('payment_doc_id: удаление запрещено', false, 'в клоне нет documents для FK');
      ok('payment_doc_id: строка жива', !!(await rowOf(idDoc)));
    }

    const idPpDate = await mk({ status: 'rework', payment_status: null, pp_date: '2026-12-01' }); made.push(idPpDate);
    const r3 = await call('DELETE', `/api/payment-invoices/${idPpDate}`, tOwner);
    ok('pp_date без номера: удаление запрещено', r3.status === 409, `HTTP ${r3.status}`);
  }

  console.log('\n=== F5. Оплаченный счёт не подписан как возврат ===');
  {
    const id = await mk({
      status: 'rework', payment_status: 'rework',
      payment_comment: 'Оплачено, п/п нет', pp_number: 'PP-H5',
    }); made.push(id);
    const one = await call('GET', `/api/payment-invoices/${id}`, tOwner);
    ok('карточка: is_returned = false', one.json && one.json.is_returned === false,
      `is_returned=${one.json && one.json.is_returned}`);
    ok('карточка: причина возврата пуста', !(one.json && one.json.return_reason),
      JSON.stringify(one.json && one.json.return_reason));
    ok('карточка: автор возврата пуст', !(one.json && one.json.returned_by),
      String(one.json && one.json.returned_by));

    const mine = await call('GET', '/api/my-requests?limit=200', tOwner);
    const inv = (mine.json && mine.json.invoices) || {};
    const items = inv.items || [];
    const it = Array.isArray(items) ? items.find((x) => Number(x.id) === Number(id)) : null;
    ok('список: счёт не в «возвращённых»', !it || !it.is_returned,
      it ? `is_returned=${it.is_returned}, stage=${it.stage && it.stage.code}` : 'не найден в выдаче');
    ok('список: стадия «Оплачен»', it && it.stage && it.stage.code === 'paid',
      it ? String(it.stage && it.stage.code) : '—');

    const reg = await call('GET', '/api/payment-invoices/returned?limit=200', tOwner);
    const regItems = (reg.json && reg.json.items) || [];
    ok('реестр возвращённых не содержит оплаченный', !regItems.some((x) => Number(x.id) === Number(id)),
      `${regItems.length} строк`);
  }

  console.log('\n=== F5b. Реестр и KPI сходятся после отсечения оплаченных ===');
  {
    const adm = await userByRole('ADMIN');
    const tAdm = tok(adm);
    const reg = await call('GET', '/api/payment-invoices/returned?limit=500', tAdm);
    const items = (reg.json && reg.json.items) || [];
    const sql = (await pool.query(
      `SELECT count(*)::int n FROM payment_invoices
        WHERE (status IN ('rejected','rework') OR payment_status='rework')
          AND status <> 'paid'
          AND COALESCE(payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
          AND pp_number IS NULL AND pp_date IS NULL AND payment_doc_id IS NULL`)).rows[0].n;
    ok('реестр = SQL-эталон', items.length === sql, `API ${items.length} / SQL ${sql}`);
    const my = await call('GET', '/api/my-requests?limit=500&all=1', tAdm);
    const kpi = (my.json && my.json.invoices && my.json.invoices.kpi) || null;
    ok('KPI.returned = размер реестра (scope=all)', !!kpi && kpi.returned === sql,
      kpi ? `${kpi.returned} / ${sql} (scope=${my.json.invoices.scope})` : 'kpi нет');
    /* И проверка на «своих»: у инициатора с возвратами KPI обязан совпасть с SQL
       по его created_by — именно тут ломался подсчёт по обрезанному массиву. */
    const own = (await pool.query(
      `SELECT created_by, count(*)::int n FROM payment_invoices
        WHERE (status IN ('rejected','rework') OR payment_status='rework')
          AND status <> 'paid'
          AND COALESCE(payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
          AND pp_number IS NULL AND pp_date IS NULL AND payment_doc_id IS NULL
          AND created_by IS NOT NULL
        GROUP BY created_by ORDER BY n DESC LIMIT 1`)).rows[0];
    if (own) {
      const u = (await pool.query(
        'SELECT id, login, name, role, email FROM users WHERE id=$1', [own.created_by])).rows[0];
      if (u) {
        const mine = await call('GET', '/api/my-requests?limit=500', tok(u));
        const k2 = (mine.json && mine.json.invoices && mine.json.invoices.kpi) || null;
        ok('KPI.returned на «своих» = SQL по created_by', !!k2 && k2.returned === own.n,
          `kpi=${k2 && k2.returned} / SQL=${own.n} (user ${u.name})`);
      }
    }
  }

  // Уборка
  if (made.length) {
    await pool.query('DELETE FROM payment_invoices WHERE supplier_name = $1', ['ПРОВЕРКА D-560h']);
  }
  ok('временные строки убраны', (await pool.query(
    'SELECT count(*)::int n FROM payment_invoices WHERE supplier_name=$1', ['ПРОВЕРКА D-560h'])).rows[0].n === 0);

  await pool.end();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'ЦЕПОЧКА ОПЛАТЫ ЗАКРЫТА' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  process.exit(fail === 0 ? 0 : 1);
})();
