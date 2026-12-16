'use strict';
/**
 * D-565: проверка прав на правку ПОЗИЦИЙ счёта по ролям.
 * Вопрос заказчика: «все ли пользователи могут изменить позиции счёта —
 * название, количество, цену, добавлять и убирать строки».
 *
 * Проверяем на КЛОНЕ (:3100, asgard_crm_clone) живыми PATCH-запросами:
 *   • инициатор своего счёта;
 *   • директор / бухгалтер / админ / закупщик (привилегированные);
 *   • РП и другие роли на ЧУЖОМ счёте — должны получить 403.
 * Ничего не портим: после каждого запроса возвращаем исходные позиции.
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

function tok(u) {
  return jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
    process.env.JWT_SECRET || 'asgard-secret', { expiresIn: '30m' });
}

async function patch(id, token, body) {
  const r = await fetch(`${BASE}/api/payment-invoices/${id}`, {
    method: 'PATCH',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch (_) {}
  return { status: r.status, body: j };
}

(async () => {
  // Счёт на согласовании у директора, с позициями, созданный конкретным РП.
  const inv = (await pool.query(
    `SELECT id, created_by, status, payment_status, amount, line_items_json, supplier_name
       FROM payment_invoices
      WHERE status = 'awaiting_dir'
        AND jsonb_array_length(COALESCE(line_items_json,'[]'::jsonb)) > 0
      ORDER BY id LIMIT 1`)).rows[0];
  if (!inv) { console.log('Нет подходящего счёта для проверки'); process.exit(1); }
  console.log(`\nСчёт #${inv.id} (${inv.supplier_name}), статус ${inv.status}, создал user ${inv.created_by}`);

  const orig = JSON.stringify(inv.line_items_json);
  const author = (await pool.query('SELECT id, login, name, role, email FROM users WHERE id=$1',
    [inv.created_by])).rows[0];
  console.log(`Инициатор: ${author.name} (${author.role})`);

  const roles = ['DIRECTOR_GEN', 'BUH', 'ADMIN', 'PROC', 'HEAD_PM', 'HEAD_TO', 'PM', 'TO'];
  const users = {};
  for (const r of roles) {
    const u = (await pool.query(
      `SELECT id, login, name, role, email FROM users
        WHERE role=$1 AND is_active=true AND id <> $2 ORDER BY id LIMIT 1`,
      [r, inv.created_by])).rows[0];
    if (u) users[r] = u;
  }

  const lines = JSON.parse(orig);
  const edited = lines.map((l, i) => (i === 0
    ? { ...l, name: (l.name || l.title || 'позиция') + ' (правка)', qty: Number(l.qty || 1) + 1 }
    : l));

  console.log('\n=== A. Инициатор правит позиции СВОЕГО счёта ===');
  {
    const t = tok(author);
    // название + количество + цена + единица + добавление + удаление строки
    const full = [
      { ...lines[0], name: 'Проверка названия', qty: 2, price: 100, unit: 'шт' },
      ...lines.slice(1),
      { name: 'Добавленная строка', qty: 1, price: 50, unit: 'шт' },
    ];
    const r1 = await patch(inv.id, t, { line_items: full });
    ok('инициатор: PATCH позиций принят', r1.status === 200, `HTTP ${r1.status}`);
    const after = (await pool.query(
      'SELECT line_items_json FROM payment_invoices WHERE id=$1', [inv.id])).rows[0].line_items_json;
    const got = Array.isArray(after) ? after : [];
    const first = got[0] || {};
    ok('изменилось НАЗВАНИЕ', String(first.name) === 'Проверка названия', String(first.name));
    ok('изменилось КОЛИЧЕСТВО', Number(first.qty) === 2, String(first.qty));
    ok('изменилась ЦЕНА', Number(first.price) === 100, String(first.price));
    ok('изменилась ЕДИНИЦА', String(first.unit) === 'шт', String(first.unit));
    ok('ДОБАВЛЕНИЕ строки', got.length === full.length, `${got.length} из ${full.length}`);
    // удаление: шлём без последней строки
    const r2 = await patch(inv.id, t, { line_items: got.slice(0, -1) });
    const after2 = (await pool.query(
      'SELECT line_items_json FROM payment_invoices WHERE id=$1', [inv.id])).rows[0].line_items_json;
    ok('УДАЛЕНИЕ строки', r2.status === 200 && (after2 || []).length === got.length - 1,
      `${(after2 || []).length} строк`);
    await pool.query('UPDATE payment_invoices SET line_items_json=$2::jsonb WHERE id=$1',
      [inv.id, orig]);
  }

  console.log('\n=== B. Привилегированные роли правят позиции ЧУЖОГО счёта ===');
  for (const r of ['DIRECTOR_GEN', 'BUH', 'ADMIN', 'PROC']) {
    const u = users[r];
    if (!u) { console.log(`  SKIP  ${r}: нет активного пользователя`); continue; }
    const res = await patch(inv.id, tok(u), { line_items: edited });
    ok(`${r} может править позиции`, res.status === 200,
      `HTTP ${res.status}${res.body && res.body.error ? ' ' + res.body.error : ''}`);
    await pool.query('UPDATE payment_invoices SET line_items_json=$2::jsonb WHERE id=$1',
      [inv.id, orig]);
  }

  console.log('\n=== C. Непривилегированные роли на ЧУЖОМ счёте — должно быть 403 ===');
  for (const r of ['HEAD_PM', 'HEAD_TO', 'PM', 'TO']) {
    const u = users[r];
    if (!u) { console.log(`  SKIP  ${r}: нет активного пользователя`); continue; }
    const res = await patch(inv.id, tok(u), { line_items: edited });
    ok(`${r} НЕ может править чужой счёт`, res.status === 403, `HTTP ${res.status}`);
    await pool.query('UPDATE payment_invoices SET line_items_json=$2::jsonb WHERE id=$1',
      [inv.id, orig]);
  }

  console.log('\n=== D. Денежные поля по-прежнему заблокированы после отправки ===');
  {
    const t = tok(author);
    const res = await patch(inv.id, t, { amount: 1 });
    ok('сумму согласованного счёта изменить нельзя', res.status === 409, `HTTP ${res.status}`);
    const res2 = await patch(inv.id, t, { supplier_name: 'Подмена', line_items: edited });
    const after = (await pool.query(
      'SELECT supplier_name FROM payment_invoices WHERE id=$1', [inv.id])).rows[0];
    ok('подменить контрагента вместе с позициями нельзя',
      String(after.supplier_name) === String(inv.supplier_name), String(after.supplier_name));
    await pool.query('UPDATE payment_invoices SET line_items_json=$2::jsonb WHERE id=$1',
      [inv.id, orig]);
  }

  const fin = (await pool.query(
    'SELECT line_items_json FROM payment_invoices WHERE id=$1', [inv.id])).rows[0];
  ok('исходные позиции восстановлены', JSON.stringify(fin.line_items_json) === orig);

  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'ПРАВА НА ПОЗИЦИИ В ПОРЯДКЕ' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})();
