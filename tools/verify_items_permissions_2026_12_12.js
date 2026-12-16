'use strict';
/**
 * D-563 (12.12.2026): матрица прав на правку ПОЗИЦИЙ счёта по ролям.
 *
 * Вопрос заказчика: «все ли пользователи могут изменить в позициях счёта —
 * название, количество, цену, добавлять, убирать?»
 *
 * Проверяем на КЛОНЕ (`asgard_crm_clone`, приложение :3100), ничего не пишем
 * в прод. Для каждой роли создаём ЧЕРНОВИК от её имени, затем:
 *   1) меняем название позиции;
 *   2) меняем количество;
 *   3) меняем цену;
 *   4) меняем единицу измерения;
 *   5) добавляем позицию;
 *   6) удаляем позицию.
 * Каждый шаг — отдельный PATCH, после каждого читаем карточку и сверяем
 * фактическое состояние (не «ответ 200», а содержимое БД).
 *
 * Negative control: роль, которой раздела не положено (FIELD_WORKER),
 * обязана получить 403 — иначе «все могут» означало бы дыру в доступе.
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

const ITEM = (over = {}) => ({
  name: 'Позиция проверки', qty: 1, price: 100, sum: 100, unit: 'шт', ...over,
});

(async () => {
  // ── Роли, которым раздел положен (CREATE_ROLES) ────────────────────────
  const ALLOWED = ['PROC', 'ADMIN', 'PM', 'HEAD_PM', 'HEAD_TO', 'TO',
    'OFFICE_MANAGER', 'WAREHOUSE', 'BUH', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
  const users = (await pool.query(
    `SELECT DISTINCT ON (role) id, login, name, role, email
       FROM users WHERE role = ANY($1::text[]) AND is_active IS NOT FALSE
      ORDER BY role, id`, [ALLOWED])).rows;
  const got = new Set(users.map((u) => u.role));
  const missing = ALLOWED.filter((r) => !got.has(r));
  console.log(`Роли с живым пользователем: ${users.map((u) => u.role).join(', ')}`);
  if (missing.length) console.log(`Роли без активного пользователя (пропуск): ${missing.join(', ')}`);
  console.log('');

  for (const u of users) {
    console.log(`=== ${u.role} — ${u.name || u.login} ===`);
    // Черновик от имени роли. Нужен файл: POST требует вложение счёта
    // (это правило прода, не теста). Путь не обязан существовать на диске —
    // проверка существования идёт при скачивании, а не при создании.
    const mk = await call('POST', '/api/payment-invoices', u, {
      supplier_name: 'ООО ПРОВЕРКА ПОЗИЦИЙ',
      amount: 100,
      vat_rate: 0,
      file_path: '/uploads/payment-invoices/_verify_items_placeholder.pdf',
      file_name: '_verify_items_placeholder.pdf',
      line_items_json: [ITEM()],
      requires_payment: true,
    });
    if (mk.status !== 200 && mk.status !== 201) {
      ok(`${u.role}: создать черновик`, false, `${mk.status} ${mk.raw}`);
      console.log('');
      continue;
    }
    const id = mk.body.id;
    const cleanup = () => call('DELETE', `/api/payment-invoices/${id}`, u).catch(() => {});

    // 1) название
    let r = await call('PATCH', `/api/payment-invoices/${id}`, u, {
      line_items_json: [ITEM({ name: 'Новое название позиции' })],
    });
    let d = await call('GET', `/api/payment-invoices/${id}`, u);
    ok(`${u.role}: переименовать позицию`, r.status === 200
      && (d.body.line_items_json || [])[0]?.name === 'Новое название позиции',
    `${r.status}, в базе: «${(d.body.line_items_json || [])[0]?.name}»`);

    // 2) количество
    r = await call('PATCH', `/api/payment-invoices/${id}`, u, {
      line_items_json: [ITEM({ name: 'Новое название позиции', qty: 7, sum: 700 })],
    });
    d = await call('GET', `/api/payment-invoices/${id}`, u);
    ok(`${u.role}: изменить количество`, r.status === 200
      && Number((d.body.line_items_json || [])[0]?.qty) === 7,
    `${r.status}, qty=${(d.body.line_items_json || [])[0]?.qty}`);

    // 3) цена
    r = await call('PATCH', `/api/payment-invoices/${id}`, u, {
      line_items_json: [ITEM({ name: 'Новое название позиции', qty: 2, price: 1234.56, sum: 2469.12 })],
    });
    d = await call('GET', `/api/payment-invoices/${id}`, u);
    ok(`${u.role}: изменить цену`, r.status === 200
      && Number((d.body.line_items_json || [])[0]?.price) === 1234.56,
    `${r.status}, price=${(d.body.line_items_json || [])[0]?.price}`);

    // 4) единица измерения
    r = await call('PATCH', `/api/payment-invoices/${id}`, u, {
      line_items_json: [ITEM({ name: 'Новое название позиции', unit: 'кг', qty: 2, price: 1234.56, sum: 2469.12 })],
    });
    d = await call('GET', `/api/payment-invoices/${id}`, u);
    ok(`${u.role}: изменить единицу`, r.status === 200
      && (d.body.line_items_json || [])[0]?.unit === 'кг',
    `${r.status}, unit=${(d.body.line_items_json || [])[0]?.unit}`);

    // 5) добавить позицию
    r = await call('PATCH', `/api/payment-invoices/${id}`, u, {
      line_items_json: [
        ITEM({ name: 'Первая', qty: 1, price: 100, sum: 100 }),
        ITEM({ name: 'Добавленная', qty: 1, price: 200, sum: 200 }),
      ],
    });
    d = await call('GET', `/api/payment-invoices/${id}`, u);
    ok(`${u.role}: добавить позицию`, r.status === 200
      && (d.body.line_items_json || []).length === 2,
    `${r.status}, позиций ${(d.body.line_items_json || []).length}`);

    // 6) убрать позицию
    r = await call('PATCH', `/api/payment-invoices/${id}`, u, {
      line_items_json: [ITEM({ name: 'Добавленная', qty: 1, price: 200, sum: 200 })],
    });
    d = await call('GET', `/api/payment-invoices/${id}`, u);
    const rest = d.body.line_items_json || [];
    ok(`${u.role}: убрать позицию`, r.status === 200 && rest.length === 1
      && rest[0].name === 'Добавленная',
    `${r.status}, осталось ${rest.length}: ${rest.map((x) => x.name).join(',')}`);

    await cleanup();
    console.log('');
  }

  // ── Negative control: полевым рабочим раздел не положен ───────────────
  console.log('=== Negative control: FIELD_WORKER ===');
  const fw = (await pool.query(
    `SELECT id, login, name, role, email FROM users WHERE role='FIELD_WORKER' ORDER BY id LIMIT 1`)).rows[0];
  if (fw) {
    const r = await call('POST', '/api/payment-invoices', fw, {
      supplier_name: 'Не должен пройти', amount: 1, vat_rate: 0, line_items_json: [ITEM()],
    });
    ok('FIELD_WORKER не может создать счёт (403)', r.status === 403, String(r.status));
  } else {
    console.log('  SKIP  нет полевого рабочего');
  }

  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: ПРАВА НА ПОЗИЦИИ ОК' : '  ИТОГ: ЕСТЬ ПРОВАЛЫ');
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('ПАДЕНИЕ:', e.message, e.stack);
  try { await pool.end(); } catch (_) { /* */ }
  process.exit(2);
});
