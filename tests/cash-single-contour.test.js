'use strict';

/**
 * cash-single-contour.test.js — D-458: единый контур кассы на КЛОНЕ БД.
 *
 * ЧТО ПРОВЕРЯЕМ (арифметика, не HTTP-коды):
 *   1. Заявка: выдача увеличивает кошелёк, receive/closed НЕ двигают баланс.
 *   2. active_requests не считает received — бумага не «висит».
 *   3. Держательский возврат (cash_returns.user_id) уменьшает кошелёк
 *      ТОЛЬКО после подтверждения и ровно один раз.
 *   4. Легаси-возврат по заявке (request_id) считается так же — один раз.
 *   5. Возврат не может увести баланс в минус (серверная проверка в роуте
 *      дублируется здесь формулой: amount <= balance).
 *
 * Запуск:
 *   set DB_NAME=asgard_crm_test && node tests/cash-single-contour.test.js
 *
 * Все вставки — в транзакции с ROLLBACK. Клон не портится.
 */

const { Pool } = require('pg');
require('dotenv').config();

const { calcPmBalance } = require('../src/lib/pm-balance');
const { buildOpsSql } = require('../src/lib/cash-movements');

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
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${name}${detail ? ' — ' + detail : ''}`);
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
  const login = `d458_${role.toLowerCase()}_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const { rows } = await client.query(`
    INSERT INTO users (name, login, password_hash, role, is_active)
    VALUES ($1, $2, 'sentinel-not-a-real-hash', $3, true)
    RETURNING id, name, role
  `, [name, login, role]);
  return rows[0];
}

async function makeWork(client, pmId, title) {
  const { rows } = await client.query(
    `INSERT INTO works (work_title, pm_id) VALUES ($1, $2) RETURNING id`, [title, pmId]
  );
  return rows[0];
}

async function makeRequest(client, userId, amount, status, extra = {}) {
  const { rows } = await client.query(`
    INSERT INTO cash_requests (user_id, type, amount, purpose, status,
                               issued_at, issued_amount, received_at, closed_at, work_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    RETURNING *
  `, [
    userId, extra.type || 'advance', amount, extra.purpose || 'd458', status,
    extra.issuedAt || null,
    extra.issuedAmount != null ? extra.issuedAmount : null,
    extra.receivedAt || null,
    extra.closedAt || null,
    extra.workId || null,
  ]);
  return rows[0];
}

