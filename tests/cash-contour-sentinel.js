'use strict';

/**
 * cash-contour-sentinel.js — D-457: детерминированная проверка контура кассы
 * на КЛОНЕ БД, без поднятия HTTP-сервера.
 *
 * Почему так, а не через Playwright/HTTP:
 *   здесь проверяется ФИНАНСОВАЯ арифметика и «ровно один дебит». HTTP-тест
 *   показал бы 200 OK даже если сумма записалась дважды. SQL-проверка на
 *   клоне показывает, что именно легло в таблицы.
 *
 * Запуск:
 *   set DB_NAME=asgard_crm_test && node tests/cash-contour-sentinel.js
 *
 * Все вставки — в транзакции с ROLLBACK в конце. Клон не портится.
 */

const { Pool } = require('pg');
require('dotenv').config();

const { calcPmBalance } = require('../src/lib/pm-balance');
const { ensureBucketRequest, insertHolderWorkExpense } = require('../src/lib/cash-spend');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'asgard_crm_test',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
});

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] ${name}${detail ? ' — ' + detail : ''}`);
}

const num = (v) => {
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : 0;
};

async function withRollback(db, fn) {
  await db.query('BEGIN');
  try {
    const out = await fn();
    await db.query('ROLLBACK');
    return out;
  } catch (e) {
    await db.query('ROLLBACK').catch(() => {});
    throw e;
  }
}

async function makeUser(client, role, name) {
  // login и password_hash — NOT NULL в схеме (это реальная учётка для входа).
  // Sentinel-пароль заведомо невалиден: войти под этими юзерами нельзя.
  // Всё создаётся в транзакции с ROLLBACK — в клоне ничего не остаётся.
  const login = `sentinel_${role.toLowerCase()}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const { rows } = await client.query(`
    INSERT INTO users (name, login, password_hash, role, is_active)
    VALUES ($1, $2, 'sentinel-not-a-real-hash', $3, true)
    RETURNING id, name, role
  `, [name, login, role]);
  return rows[0];
}

async function makeWork(client, pmId, title) {
  const { rows } = await client.query(`
    INSERT INTO works (work_title, pm_id) VALUES ($1, $2) RETURNING id, work_title
  `, [title, pmId]);
  return rows[0];
}

async function makeEmployee(client, fio) {
  const { rows } = await client.query(
    `INSERT INTO employees (fio) VALUES ($1) RETURNING id, fio`, [fio]
  );
  return rows[0];
}

async function makeRequest(client, userId, amount, status, extra = {}) {
  const { rows } = await client.query(`
    INSERT INTO cash_requests (user_id, type, amount, purpose, status,
                               issued_at, issued_amount, received_at, work_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING *
  `, [
    userId,
    extra.type || 'advance',
    amount,
    extra.purpose || 'sentinel',
    status,
    extra.issuedAt || null,
    extra.issuedAmount != null ? extra.issuedAmount : null,
    extra.receivedAt || null,
    extra.workId || null,
  ]);
  return rows[0];
}