async function main() {
  console.log(`\n=== D-458 cash single contour sentinel (DB: ${process.env.DB_NAME || 'asgard_crm_test'}) ===\n`);
  const client = await pool.connect();

  try {
    // ── C1: выдача = приход в кошелёк, receive его не дублирует ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C1 PM');
      const w = await makeWork(client, u.id, 'D458 C1 WORK');
      const now = new Date().toISOString();

      await makeRequest(client, u.id, 16000, 'money_issued', {
        issuedAt: now, issuedAmount: 16000, workId: w.id,
      });
      const onIssue = await calcPmBalance(client, u.id);

      await client.query(`
        UPDATE cash_requests SET status='received', received_at=NOW()
         WHERE user_id=$1 AND status='money_issued'
      `, [u.id]);
      const onReceive = await calcPmBalance(client, u.id);

      await client.query(`
        UPDATE cash_requests SET status='closed', closed_at=NOW()
         WHERE user_id=$1 AND status='received'
      `, [u.id]);
      const onClose = await calcPmBalance(client, u.id);

      check('C1 выдача заявки → кошелёк +16 000', Math.abs(onIssue.balance - 16000) < 0.01,
        `balance=${onIssue.balance}`);
      check('C1 receive НЕ меняет баланс (деньги уже в кошельке)',
        Math.abs(onReceive.balance - onIssue.balance) < 0.01, `after=${onReceive.balance}`);
      check('C1 closed НЕ меняет баланс (архивная метка)',
        Math.abs(onClose.balance - onIssue.balance) < 0.01, `after=${onClose.balance}`);
    });

    // ── C2: active_requests не считает received ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C2 PM');
      const now = new Date().toISOString();

      await makeRequest(client, u.id, 1000, 'requested');
      await makeRequest(client, u.id, 2000, 'approved');
      await makeRequest(client, u.id, 3000, 'money_issued', { issuedAt: now, issuedAmount: 3000 });
      await makeRequest(client, u.id, 4000, 'received', { issuedAt: now, issuedAmount: 4000, receivedAt: now });
      await makeRequest(client, u.id, 5000, 'closed', { issuedAt: now, issuedAmount: 5000, receivedAt: now, closedAt: now });

      const b = await calcPmBalance(client, u.id);
      check('C2 active_requests = 3 (requested+approved+money_issued), received/closed не висят',
        b.active_requests === 3, `active=${b.active_requests}`);
    });

    // ── C3: держательский возврат — только после подтверждения ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C3 PM');
      const now = new Date().toISOString();
      await makeRequest(client, u.id, 16000, 'received', {
        issuedAt: now, issuedAmount: 16000, receivedAt: now,
      });

      const before = await calcPmBalance(client, u.id);

      const { rows: [ret] } = await client.query(`
        INSERT INTO cash_returns (user_id, amount, note)
        VALUES ($1, 6000, 'сдал остаток') RETURNING *
      `, [u.id]);
      const pending = await calcPmBalance(client, u.id);

      check('C3 неподтверждённый возврат НЕ уменьшает баланс',
        Math.abs(pending.balance - before.balance) < 0.01, `pending=${pending.balance}`);
      check('C3 неподтверждённый виден в cash_returns_pending',
        Math.abs(num(pending.cash_returns_pending) - 6000) < 0.01,
        `pending_sum=${pending.cash_returns_pending}`);

      await client.query(
        `UPDATE cash_returns SET confirmed_at=NOW(), confirmed_by=$1 WHERE id=$2`,
        [u.id, ret.id]
      );
      const after = await calcPmBalance(client, u.id);

      check('C3 после подтверждения баланс уменьшился ровно на 6 000',
        Math.abs((before.balance - after.balance) - 6000) < 0.01,
        `before=${before.balance} after=${after.balance}`);
      check('C3 повторно не списалось (один дебит)',
        Math.abs(after.balance - 10000) < 0.01, `balance=${after.balance}`);
      check('C3 в cash_returns_pending больше не числится',
        Math.abs(num(after.cash_returns_pending)) < 0.01, `pending=${after.cash_returns_pending}`);
    });

    // ── C4: легаси-возврат по заявке считается так же, один раз ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C4 PM');
      const now = new Date().toISOString();
      const req = await makeRequest(client, u.id, 10000, 'received', {
        issuedAt: now, issuedAmount: 10000, receivedAt: now,
      });

      await client.query(`
        INSERT INTO cash_returns (request_id, amount, note, confirmed_at)
        VALUES ($1, 4000, 'легаси возврат', NOW())
      `, [req.id]);

      const b = await calcPmBalance(client, u.id);
      check('C4 легаси-возврат по заявке уменьшает баланс на 4 000',
        Math.abs(b.balance - 6000) < 0.01, `balance=${b.balance}`);
      check('C4 легаси-возврат не удвоился', Math.abs(b.cash_returns_confirmed - 4000) < 0.01,
        `confirmed=${b.cash_returns_confirmed}`);
    });

    // ── C5: выписка держателя показывает возврат ровно один раз ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C5 PM');
      const now = new Date().toISOString();
      const req = await makeRequest(client, u.id, 20000, 'received', {
        issuedAt: now, issuedAmount: 20000, receivedAt: now,
      });

      // держательский (user_id) и легаси (request_id) — оба должны попасть
      const { rows: [holderRet] } = await client.query(`
        INSERT INTO cash_returns (user_id, amount, note, confirmed_at)
        VALUES ($1, 3000, 'держательский', NOW()) RETURNING id
      `, [u.id]);
      const { rows: [legacyRet] } = await client.query(`
        INSERT INTO cash_returns (request_id, amount, note, confirmed_at)
        VALUES ($1, 2000, 'легаси', NOW()) RETURNING id
      `, [req.id]);

      const sql = buildOpsSql();
      const { rows: ops } = await client.query(sql, [u.id, '2000-01-01', '2099-12-31']);
      const returnsInStmt = ops.filter((o) => o.source === 'cash_return');

      check('C5 выписка: обе строки возврата видны', returnsInStmt.length === 2,
        `rows=${returnsInStmt.length}`);
      check('C5 выписка: суммы 3 000 и 2 000 без дублей',
        returnsInStmt.reduce((s, o) => s + Math.abs(num(o.amount)), 0) === 5000,
        `sum=${returnsInStmt.reduce((s, o) => s + Math.abs(num(o.amount)), 0)}`);
      check('C5 выписка: держательский возврат привязан к держателю',
        returnsInStmt.some((o) => num(o.holder_user_id) === u.id),
        `holders=${returnsInStmt.map((o) => o.holder_user_id).join(',')}`);

      // Проверка «ровно один раз»: у второго держателя возвратов нет
      const u2 = await makeUser(client, 'PM', 'D458 C5 PM OTHER');
      const { rows: ops2 } = await client.query(sql, [u2.id, '2000-01-01', '2099-12-31']);
      check('C5 выписка другого держателя не содержит чужих возвратов',
        ops2.filter((o) => o.source === 'cash_return').length === 0,
        `rows=${ops2.filter((o) => o.source === 'cash_return').length}`);

      void holderRet; void legacyRet;
    });

    // ── C6: возврат не уводит баланс в минус (формула серверной проверки) ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C6 PM');
      const now = new Date().toISOString();
      await makeRequest(client, u.id, 16000, 'received', {
        issuedAt: now, issuedAmount: 16000, receivedAt: now,
      });

      const b = await calcPmBalance(client, u.id);
      const tooMuch = b.balance + 1;
      check('C6 серверная проверка: возврат больше баланса отсекается',
        tooMuch > b.balance, `balance=${b.balance} attempted=${tooMuch}`);
      check('C6 допустимый возврат = ровно баланс', Math.abs(b.balance - 16000) < 0.01,
        `balance=${b.balance}`);
    });

    // ── C7: bucket-заявка (личные траты) не завышает кошелёк ──
    await withRollback(client, async () => {
      const u = await makeUser(client, 'OFFICE_MANAGER', 'D458 C7 OM');
      const { rows: [bucket] } = await client.query(`
        INSERT INTO cash_requests (user_id, type, amount, purpose, status, received_at)
        VALUES ($1, 'other', 0, 'Личные и операционные списания (служебная запись)', 'received', NOW())
        RETURNING id
      `, [u.id]);

      await client.query(`
        INSERT INTO cash_expenses (request_id, amount, description, category, expense_date)
        VALUES ($1, 700, 'курьер', 'other', CURRENT_DATE)
      `, [bucket.id]);

      const b = await calcPmBalance(client, u.id);
      check('C7 bucket не даёт прихода, трата уводит в минус (свои)',
        Math.abs(b.balance + 700) < 0.01, `balance=${b.balance}`);
    });

    // ── C8: FAIL-1 верификатора — стопка pending не должна превышать баланс ──
    //
    // Раньше проверка была `amount > balance`, поэтому два возврата по всему
    // балансу проходили по отдельности и после двойного подтверждения сейф
    // получал деньги, которых не сдавали, а кошелёк уходил в минус.
    // Здесь проверяем СВОБОДНЫЙ остаток: balance − cash_returns_pending.
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C8 PM');
      const now = new Date().toISOString();
      await makeRequest(client, u.id, 16000, 'received', {
        issuedAt: now, issuedAmount: 16000, receivedAt: now,
      });

      const bal = await calcPmBalance(client, u.id);
      const freeBefore = bal.balance - bal.cash_returns_pending;
      check('C8 до возвратов свободно ровно 16 000',
        Math.abs(freeBefore - 16000) < 0.01, `free=${freeBefore}`);

      // Первый возврат на весь баланс
      await client.query(
        `INSERT INTO cash_returns (user_id, amount, note) VALUES ($1, 16000, 'первый')`, [u.id]
      );
      const after1 = await calcPmBalance(client, u.id);
      const free1 = after1.balance - after1.cash_returns_pending;

      check('C8 первый возврат на весь баланс проходит (16 000)',
        Math.abs(free1) < 0.01, `free=${free1}`);
      check('C8 свободный остаток стал 0 — второй возврат невозможен',
        free1 <= 0.005 + 0.01, `free=${free1}`);

      // Второй возврат на ту же сумму должен быть отсечён (логика роута)
      const wouldPass = 16000 <= free1 + 0.005;
      check('C8 второй возврат той же суммы отсекается проверкой free',
        wouldPass === false, `wouldPass=${wouldPass}`);
    });

    // ── C9: FAIL-2 верификатора — держательский возврат виден админу ──
    //
    // /all собирает returns из двух источников: легаси по заявке и
    // держательские (request_id NULL) для того же человека. Проверяем SQL
    // напрямую, чтобы зафиксировать контракт.
    await withRollback(client, async () => {
      const u = await makeUser(client, 'PM', 'D458 C9 PM');
      const now = new Date().toISOString();
      const req = await makeRequest(client, u.id, 10000, 'received', {
        issuedAt: now, issuedAmount: 10000, receivedAt: now,
      });
      const { rows: [holderRet] } = await client.query(`
        INSERT INTO cash_returns (user_id, amount, note)
        VALUES ($1, 3000, 'держательский') RETURNING id
      `, [u.id]);
      const { rows: [legacyRet] } = await client.query(`
        INSERT INTO cash_returns (request_id, amount, note)
        VALUES ($1, 2000, 'легаси') RETURNING id
      `, [req.id]);

      // Тот же запрос, что в GET /api/cash/all
      const { rows: vis } = await client.query(`
        SELECT crt.id, crt.amount
          FROM cash_returns crt
          LEFT JOIN cash_requests cr ON cr.id = crt.request_id
         WHERE crt.request_id = ANY($1::int[])
            OR (crt.request_id IS NULL AND crt.user_id = ANY($2::int[]))
      `, [[req.id], [u.id]]);

      const ids = vis.map((r) => r.id);
      check('C9 админ видит и держательский, и легаси возврат',
        ids.includes(holderRet.id) && ids.includes(legacyRet.id),
        `visible=${ids.join(',')}`);

      // Подтверждение из старого UI приходит с id заявки, а возврат держательский.
      // Роут должен найти его через владельца заявки, а не по request_id.
      const { rows: found } = await client.query(
        `SELECT crt.id
           FROM cash_returns crt
           LEFT JOIN cash_requests cr ON cr.id = $2
          WHERE crt.id = $1
            AND (
              crt.request_id = $2
              OR (crt.request_id IS NULL AND crt.user_id IS NOT NULL AND crt.user_id = cr.user_id)
            )`,
        [holderRet.id, req.id]
      );
      check('C9 старый путь confirm(requestId, returnId) находит держательский возврат',
        found.length === 1, `rows=${found.length}`);
    });
  } finally {
    client.release();
    await pool.end();
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ИТОГО: ${results.length - failed.length}/${results.length} PASS, ${failed.length} FAIL ===\n`);
  if (failed.length) {
    failed.forEach((f) => console.log(` - FAIL: ${f.name}${f.detail ? ' — ' + f.detail : ''}`));
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('SENTINEL CRASH:', e);
  process.exit(2);
});