async function main() {
  console.log(`\n=== D-457 cash contour sentinel (DB: ${process.env.DB_NAME || 'asgard_crm_test'}) ===\n`);
  const client = await pool.connect();

  try {
    // ────────────────────────────────────────────────────────────────
    // A1 — issued_amount: факт выдачи, а не сумма заявки
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'SENTINEL A1 PM');
      await makeRequest(client, u.id, 100000, 'received', {
        issuedAt: new Date().toISOString(),
        issuedAmount: 80000,
      });
      const b = await calcPmBalance(client, u.id);
      check(
        'A1 issued_amount ≠ amount: баланс = факт выдачи (80 000), а не заявка (100 000)',
        Math.abs(b.balance - 80000) < 0.01,
        `balance=${b.balance}`
      );
    });

    // ────────────────────────────────────────────────────────────────
    // A2 — объектная трата: work_expenses + paid_by, и НЕТ cash_expenses
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'SENTINEL A2 PM');
      const w = await makeWork(client, u.id, 'SENTINEL A2 WORK');
      await makeRequest(client, u.id, 50000, 'received', {
        issuedAt: new Date().toISOString(),
        issuedAmount: 50000,
        workId: w.id,
      });
      const before = await calcPmBalance(client, u.id);

      await insertHolderWorkExpense(client, {
        workId: w.id, amount: 5000, description: 'материалы',
        paidBy: u.id, createdBy: u.id,
      });

      const after = await calcPmBalance(client, u.id);
      const { rows: we } = await client.query(
        `SELECT id, paid_by, payment_method FROM work_expenses WHERE work_id = $1`, [w.id]
      );
      const { rows: ce } = await client.query(
        `SELECT count(*)::int AS n FROM cash_expenses ce
           JOIN cash_requests cr ON cr.id = ce.request_id WHERE cr.user_id = $1`, [u.id]
      );

      check('A2 объектная трата создала ровно 1 work_expenses', we.length === 1, `rows=${we.length}`);
      check('A2 work_expenses.paid_by заполнен', num(we[0]?.paid_by) === u.id, `paid_by=${we[0]?.paid_by}`);
      check('A2 баланс уменьшился на 5 000', Math.abs((before.balance - after.balance) - 5000) < 0.01,
        `before=${before.balance} after=${after.balance}`);
      check('A2 НЕТ дубля в cash_expenses (один дебит)', ce[0].n === 0, `cash_expenses=${ce[0].n}`);
    });

    // ────────────────────────────────────────────────────────────────
    // A3 — курьер без объекта: cash_expenses на bucket, работа не тронута
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'OFFICE_MANAGER', 'SENTINEL A3 OM');
      const w = await makeWork(client, u.id, 'SENTINEL A3 WORK');
      const reqId = await ensureBucketRequest(client, u.id);

      await client.query(
        `INSERT INTO cash_expenses (request_id, amount, description, category, expense_date)
         VALUES ($1, $2, $3, 'other', CURRENT_DATE)`,
        [reqId, 500, 'курьеру за доставку']
      );

      const b = await calcPmBalance(client, u.id);
      const { rows: we } = await client.query(
        `SELECT count(*)::int AS n FROM work_expenses WHERE work_id = $1`, [w.id]
      );

      check('A3 без прихода баланс ушёл в минус (свои деньги)', b.balance < 0, `balance=${b.balance}`);
      check('A3 проект не получил расход (курьер — не объектная трата)', we[0].n === 0);
      check('A3 bucket-заявка не завысила баланс (amount = 0)',
        Math.abs(b.balance + 500) < 0.01, `balance=${b.balance}`);
    });

    // ────────────────────────────────────────────────────────────────
    // A4 — суточные: worker_payments, баланс плательщика уменьшился
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const payer = await makeUser(client, 'HEAD_TO', 'SENTINEL A4 HEAD_TO');
      const emp = await makeEmployee(client, 'ПОРТНОВ СЕНТИНЕЛ');
      const w = await makeWork(client, payer.id, 'SENTINEL A4 WORK');
      await makeRequest(client, payer.id, 20000, 'received', {
        issuedAt: new Date().toISOString(),
        issuedAmount: 20000,
      });
      const before = await calcPmBalance(client, payer.id);

      await client.query(`
        INSERT INTO worker_payments (employee_id, work_id, type, amount, status,
          payment_method, paid_by, paid_at, comment, created_by, pay_year, pay_month)
        VALUES ($1, $2, 'per_diem', 1000, 'paid', 'cash', $3, NOW(), 'суточные', $3,
                EXTRACT(YEAR FROM NOW())::int, EXTRACT(MONTH FROM NOW())::int)
      `, [emp.id, w.id, payer.id]);

      const after = await calcPmBalance(client, payer.id);
      const { rows: wp } = await client.query(
        `SELECT count(*)::int AS n, SUM(amount)::numeric AS s FROM worker_payments WHERE employee_id = $1`,
        [emp.id]
      );

      check('A4 у получателя появилась выплата', wp[0].n === 1 && Math.abs(num(wp[0].s) - 1000) < 0.01);
      check('A4 у плательщика баланс уменьшился на 1 000',
        Math.abs((before.balance - after.balance) - 1000) < 0.01,
        `before=${before.balance} after=${after.balance}`);
    });

    // ────────────────────────────────────────────────────────────────
    // A5 — расход при нулевом балансе разрешён (минус = свои)
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'TO', 'SENTINEL A5 TO');
      const reqId = await ensureBucketRequest(client, u.id);
      await client.query(
        `INSERT INTO cash_expenses (request_id, amount, description, category, expense_date)
         VALUES ($1, 300, 'такси', 'taxi', CURRENT_DATE)`, [reqId]
      );
      const b = await calcPmBalance(client, u.id);
      check('A5 при балансе 0 расход записался, баланс -300', Math.abs(b.balance + 300) < 0.01,
        `balance=${b.balance}`);
    });

    // ────────────────────────────────────────────────────────────────
    // A6/A7 — личная корректировка +N / −M, учёт в балансе и выписке
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'SENTINEL A6 PM');

      await client.query(
        `INSERT INTO cash_holder_adjustments (user_id, amount, reason, created_by)
         VALUES ($1, 15000, 'Остаток на руках на дату запуска', $1)`, [u.id]
      );
      const b1 = await calcPmBalance(client, u.id);
      check('A6 корректировка +15 000 попала в баланс', Math.abs(b1.balance - 15000) < 0.01,
        `balance=${b1.balance}`);

      await client.query(
        `INSERT INTO cash_holder_adjustments (user_id, amount, reason, created_by)
         VALUES ($1, -5000, 'Исправление ошибки', $1)`, [u.id]
      );
      const b2 = await calcPmBalance(client, u.id);
      check('A7 корректировка −5 000 уменьшила баланс до 10 000', Math.abs(b2.balance - 10000) < 0.01,
        `balance=${b2.balance}`);

      const { rows: hist } = await client.query(
        `SELECT id, amount, reason FROM cash_holder_adjustments WHERE user_id = $1 ORDER BY id`, [u.id]
      );
      check('A7 обе корректировки остались в истории', hist.length === 2
        && hist.every(r => r.reason && r.reason.length > 0), `rows=${hist.length}`);
    });

    // ────────────────────────────────────────────────────────────────
    // A8 — полный цикл заявки: issue → receive → expense → return
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'SENTINEL A8 PM');
      const w = await makeWork(client, u.id, 'SENTINEL A8 WORK');

      const req = await makeRequest(client, u.id, 30000, 'received', {
        issuedAt: new Date().toISOString(), issuedAmount: 30000, workId: w.id,
      });
      await client.query(
        `INSERT INTO cash_expenses (request_id, amount, description, category, expense_date)
         VALUES ($1, 12000, 'ГСМ', 'fuel_service', CURRENT_DATE)`, [req.id]
      );
      await client.query(
        `INSERT INTO cash_returns (request_id, amount, note, confirmed_at)
         VALUES ($1, 8000, 'остаток', NOW())`, [req.id]
      );

      const b = await calcPmBalance(client, u.id);
      check('A8 цикл: 30 000 выдано − 12 000 расход − 8 000 возврат = 10 000 на руках',
        Math.abs(b.balance - 10000) < 0.01, `balance=${b.balance}`);
    });

    // ────────────────────────────────────────────────────────────────
    // A11 — корректировка ГЛАВНОЙ кассы не меняет личные балансы
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'SENTINEL A11 PM');
      const { rows: logBefore } = await client.query(
        `SELECT count(*)::int AS n FROM cash_balance_log`
      );
      const before = await calcPmBalance(client, u.id);

      const { rows: [last] } = await client.query(
        `SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1`
      );
      const cur = last ? num(last.amount) : 0;
      await client.query(`
        INSERT INTO cash_balance_log (amount, change_amount, change_type, description, counterparty_name)
        VALUES ($1, 50000, 'income', 'Сдача выручки', 'ИВАНОВ СЕНТИНЕЛ')
      `, [cur + 50000]);

      const after = await calcPmBalance(client, u.id);
      const { rows: logAfter } = await client.query(`SELECT count(*)::int AS n FROM cash_balance_log`);
      const { rows: adjRows } = await client.query(
        `SELECT count(*)::int AS n FROM cash_holder_adjustments WHERE user_id = $1`, [u.id]
      );

      check('A11 движение сейфа записалось в cash_balance_log',
        logAfter[0].n === logBefore[0].n + 1);
      check('A11 личный баланс сотрудника не изменился',
        Math.abs(after.balance - before.balance) < 0.01);
      check('A11 личных корректировок не появилось', adjRows[0].n === 0);
    });

    // ────────────────────────────────────────────────────────────────
    // A12 — анти-двойник: одна трата = один дебит
    // ────────────────────────────────────────────────────────────────
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'SENTINEL A12 PM');
      const w = await makeWork(client, u.id, 'SENTINEL A12 WORK');
      await makeRequest(client, u.id, 20000, 'received', {
        issuedAt: new Date().toISOString(), issuedAmount: 20000, workId: w.id,
      });
      const before = await calcPmBalance(client, u.id);
      await insertHolderWorkExpense(client, {
        workId: w.id, amount: 4000, description: 'инструмент',
        paidBy: u.id, createdBy: u.id,
      });
      const after = await calcPmBalance(client, u.id);
      const delta = before.balance - after.balance;
      check('A12 одна трата 4 000 списала ровно 4 000 (не 8 000)',
        Math.abs(delta - 4000) < 0.01, `delta=${delta}`);
    });

    // ────────────────────────────────────────────────────────────────
    // Структура: нужные объекты БД существуют
    // ────────────────────────────────────────────────────────────────
    const { rows: schema } = await client.query(`
      SELECT
        (SELECT to_regclass('public.cash_holder_adjustments') IS NOT NULL) AS adj_table,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_name='cash_balance_log'
            AND column_name IN ('counterparty_name','counterparty_user_id')) AS cp_cols
    `);
    check('Схема: cash_holder_adjustments существует', schema[0].adj_table === true);
    check('Схема: атрибуция «кто принёс/забрал» в cash_balance_log',
      schema[0].cp_cols === 2, `cols=${schema[0].cp_cols}`);

  } finally {
    client.release();
    await pool.end();
  }

  const pass = results.filter(r => r.ok).length;
  const fail = results.length - pass;
  console.log(`\n=== ИТОГО: ${pass}/${results.length} PASS, ${fail} FAIL ===\n`);

  if (fail > 0) {
    for (const r of results.filter(x => !x.ok)) {
      console.log(`FAIL: ${r.name} — ${r.detail || ''}`);
    }
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('SENTINEL CRASH:', e);
  process.exit(2);
});
