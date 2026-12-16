'use strict';
/**
 * audit_d560l_verifier.js — НЕЗАВИСИМЫЙ L3-аудит цепочки оплаты (седьмой проход, 13.12.2026).
 *
 * Написан аудитором, а не исполнителем. Существующие tools/verify_d560*.js
 * НЕ используются: они принадлежат исполнителю, доверять их ассертам нельзя.
 *
 * Принцип каждой проверки:
 *   1) создаём СВОЮ строку payment_invoices (чужое не трогаем);
 *   2) выполняем атаку через реальный HTTP;
 *   3) читаем ФАКТИЧЕСКОЕ состояние строки ИЗ БД (не только HTTP-код);
 *   4) удаляем свою строку и всё, что она породила.
 *
 * Запуск:  node tools/audit_d560l_verifier.js
 * Среда:   клон asgard_crm_clone + приложение-двойник на 127.0.0.1:3100.
 */

const path = require('path');
try { require('dotenv').config({ path: path.join(process.cwd(), '.env') }); } catch (_) { /* dotenv не обязателен */ }

const fs = require('fs');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.env.AUDIT_BASE_URL || 'http://127.0.0.1:3100';
const DB_URL = process.env.AUDIT_DB_URL || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const MARK = 'AUDIT-D560L-' + Date.now().toString(36).toUpperCase();

const pool = new Pool({ connectionString: DB_URL });

let pass = 0;
let fail = 0;
const FAILS = [];
const CREATED_IDS = [];
const CREATED_DOC_IDS = [];
const CREATED_DR_IDS = [];
let seq = 0;

function check(name, cond, evidence) {
  if (cond) {
    pass++;
    console.log('PASS  | ' + name + ' | ' + evidence);
  } else {
    fail++;
    FAILS.push({ name, evidence });
    console.log('FAIL  | ' + name + ' | ' + evidence);
  }
}

function note(name, evidence) {
  console.log('NOTE  | ' + name + ' | ' + evidence);
}

// ─── HTTP ───────────────────────────────────────────────────────────────────
async function call(method, url, token, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: Object.assign(
      { 'content-type': 'application/json' },
      token ? { authorization: 'Bearer ' + token } : {}
    ),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text.slice(0, 300) }; }
  return { status: res.status, data };
}

const q = (sql, params) => pool.query(sql, params);

// ─── Свои строки ────────────────────────────────────────────────────────────
/**
 * Вставляет СВОЮ строку payment_invoices. Все следы денег — параметрами.
 */
async function mk(over) {
  const o = over || {};
  const name = MARK + '-' + (++seq);
  const { rows } = await q(
    `INSERT INTO payment_invoices
       (supplier_name, amount, created_by, status, payment_status, submitted_at,
        pp_number, pp_date, pp_file_path, pp_file_name, payment_doc_id,
        payment_comment, dir_comment, file_path, file_name,
        line_items_json, doc_registry_id, approval_expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6,
             $7, $8::date, $9, $10, $11,
             $12, $13, $14, $15,
             $16::jsonb, $17, $18::timestamptz, COALESCE($19::timestamptz, NOW()))
     RETURNING id`,
    [
      o.supplier_name || name,
      o.amount != null ? o.amount : 5000,
      o.created_by || USERS.owner.id,
      o.status || 'pending_payment',
      o.payment_status === undefined ? 'pending_payment' : o.payment_status,
      o.submitted_at === undefined ? new Date() : o.submitted_at,
      o.pp_number === undefined ? null : o.pp_number,
      o.pp_date === undefined ? null : o.pp_date,
      o.pp_file_path === undefined ? null : o.pp_file_path,
      o.pp_file_name === undefined ? null : o.pp_file_name,
      o.payment_doc_id === undefined ? null : o.payment_doc_id,
      o.payment_comment === undefined ? null : o.payment_comment,
      o.dir_comment === undefined ? null : o.dir_comment,
      o.file_path === undefined ? null : o.file_path,
      o.file_name === undefined ? null : o.file_name,
      JSON.stringify(o.line_items_json || [{ name: 'Позиция', qty: 1, price: o.amount != null ? o.amount : 5000, sum: o.amount != null ? o.amount : 5000 }]),
      o.doc_registry_id === undefined ? null : o.doc_registry_id,
      o.approval_expires_at === undefined ? null : o.approval_expires_at,
      o.created_at === undefined ? null : o.created_at
    ]
  );
  const id = rows[0].id;
  CREATED_IDS.push(id);
  return id;
}

async function mkDocument(label) {
  const filename = 'audit-d560l-' + Date.now() + '-' + (++seq) + '.pdf';
  const { rows } = await q(
    `INSERT INTO documents (filename, original_name, uploaded_by, type)
     VALUES ($1, $2, $3, 'invoice') RETURNING id`,
    [filename, label || filename, USERS.admin.id]
  );
  CREATED_DOC_IDS.push(rows[0].id);
  return { id: rows[0].id, filename };
}

async function mkDocRegistry(paymentInvoiceId) {
  const { rows } = await q(
    `INSERT INTO doc_registry (dir, counterparty_name, amount_gross, doc_owner_id, created_by, payment_invoice_id, package_type)
     VALUES ('in', $1, $2, $3, $3, $4, 'invoice') RETURNING id`,
    [MARK + '-DR-' + (++seq), 5000, USERS.owner.id, paymentInvoiceId]
  );
  CREATED_DR_IDS.push(rows[0].id);
  return rows[0].id;
}

async function readPay(id) {
  const { rows } = await q(
    `SELECT id, status, payment_status, amount, pp_number, pp_date, pp_file_path,
            payment_doc_id, payment_comment, dir_comment, doc_registry_id
       FROM payment_invoices WHERE id=$1`, [id]
  );
  return rows[0] || null;
}

const exists = async (id) => !!(await readPay(id));

// ─── Пользователи и токены ──────────────────────────────────────────────────
const USERS = {};
function tok(u) {
  return jwt.sign({ id: u.id, role: u.role, name: u.name, login: u.login || u.name }, SECRET, { expiresIn: '2h' });
}

async function loadUsers() {
  const want = [
    ['owner', ['OFFICE_MANAGER', 'PROC', 'PM', 'HEAD_PM']],
    ['buh', ['BUH', 'BUH_MAIN', 'ACCOUNTANT']],
    ['dir', ['DIRECTOR_GEN', 'DIRECTOR', 'DIRECTOR_COMM']],
    ['admin', ['ADMIN']]
  ];
  for (const [key, roles] of want) {
    const { rows } = await q(
      `SELECT id, role, name FROM users
        WHERE is_active = true AND role = ANY($1::text[])
        ORDER BY array_position($1::text[], role), id LIMIT 1`, [roles]
    );
    if (!rows[0]) throw new Error('нет активного пользователя с ролью ' + roles.join('/'));
    USERS[key] = rows[0];
  }
}

const T = () => ({
  owner: tok(USERS.owner),
  buh: tok(USERS.buh),
  dir: tok(USERS.dir),
  admin: tok(USERS.admin)
});

// ─── Базовая линия (что откатывать) ─────────────────────────────────────────
const BASE_LINE = {};
async function snapshotBaseline() {
  BASE_LINE.cashLog = (await q('SELECT COALESCE(MAX(id),0) AS m FROM cash_balance_log')).rows[0].m;
  BASE_LINE.notif = (await q('SELECT COALESCE(MAX(id),0) AS m FROM notifications')).rows[0].m;
  BASE_LINE.audit = (await q('SELECT COALESCE(MAX(id),0) AS m FROM audit_log')).rows[0].m;
  try {
    BASE_LINE.apprComm = (await q('SELECT COALESCE(MAX(id),0) AS m FROM approval_comments')).rows[0].m;
  } catch (_) { BASE_LINE.apprComm = null; }
  try {
    BASE_LINE.drAudit = (await q('SELECT COALESCE(MAX(id),0) AS m FROM doc_registry_audit')).rows[0].m;
  } catch (_) { BASE_LINE.drAudit = null; }
  BASE_LINE.cashBalance = (await q(
    'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
}

async function cleanup() {
  try {
    // doc_registry, порождённые моими счетами (afterPaid / attach-invoice)
    await q(`DELETE FROM doc_registry_audit WHERE doc_id IN
              (SELECT id FROM doc_registry WHERE payment_invoice_id = ANY($1::int[])
                 OR counterparty_name LIKE $2)`, [CREATED_IDS.length ? CREATED_IDS : [0], MARK + '%']).catch(() => null);
    await q(`DELETE FROM doc_registry WHERE payment_invoice_id = ANY($1::int[]) OR counterparty_name LIKE $2`,
      [CREATED_IDS.length ? CREATED_IDS : [0], MARK + '%']).catch(() => null);
    if (CREATED_DR_IDS.length) {
      await q(`DELETE FROM doc_registry_audit WHERE doc_id = ANY($1::int[])`, [CREATED_DR_IDS]).catch(() => null);
      await q(`DELETE FROM doc_registry WHERE id = ANY($1::int[])`, [CREATED_DR_IDS]).catch(() => null);
    }
    if (CREATED_IDS.length) {
      await q(`DELETE FROM payment_invoices WHERE id = ANY($1::int[])`, [CREATED_IDS]).catch(() => null);
    }
    if (CREATED_DOC_IDS.length) {
      await q(`DELETE FROM documents WHERE id = ANY($1::int[])`, [CREATED_DOC_IDS]).catch(() => null);
    }
    // шум, который породили уведомления/аудит/касса
    await q('DELETE FROM notifications WHERE id > $1', [BASE_LINE.notif]).catch(() => null);
    await q('DELETE FROM audit_log WHERE id > $1', [BASE_LINE.audit]).catch(() => null);
    if (BASE_LINE.apprComm != null) {
      await q('DELETE FROM approval_comments WHERE id > $1', [BASE_LINE.apprComm]).catch(() => null);
    }
    // касса: вернуть ровно тот баланс, что был до прогона
    if (BASE_LINE.cashBalance && BASE_LINE.cashBalance.amount != null) {
      /* D-560r (13.12.2026): здесь стояло `change_amount = 0` при изменении
         `amount`. Журнал кассы перестаёт сходиться: строка утверждает «баланс
         стал X», но изменение записано нулевым, и инвариант
         `amount = prev + change_amount` рвётся навсегда. Именно эти строки
         ломали проверку цепочки в `_audit_r13_repro` (37 «расхождений», все —
         от audit_restore с нулевым change_amount). Пишем РЕАЛЬНУЮ дельту. */
      const prevRow = (await q(
        'SELECT amount FROM cash_balance_log ORDER BY id DESC LIMIT 1')).rows[0];
      const prevAmt = prevRow ? Number(prevRow.amount) : 0;
      const target = Number(BASE_LINE.cashBalance.amount);
      const delta = Math.round((target - prevAmt) * 100) / 100;
      if (delta !== 0) {
        await q(
          `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, user_id)
           VALUES ($1, $2, 'audit_restore', $3, $4)`,
          [target, delta, 'audit_d560l: восстановление баланса после аудита', USERS.admin.id]
        ).catch(() => null);
      }
    }
  } catch (e) {
    console.error('cleanup error:', e.message);
  }
}

// ─── Проверки ───────────────────────────────────────────────────────────────

const PAID_STATUSES = ['paid', 'cash_issued', 'cash_received', 'expense_reported'];

async function main() {
  await loadUsers();
  const h = await call('GET', '/api/health', null);
  if (h.status !== 200) throw new Error('клон не отвечает на /api/health: HTTP ' + h.status);
  console.log('clone: ' + BASE + '  db: ' + DB_URL);
  console.log('users: ' + Object.entries(USERS).map(([k, u]) => k + '#' + u.id + '/' + u.role).join(' '));
  console.log('');

  await snapshotBaseline();
  const t = T();

  // ═══ A. pay-bank (очередь оплаты, банк) ═══════════════════════════════════
  const A_VARIANTS = [
    ['A1 payment_status=paid', { payment_status: 'paid', status: 'pending_payment' }],
    ['A2 payment_status=cash_issued', { payment_status: 'cash_issued' }],
    ['A3 payment_status=cash_received', { payment_status: 'cash_received' }],
    ['A4 payment_status=expense_reported', { payment_status: 'expense_reported' }],
    ['A5 status=paid', { status: 'paid', payment_status: 'pending_payment' }],
    ['A6 pp_number заполнен', { pp_number: 'ПП-L3-001' }],
    ['A7 pp_date заполнен', { pp_date: '2026-12-01' }],
    ['A8 pp_file_path заполнен', { pp_file_path: 'uploads/payment-invoices/audit-pp.pdf' }],
    ['A9 payment_doc_id заполнен', { payment_doc_id: '__DOC__' }]
  ];
  for (const [label, over] of A_VARIANTS) {
    const o = Object.assign({}, over);
    let docId = null;
    if (o.payment_doc_id === '__DOC__') {
      const d = await mkDocument('платёжка ' + label);
      docId = d.id;
      o.payment_doc_id = docId;
    }
    const id = await mk(o);
    const r = await call('POST', '/api/payment-invoices/' + id + '/pay-bank', t.buh, { comment: 'аудит' });
    const row = await readPay(id);
    const okStatus = r.status === 409 && (r.data && (r.data.code === 'pay_bank_paid_forbidden' || /уже оплачен/i.test(r.data.error || '')));
    const expectPs = o.payment_status === undefined ? 'pending_payment' : o.payment_status;
    const okDb = row && row.status === (o.status || 'pending_payment') && row.payment_status === expectPs
      && Number(row.amount) === 5000;
    check('pay-bank блокируется: ' + label, okStatus && okDb,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД status=${row && row.status} payment_status=${row && row.payment_status} amount=${row && row.amount}`);
  }

  // A10 — контроль: чистый счёт оплатить МОЖНО (иначе барьер «глухой»)
  {
    const id = await mk({ payment_comment: 'Причина возврата от бухгалтерии' });
    const r = await call('POST', '/api/payment-invoices/' + id + '/pay-bank', t.buh, { comment: '' });
    const row = await readPay(id);
    check('pay-bank контроль: чистый счёт оплачивается (200)',
      r.status === 200 && row && row.status === 'paid' && row.payment_status === 'paid',
      `HTTP ${r.status}; БД status=${row && row.status} payment_status=${row && row.payment_status}`);
    check('pay-bank: payment_comment не затирается пустой строкой (COALESCE)',
      row && String(row.payment_comment || '').includes('Причина возврата'),
      `payment_comment="${row && row.payment_comment}"`);
    const r2 = await call('POST', '/api/payment-invoices/' + id + '/pay-bank', t.buh, { comment: 'второй раз' });
    const row2 = await readPay(id);
    check('pay-bank: повторная оплата того же счёта блокируется',
      r2.status === 409 && row2 && row2.status === 'paid',
      `HTTP ${r2.status} ${JSON.stringify(r2.data && r2.data.code)}; БД status=${row2 && row2.status}`);
  }

  // ═══ B. approvalService.payByBankTransfer ════════════════════════════════
  for (const [label, over] of [
    ['B1 cash_issued', { payment_status: 'cash_issued' }],
    ['B2 pp_number', { pp_number: 'ПП-L3-002' }],
    ['B3 payment_doc_id', { payment_doc_id: '__DOC__' }]
  ]) {
    const o = Object.assign({}, over);
    if (o.payment_doc_id === '__DOC__') o.payment_doc_id = (await mkDocument('платёжка ' + label)).id;
    const expectPs = o.payment_status === undefined ? 'pending_payment' : o.payment_status;
    const id = await mk(o);
    const r = await call('POST', '/api/approval/payment_invoices/' + id + '/pay-bank', t.buh, { comment: 'аудит' });
    const row = await readPay(id);
    check('approval/pay-bank блокируется: ' + label,
      r.status === 409 && row && row.status === 'pending_payment' && row.payment_status === expectPs,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД status=${row && row.status} payment_status=${row && row.payment_status}`);
  }

  // ═══ C. issueCash ════════════════════════════════════════════════════════
  const cashBefore = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
  for (const [label, over] of [
    ['C1 банк уже прошёл (pp_number)', { pp_number: 'ПП-L3-003' }],
    ['C2 уже выданы наличные', { payment_status: 'cash_issued' }],
    ['C3 статус paid', { status: 'paid', payment_status: 'paid' }],
    ['C4 payment_doc_id', { payment_doc_id: '__DOC__' }]
  ]) {
    const o = Object.assign({}, over);
    if (o.payment_doc_id === '__DOC__') o.payment_doc_id = (await mkDocument('платёжка ' + label)).id;
    const expectPs = o.payment_status === undefined ? 'pending_payment' : o.payment_status;
    const id = await mk(o);
    const r = await call('POST', '/api/approval/payment_invoices/' + id + '/issue-cash', t.buh, { amount: 100, comment: 'аудит' });
    const row = await readPay(id);
    const cashAfter = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    const cashSame = Number(cashAfter.amount) === Number(cashBefore.amount);
    check('issue-cash блокируется: ' + label,
      r.status === 409 && row && row.payment_status === expectPs && cashSame,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД payment_status=${row && row.payment_status}; касса ${cashBefore.amount} -> ${cashAfter.amount}`);
  }

  // C5 — контроль: чистая выдача наличных работает, касса списывается, related_request_id = NULL
  {
    const id = await mk({ amount: 5000 });
    const balBefore = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    const r = await call('POST', '/api/approval/payment_invoices/' + id + '/issue-cash', t.buh, { amount: 100, comment: 'аудит-контроль' });
    const row = await readPay(id);
    const lastLog = (await q('SELECT amount, change_amount, related_request_id FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    check('issue-cash контроль: чистая выдача проходит (200)',
      r.status === 200 && row && row.payment_status === 'cash_issued',
      `HTTP ${r.status}; БД payment_status=${row && row.payment_status}`);
    check('issue-cash: касса списана ровно на сумму, related_request_id = NULL',
      lastLog && Number(lastLog.change_amount) === -100 && lastLog.related_request_id === null
        && Number(lastLog.amount) === Number(balBefore.amount) - 100,
      `лог: change_amount=${lastLog && lastLog.change_amount} related_request_id=${lastLog && lastLog.related_request_id} amount=${lastLog && lastLog.amount} (было ${balBefore.amount})`);
  }

  // ═══ D. withdraw ═════════════════════════════════════════════════════════
  for (const [label, over] of [
    ['D1 оплачен банком', { status: 'awaiting_dir', payment_status: 'paid' }],
    ['D2 наличные выданы', { status: 'awaiting_dir', payment_status: 'cash_issued' }],
    ['D3 pp_number', { status: 'awaiting_dir', pp_number: 'ПП-L3-004' }],
    ['D4 payment_doc_id', { status: 'awaiting_dir', payment_doc_id: '__DOC__' }],
    ['D5 status=paid', { status: 'paid', payment_status: 'pending_payment' }]
  ]) {
    const o = Object.assign({}, over);
    if (o.payment_doc_id === '__DOC__') o.payment_doc_id = (await mkDocument('платёжка ' + label)).id;
    const id = await mk(o);
    const r = await call('POST', '/api/payment-invoices/' + id + '/withdraw', t.owner, {});
    const row = await readPay(id);
    check('withdraw блокируется: ' + label,
      r.status === 409 && row && row.status === o.status,
      `HTTP ${r.status} ${JSON.stringify(r.data && r.data.code)}; БД status=${row && row.status} (ожидался ${o.status})`);
  }
  {
    const id = await mk({ status: 'awaiting_dir', payment_status: null });
    const r = await call('POST', '/api/payment-invoices/' + id + '/withdraw', t.owner, {});
    const row = await readPay(id);
    check('withdraw контроль: чистый счёт отзывается в draft',
      r.status === 200 && row && row.status === 'draft',
      `HTTP ${r.status}; БД status=${row && row.status}`);
  }

  // ═══ E. submit ═══════════════════════════════════════════════════════════
  for (const [label, over] of [
    ['E1 наличные выданы', { payment_status: 'cash_issued' }],
    ['E2 pp_number', { pp_number: 'ПП-L3-005' }],
    ['E3 payment_doc_id', { payment_doc_id: '__DOC__' }]
  ]) {
    const o = Object.assign({ status: 'draft', payment_status: null, submitted_at: null, file_path: 'uploads/payment-invoices/audit.pdf', file_name: 'audit.pdf' }, over);
    if (o.payment_doc_id === '__DOC__') o.payment_doc_id = (await mkDocument('платёжка ' + label)).id;
    const id = await mk(o);
    const r = await call('POST', '/api/payment-invoices/submit', t.owner, { ids: [id] });
    const row = await readPay(id);
    const skipped = r.data && Array.isArray(r.data.skipped) && r.data.skipped.some(s => Number(s.id) === Number(id) && s.reason === 'paid_forbidden');
    check('submit пропускает счёт со следом денег: ' + label,
      skipped && row && row.status === 'draft' && row.payment_status === o.payment_status,
      `HTTP ${r.status} skipped=${JSON.stringify(r.data && r.data.skipped)}; БД status=${row && row.status} payment_status=${row && row.payment_status}`);
  }
  {
    // Контроль: маршрут живой и обрабатывает чистый черновик. Специально
    // уводим его в отказ по другому правилу (расход без объекта работ),
    // чтобы не разослать письмо директорам на клоне.
    const id = await mk({ status: 'draft', payment_status: null, submitted_at: null,
      file_path: 'uploads/payment-invoices/audit.pdf', file_name: 'audit.pdf' });
    await q(`UPDATE payment_invoices SET spend_kind='work', work_id=NULL WHERE id=$1`, [id]);
    const r = await call('POST', '/api/payment-invoices/submit', t.owner, { ids: [id] });
    const row = await readPay(id);
    const skipped = r.data && Array.isArray(r.data.skipped) && r.data.skipped.find(s => Number(s.id) === Number(id));
    check('submit контроль: маршрут обрабатывает чистый черновик (отказ не paid_forbidden)',
      r.status === 200 && skipped && skipped.reason !== 'paid_forbidden' && row && row.status === 'draft',
      `HTTP ${r.status} skipped=${JSON.stringify(r.data && r.data.skipped)}; БД status=${row && row.status}`);
  }

  // ═══ F. recognize (OCR) ══════════════════════════════════════════════════
  for (const [label, over] of [
    ['F1 оплачен', { payment_status: 'paid' }],
    ['F2 наличные выданы', { payment_status: 'cash_issued' }]
  ]) {
    const id = await mk(Object.assign({ file_path: 'uploads/payment-invoices/audit.pdf', file_name: 'audit.pdf', amount: 5000 }, over));
    const r = await call('POST', '/api/payment-invoices/' + id + '/recognize', t.owner, {});
    const row = await readPay(id);
    check('recognize блокируется: ' + label,
      r.status === 409 && row && Number(row.amount) === 5000,
      `HTTP ${r.status} ${JSON.stringify(r.data && r.data.code)}; БД amount=${row && row.amount}`);
  }
  {
    const id = await mk({ status: 'draft', payment_status: null, file_path: 'uploads/payment-invoices/no-such-file.pdf', file_name: 'x.pdf' });
    const r = await call('POST', '/api/payment-invoices/' + id + '/recognize', t.owner, {});
    check('recognize контроль: для чистого счёта гейт не срабатывает (доходит до файла)',
      r.status !== 409,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}`);
  }

  // ═══ G. cleanup-drafts ═══════════════════════════════════════════════════
  {
    const old = new Date(Date.now() - 200 * 3600 * 1000);
    const id = await mk({ status: 'draft', payment_status: null, submitted_at: null, pp_number: 'ПП-L3-006', created_at: old });
    const r = await call('POST', '/api/payment-invoices/cleanup-drafts', t.admin, { hours: 24 });
    const row = await readPay(id);
    check('cleanup-drafts не закрывает черновик со следом денег',
      row && row.status === 'draft',
      `HTTP ${r.status} ${JSON.stringify(r.data)}; БД status=${row && row.status}`);
  }
  {
    const old = new Date(Date.now() - 200 * 3600 * 1000);
    const id = await mk({ status: 'draft', payment_status: null, submitted_at: null, created_at: old });
    const r = await call('POST', '/api/payment-invoices/cleanup-drafts', t.admin, { hours: 24 });
    const row = await readPay(id);
    check('cleanup-drafts контроль: старый чистый черновик закрывается',
      row && row.status === 'rejected',
      `HTTP ${r.status} closed=${JSON.stringify(r.data && r.data.closed)}; БД status=${row && row.status}`);
  }

  // ═══ H. doc-approval-ttl.archiveExpired ══════════════════════════════════
  {
    const ttl = require('../src/services/doc-approval-ttl');
    const past = new Date(Date.now() - 48 * 3600 * 1000);
    const logShim = { info() {}, warn() {}, error() {} };
    const idPay = await mk({ status: 'awaiting_dir', payment_status: 'cash_issued', approval_expires_at: past });
    const idPp = await mk({ status: 'awaiting_dir', payment_status: 'pending_payment', pp_number: 'ПП-L3-007', approval_expires_at: past });
    const idDoc = await mk({ status: 'awaiting_dir', payment_status: 'pending_payment', payment_doc_id: (await mkDocument('ttl')).id, approval_expires_at: past });
    const idClean = await mk({ status: 'awaiting_dir', payment_status: 'pending_payment', approval_expires_at: past });
    const res = await ttl.archiveExpired(pool, logShim);
    const rPay = await readPay(idPay);
    const rPp = await readPay(idPp);
    const rDoc = await readPay(idDoc);
    const rClean = await readPay(idClean);
    check('TTL не трогает счёт с наличными',
      rPay && rPay.status === 'awaiting_dir',
      `archiveExpired=${JSON.stringify(res)}; БД status=${rPay && rPay.status}`);
    check('TTL не трогает счёт с pp_number',
      rPp && rPp.status === 'awaiting_dir',
      `БД status=${rPp && rPp.status}`);
    check('TTL не трогает счёт с payment_doc_id',
      rDoc && rDoc.status === 'awaiting_dir',
      `БД status=${rDoc && rDoc.status}`);
    check('TTL контроль: чистый просроченный счёт уходит в архив',
      rClean && rClean.status === 'archived',
      `БД status=${rClean && rClean.status}`);
  }

  // ═══ I. dir-reject / dir-approve / rework / question / resubmit ══════════
  {
    // Счёт в очереди директора, но деньги уже прошли: отклонить нельзя.
    const id = await mk({ status: 'awaiting_dir', payment_status: 'cash_issued', dir_comment: 'прежняя причина' });
    const r = await call('POST', '/api/payment-invoices/' + id + '/dir-reject', t.dir, { comment: 'аудит-отклонение' });
    const row = await readPay(id);
    check('dir-reject блокируется на счёте со следом денег',
      r.status === 409 && row && row.status === 'awaiting_dir' && row.dir_comment === 'прежняя причина',
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД status=${row && row.status} dir_comment="${row && row.dir_comment}"`);
  }
  {
    const id = await mk({ status: 'awaiting_dir', payment_status: null });
    const r = await call('POST', '/api/payment-invoices/' + id + '/dir-reject', t.dir, { comment: 'нормальная причина' });
    const row = await readPay(id);
    check('dir-reject контроль: неоплаченный счёт отклоняется',
      r.status === 200 && row && row.status === 'rejected' && row.dir_comment === 'нормальная причина',
      `HTTP ${r.status}; БД status=${row && row.status} dir_comment="${row && row.dir_comment}"`);
  }
  {
    const id = await mk({ status: 'awaiting_dir', payment_status: 'cash_issued' });
    const r = await call('POST', '/api/payment-invoices/' + id + '/dir-approve', t.dir, {});
    const row = await readPay(id);
    check('dir-approve не переводит оплаченный счёт обратно в очередь',
      r.status === 409 || (row && row.status === 'awaiting_dir'),
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД status=${row && row.status}`);
  }
  for (const [label, url, body, token] of [
    ['rework', '/api/approval/payment_invoices/%ID%/rework', { comment: 'аудит' }, t.dir],
    ['question', '/api/approval/payment_invoices/%ID%/question', { comment: 'аудит' }, t.buh],
    ['reject', '/api/approval/payment_invoices/%ID%/reject', { comment: 'аудит' }, t.dir],
    ['resubmit', '/api/approval/payment_invoices/%ID%/resubmit', { comment: 'аудит' }, t.admin]
  ]) {
    const id = await mk({ status: 'awaiting_dir', payment_status: 'paid', dir_comment: 'прежняя' });
    const r = await call('POST', url.replace('%ID%', id), token, body);
    const row = await readPay(id);
    check('approval/' + label + ' блокируется на оплаченном счёте',
      r.status === 409 && row && row.status === 'awaiting_dir',
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД status=${row && row.status}`);
  }

  // ═══ J. DELETE /:id ══════════════════════════════════════════════════════
  for (const [label, over] of [
    ['J1 оплачен', { status: 'paid', payment_status: 'paid' }],
    ['J2 черновик с pp_date', { status: 'draft', payment_status: null, pp_date: '2026-12-02' }],
    ['J3 rework с cash_received', { status: 'rework', payment_status: 'cash_received' }],
    ['J4 rework с payment_doc_id', { status: 'rework', payment_status: null, payment_doc_id: '__DOC__' }]
  ]) {
    const o = Object.assign({}, over);
    if (o.payment_doc_id === '__DOC__') o.payment_doc_id = (await mkDocument('платёжка ' + label)).id;
    const id = await mk(o);
    const r = await call('DELETE', '/api/payment-invoices/' + id, t.owner);
    const still = await exists(id);
    check('DELETE /:id блокируется: ' + label,
      r.status === 409 && still,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; строка в БД=${still}`);
  }
  {
    const id = await mk({ status: 'draft', payment_status: null });
    const r = await call('DELETE', '/api/payment-invoices/' + id, t.owner);
    const still = await exists(id);
    check('DELETE /:id контроль: чистый черновик удаляется',
      r.status === 200 && !still,
      `HTTP ${r.status}; строка в БД=${still}`);
  }

  // ═══ K. POST /drafts/delete ══════════════════════════════════════════════
  {
    const id = await mk({ status: 'draft', payment_status: null, pp_number: 'ПП-L3-008' });
    const r = await call('POST', '/api/payment-invoices/drafts/delete', t.owner, { ids: [id] });
    const still = await exists(id);
    const skipped = r.data && Array.isArray(r.data.skipped) && r.data.skipped.some(s => Number(s.id) === Number(id) && s.reason === 'paid_forbidden');
    check('drafts/delete пропускает черновик со следом денег',
      skipped && still,
      `HTTP ${r.status} skipped=${JSON.stringify(r.data && r.data.skipped)}; строка в БД=${still}`);
  }
  {
    const id = await mk({ status: 'draft', payment_status: null });
    const r = await call('POST', '/api/payment-invoices/drafts/delete', t.owner, { ids: [id] });
    const still = await exists(id);
    check('drafts/delete контроль: чистый черновик удаляется',
      r.status === 200 && !still,
      `HTTP ${r.status}; строка в БД=${still}`);
  }

  // ═══ L. PATCH /:id ═══════════════════════════════════════════════════════
  {
    const id = await mk({ status: 'paid', payment_status: 'paid', amount: 5000 });
    const r = await call('PATCH', '/api/payment-invoices/' + id, t.owner, { amount: 999 });
    const row = await readPay(id);
    check('PATCH /:id не меняет сумму оплаченного счёта',
      r.status === 409 && row && Number(row.amount) === 5000,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД amount=${row && row.amount}`);
  }
  {
    const id = await mk({ status: 'draft', payment_status: 'cash_issued', amount: 5000 });
    const r = await call('PATCH', '/api/payment-invoices/' + id, t.owner, { amount: 999 });
    const row = await readPay(id);
    check('PATCH /:id не меняет сумму черновика со следом денег',
      r.status === 409 && row && Number(row.amount) === 5000,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД amount=${row && row.amount}`);
  }
  {
    const id = await mk({ status: 'draft', payment_status: null, amount: 5000 });
    const r = await call('PATCH', '/api/payment-invoices/' + id, t.owner, { amount: 777 });
    const row = await readPay(id);
    check('PATCH /:id контроль: чистый черновик правится',
      r.status === 200 && row && Number(row.amount) === 777,
      `HTTP ${r.status}; БД amount=${row && row.amount}`);
  }

  // ═══ M. attach-invoice / batches/decide ══════════════════════════════════
  {
    const id = await mk({ status: 'awaiting_invoice', payment_status: 'cash_issued' });
    const r = await call('POST', '/api/payment-invoices/' + id + '/attach-invoice', t.owner,
      { file_path: 'uploads/payment-invoices/audit.pdf', file_name: 'audit.pdf' });
    const row = await readPay(id);
    check('attach-invoice блокируется на счёте со следом денег',
      r.status === 409 && row && row.status === 'awaiting_invoice',
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; БД status=${row && row.status}`);
  }
  {
    const id = await mk({ status: 'awaiting_dir', payment_status: 'paid' });
    const bid = (await q(
      `INSERT INTO payment_batches (created_by, status) VALUES ($1, 'pending') RETURNING id`,
      [USERS.dir.id]
    ).catch(() => ({ rows: [] }))).rows[0];
    if (bid) {
      await q('UPDATE payment_invoices SET batch_id=$1 WHERE id=$2', [bid.id, id]);
      // Роут ждёт approve[] / reject[], а не {decision, ids}.
      const r = await call('POST', '/api/payment-invoices/batches/' + bid.id + '/decide', t.dir,
        { approve: [id], pay_timing: 'immediate' });
      const r2 = await call('POST', '/api/payment-invoices/batches/' + bid.id + '/decide', t.dir,
        { reject: [id], comment: 'аудит' });
      const row = await readPay(id);
      check('batches/decide (approve и reject) не переводит оплаченный счёт в pending_payment',
        row && row.status === 'awaiting_dir' && row.payment_status === 'paid',
        `HTTP approve=${r.status} reject=${r2.status} skipped=${JSON.stringify(r.data && r.data.skipped)}/${JSON.stringify(r2.data && r2.data.skipped)}; БД status=${row && row.status}/${row && row.payment_status}`);
      await q('DELETE FROM payment_batches WHERE id=$1', [bid.id]).catch(() => null);
    } else {
      note('batches/decide', 'не удалось создать payment_batches — пропущено');
    }
  }

  // ═══ N. Потеря платёжной ссылки через DELETE /api/files/:id ═════════════
  /* FK `payment_invoices_payment_doc_id_fkey` → documents(id) с ON DELETE SET NULL
     (pg_constraint.confdeltype='n'). Удаление строки documents (роут
     `src/routes/files.js:1024-1056`) молча обнуляет `payment_invoices.payment_doc_id`
     — платёжная ссылка исчезает без единого слова в ответе и без аудита. */
  const fkRow = (await q(`SELECT confrelid::regclass::text AS ref, confdeltype
                            FROM pg_constraint WHERE conname='payment_invoices_payment_doc_id_fkey'`)).rows[0];
  check('N0 FK payment_doc_id объявлен ON DELETE SET NULL (не RESTRICT)',
    !(fkRow && fkRow.confdeltype === 'r'),
    `pg_constraint: ref=${fkRow && fkRow.ref} confdeltype=${fkRow && fkRow.confdeltype} ('n' = SET NULL)`);
  {
    const doc = await mkDocument('платёжка оплаченного счёта');
    const id = await mk({ status: 'paid', payment_status: 'paid', payment_doc_id: doc.id, amount: 5000 });
    const uploadDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');
    const full = path.join(uploadDir, doc.filename);
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(full, Buffer.from('%PDF-1.4\n% audit\n'));

    const before = await readPay(id);
    const delDoc = await call('DELETE', '/api/files/' + doc.id, t.admin);
    const after = await readPay(id);
    check('N1 удаление платёжного документа НЕ обнуляет payment_doc_id оплаченного счёта',
      after && after.payment_doc_id !== null,
      `DELETE /api/files/${doc.id} -> HTTP ${delDoc.status}; payment_doc_id ${before && before.payment_doc_id} -> ${after && after.payment_doc_id}; статус ${after && after.status}/${after && after.payment_status}`);

    // Практическое следствие: у оплаченного счёта не осталось НИ ОДНОЙ платёжной ссылки,
    // и реестр оплаченных начинает показывать его как «без ПП».
    const reg = (await q(`SELECT pp_number, pp_file_path, payment_doc_id FROM payment_invoices WHERE id=$1`, [id])).rows[0];
    check('N2 у оплаченного счёта после удаления документа не осталось платёжной ссылки',
      !!(reg && (reg.pp_number || reg.pp_file_path || reg.payment_doc_id)),
      `pp_number=${reg && reg.pp_number} pp_file_path=${reg && reg.pp_file_path} payment_doc_id=${reg && reg.payment_doc_id} → в /paid-register будет no_pp=true`);
  }
  {
    // Счёт, у которого платёжный документ — ЕДИНСТВЕННЫЙ след денег:
    // после удаления документа он проходит hasPaymentFacts и удаляется штатно.
    const doc = await mkDocument('единственный след денег');
    const id = await mk({ status: 'draft', payment_status: null, payment_doc_id: doc.id });
    const uploadDir = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, doc.filename), Buffer.from('%PDF-1.4\n'));

    const delBlocked = await call('DELETE', '/api/payment-invoices/' + id, t.owner);
    check('N3 счёт с payment_doc_id защищён от удаления, пока документ жив',
      delBlocked.status === 409 && (await exists(id)),
      `DELETE /api/payment-invoices/${id} -> HTTP ${delBlocked.status} code=${delBlocked.data && delBlocked.data.code}`);

    const delDoc = await call('DELETE', '/api/files/' + doc.id, t.admin);
    const delInv = await call('DELETE', '/api/payment-invoices/' + id, t.owner);
    const still = await exists(id);
    /* Это состояние (draft + payment_doc_id и НИЧЕГО больше) штатными роутами
       сейчас не создаётся: платёжный документ ставится только вместе с
       `payment_status='paid'/'expense_reported'`. Поэтому проверка — не FAIL
       инварианта, а демонстрация того, ЧТО станет возможным, если защиту
       «денег нет» и дальше держать на поле, которое может исчезнуть по FK. */
    note('N4 (предусловие вне штатных роутов) счёт без платёжной ссылки удаляется',
      `DELETE /api/files/${doc.id} -> ${delDoc.status}; DELETE /api/payment-invoices/${id} -> HTTP ${delInv.status}; строка в БД=${still}`);
    if (!still) { /* строка уже удалена — восстанавливать нечего */ }
  }

  // ═══ O. Удаление цепочки через doc-registry ══════════════════════════════
  {
    const doc = await mkDocument('цепочка');
    const id = await mk({ status: 'pending_payment', payment_status: 'cash_issued', payment_doc_id: doc.id });
    const drId = await mkDocRegistry(id);
    const r = await call('POST', '/api/doc-registry/' + drId + '/delete-chain', t.admin, { reason: 'аудит', confirm: true });
    const still = await exists(id);
    check('delete-chain не удаляет счёт с выданными наличными',
      still && r.status !== 200,
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.code || r.data.error))}; строка в БД=${still}`);
  }
  {
    const doc = await mkDocument('цепочка-контроль');
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment' });
    const drId = await mkDocRegistry(id);
    const r = await call('POST', '/api/doc-registry/' + drId + '/delete-chain', t.admin, { reason: 'аудит', confirm: true });
    const still = await exists(id);
    check('delete-chain контроль: цепочка без денег удаляется',
      r.status === 200 && !still,
      `HTTP ${r.status}; строка в БД=${still}`);
  }

  // ═══ T. Полнота SQL-барьеров: какой след денег каждый UPDATE реально ловит ══
  /* Проверка статическая и точная: берём исходный текст каждого UPDATE, который
     двигает деньги, и смотрим, какие из четырёх «следов ПП» он проверяет сам
     (то есть держит гонку, а не только JS-проверку). Это и есть ответ на вопрос
     «где hasPaymentFacts есть в JS, но нет в SQL». */
  {
    const read = (p) => fs.readFileSync(path.resolve(p), 'utf8').replace(/\r\n/g, '\n');
    const srcPay = read('src/routes/payment-invoices.js');
    const srcSvc = read('src/services/approvalService.js');
    const srcTtl = read('src/services/doc-approval-ttl.js');
    const srcMail = read('src/services/payment-mail.js');
    const after = (s, anchor, n) => {
      const i = s.indexOf(anchor);
      if (i < 0) return '';
      // Читаем до закрывающего бэктика SQL-шаблона (комментарии внутри SQL
      // растягивают блок — фиксированное окно давало ложный FAIL).
      let j = i;
      let depth = 0;
      let end = -1;
      while (j < s.length) {
        const c = s[j];
        if (c === '$' && s[j + 1] === '{') { depth++; j += 2; continue; }
        if (c === '}' && depth > 0) { depth--; j++; continue; }
        if (c === '`' && depth === 0) { end = j; break; }
        j++;
      }
      return end < 0 ? s.slice(i, i + n) : s.slice(i, end);
    };
    const PRED = {
      'payment_status NOT IN': /COALESCE\(payment_status,''\)\s*NOT IN/,
      'pp_number IS NULL': /pp_number IS NULL/,
      'pp_date IS NULL': /pp_date IS NULL/,
      'pp_file_path IS NULL': /pp_file_path IS NULL/,
      'payment_doc_id IS NULL': /payment_doc_id IS NULL/
    };
    const barriers = [
      ['route pay-bank (payment-invoices.js)', after(srcPay, "AND status NOT IN ('draft','rejected','rework','archived','expired','awaiting_dir')", 600)],
      ['service payByBankTransfer (approvalService.js)', after(srcSvc, "payment_method = 'bank_transfer',", 1700)],
      ['service issueCash (approvalService.js)', after(srcSvc, "payment_method = 'cash',", 1400)],
      ['withdraw (payment-invoices.js)', after(srcPay, "SET status='draft', approval_expires_at=NULL", 800)],
      ['DELETE /:id (payment-invoices.js)', after(srcPay, 'DELETE FROM payment_invoices', 800)],
      ['POST /drafts/delete (payment-invoices.js)', after(srcPay, "DELETE FROM payment_invoices WHERE id=$1 AND status='draft'", 400)],
      ['cleanup-drafts (payment-invoices.js)', after(srcPay, "SET status='rejected', updated_at=NOW(),", 700)],
      ['TTL archiveExpired (doc-approval-ttl.js)', after(srcTtl, "SET status='archived', archived_at=NOW()", 500)],
      ['payment-mail approve→awaiting_invoice', after(srcMail, "SET status='awaiting_invoice', payment_status=NULL", 500)],
      ['payment-mail approve→pending_payment', after(srcMail, "SET status='pending_payment', payment_status='pending_payment',", 500)],
      ['payment-mail reject', after(srcMail, "SET status='rejected', dir_comment=$2", 500)]
    ];
    for (const [name, sql] of barriers) {
      const missing = Object.keys(PRED).filter((k) => !PRED[k].test(sql));
      check('T барьер ловит ВСЕ пять признаков: ' + name,
        !!sql && missing.length === 0,
        sql ? (missing.length ? 'НЕ проверяет: ' + missing.join(', ') : 'все пять на месте') : 'фрагмент не найден');
    }
  }

  // ═══ U. Кнопка «В оплату» из реестра на оплаченном счёте ════════════════
  {
    const id = await mk({ status: 'paid', payment_status: 'paid', amount: 5000 });
    const drId = await mkDocRegistry(id);
    const before = (await q('SELECT count(*)::int c FROM payment_invoices WHERE doc_registry_id=$1', [drId])).rows[0].c;
    const r = await call('POST', '/api/doc-registry/' + drId + '/quick', t.owner, { action: 'pay' });
    const after = (await q('SELECT count(*)::int c FROM payment_invoices WHERE doc_registry_id=$1', [drId])).rows[0].c;
    const row = await readPay(id);
    check('U1 «В оплату» на оплаченном счёте не создаёт вторую заявку',
      after === before && r.status === 200 && row && row.status === 'paid',
      `HTTP ${r.status} ${JSON.stringify(r.data && (r.data.reused || r.data.error))}; заявок по документу ${before} -> ${after}; status=${row && row.status}`);
  }

  // ═══ P. Гонки: барьер в SQL, а не только в JS ════════════════════════════
  // P1: pay-bank, где JS-проверка читает «чистую» строку, а платёж уже проведён
  //     параллельно — имитируем через прямой апдейт между чтением и записью нельзя,
  //     поэтому проверяем сам SQL-барьер: он обязан отклонить строку со следом.
  {
    const { payByBankTransfer } = require('../src/services/approvalService');
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment' });
    // «Параллельный» платёж уже записан в БД, но JS-проверка видит чистый снимок:
    // подсовываем сервису снимок без следов, как это было бы при гонке.
    const fake = { query: async (sql, params) => {
      if (/^\s*SELECT \* FROM payment_invoices WHERE id/.test(sql)) {
        return { rows: [Object.assign({}, (await readPay(id)), { pp_number: null, pp_date: null, pp_file_path: null, payment_doc_id: null, payment_status: 'pending_payment', status: 'pending_payment' })] };
      }
      return pool.query(sql, params);
    } };
    await q(`UPDATE payment_invoices SET pp_number='ПП-RACE-1' WHERE id=$1`, [id]);
    let raced = null;
    try {
      await payByBankTransfer(fake, { entityType: 'payment_invoices', entityId: id, actor: USERS.buh, comment: 'гонка' });
      raced = 'прошло';
    } catch (e) { raced = 'HTTP ' + (e.statusCode || '?') + ' ' + (e.code || e.message); }
    const row = await readPay(id);
    check('P1 pay-bank: SQL-барьер держит при гонке (JS видит чистый снимок)',
      /409/.test(String(raced)) && row && row.pp_number === 'ПП-RACE-1',
      `результат=${raced}; БД pp_number=${row && row.pp_number} status=${row && row.status}`);
  }
  // P2: issue-cash при гонке — тот же приём
  {
    const { issueCash } = require('../src/services/approvalService');
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000 });
    const fake = { query: async (sql, params) => {
      if (/^\s*SELECT \* FROM payment_invoices WHERE id/.test(sql)) {
        return { rows: [Object.assign({}, (await readPay(id)), { pp_number: null, pp_date: null, pp_file_path: null, payment_doc_id: null, payment_status: 'pending_payment', status: 'pending_payment' })] };
      }
      return pool.query(sql, params);
    } };
    await q(`UPDATE payment_invoices SET pp_date='2026-12-03' WHERE id=$1`, [id]);
    const balBefore = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    let raced = null;
    try {
      await issueCash(fake, { entityType: 'payment_invoices', entityId: id, actor: USERS.buh, amount: 100, comment: 'гонка' });
      raced = 'прошло';
    } catch (e) { raced = 'HTTP ' + (e.statusCode || '?') + ' ' + (e.code || e.message); }
    const row = await readPay(id);
    const balAfter = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    check('P2 issue-cash: SQL-барьер держит при гонке (pp_date заполнен)',
      /409/.test(String(raced)) && row && row.payment_status === 'pending_payment' && Number(balAfter.amount) === Number(balBefore.amount),
      `результат=${raced}; БД payment_status=${row && row.payment_status}; касса ${balBefore.amount} -> ${balAfter.amount}`);
  }
  // P2b/P2c: те же гонки, но след — pp_file_path и payment_doc_id
  for (const [label, setSql, useDoc] of [
    ['P2b pp_file_path', `UPDATE payment_invoices SET pp_file_path='uploads/payment-invoices/race.pdf' WHERE id=$1`, false],
    ['P2c payment_doc_id', `UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1`, true]
  ]) {
    const { issueCash } = require('../src/services/approvalService');
    const docId = useDoc ? (await mkDocument('платёжка ' + label)).id : null;
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000 });
    const fake = { query: async (sql, params) => {
      if (/^\s*SELECT \* FROM payment_invoices WHERE id/.test(sql)) {
        return { rows: [Object.assign({}, (await readPay(id)), { pp_number: null, pp_date: null, pp_file_path: null, payment_doc_id: null, payment_status: 'pending_payment', status: 'pending_payment' })] };
      }
      return pool.query(sql, params);
    } };
    await q(setSql, useDoc ? [id, docId] : [id]);
    const balBefore = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    let raced = null;
    try {
      await issueCash(fake, { entityType: 'payment_invoices', entityId: id, actor: USERS.buh, amount: 100, comment: 'гонка' });
      raced = 'прошло';
    } catch (e) { raced = 'HTTP ' + (e.statusCode || '?') + ' ' + (e.code || e.message); }
    const row = await readPay(id);
    const balAfter = (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    check(label + ': SQL-барьер issue-cash держит при гонке',
      /409/.test(String(raced)) && row && row.payment_status === 'pending_payment' && Number(balAfter.amount) === Number(balBefore.amount),
      `результат=${raced}; БД payment_status=${row && row.payment_status}; касса ${balBefore.amount} -> ${balAfter.amount}`);
  }
  // P2d: issueCash затирает payment_comment (детерминированно, без гонки)
  {
    const { issueCash } = require('../src/services/approvalService');
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000,
      payment_comment: 'Причина возврата бухгалтерии: неверный счёт' });
    let err = null;
    try { await issueCash(pool, { entityType: 'payment_invoices', entityId: id, actor: USERS.buh, amount: 100, comment: '' }); }
    catch (e) { err = e.message; }
    const row = await readPay(id);
    check('P2d issue-cash (детерминированно) не затирает payment_comment',
      row && String(row.payment_comment || '').includes('Причина возврата'),
      `ошибка=${err}; payment_comment="${row && row.payment_comment}" (было "Причина возврата бухгалтерии: неверный счёт")`);
  }
  // P4/P5: pay-bank при гонке со следом pp_file_path / payment_doc_id
  for (const [label, setSql, useDoc] of [
    ['P4 pay-bank pp_file_path', `UPDATE payment_invoices SET pp_file_path='uploads/payment-invoices/race.pdf' WHERE id=$1`, false],
    ['P5 pay-bank payment_doc_id', `UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1`, true]
  ]) {
    const { payByBankTransfer } = require('../src/services/approvalService');
    const docId = useDoc ? (await mkDocument('платёжка ' + label)).id : null;
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment' });
    const fake = { query: async (sql, params) => {
      if (/^\s*SELECT \* FROM payment_invoices WHERE id/.test(sql)) {
        return { rows: [Object.assign({}, (await readPay(id)), { pp_number: null, pp_date: null, pp_file_path: null, payment_doc_id: null, payment_status: 'pending_payment', status: 'pending_payment' })] };
      }
      return pool.query(sql, params);
    } };
    await q(setSql, useDoc ? [id, docId] : [id]);
    let raced = null;
    try {
      await payByBankTransfer(fake, { entityType: 'payment_invoices', entityId: id, actor: USERS.buh, comment: 'гонка' });
      raced = 'прошло';
    } catch (e) { raced = 'HTTP ' + (e.statusCode || '?') + ' ' + (e.code || e.message); }
    const row = await readPay(id);
    check(label + ': SQL-барьер pay-bank держит при гонке',
      /409/.test(String(raced)) && row && row.status === 'pending_payment',
      `результат=${raced}; БД status=${row && row.status} payment_status=${row && row.payment_status}`);
  }
  // P3: submit — второй (не auto-approve) UPDATE вообще без барьера
  {
    const id = await mk({ status: 'draft', payment_status: null, submitted_at: null, file_path: 'uploads/payment-invoices/audit.pdf', file_name: 'audit.pdf' });
    // гонка: между JS-проверкой hasPaymentFacts и UPDATE начисляем след денег
    await q(`UPDATE payment_invoices SET payment_status='cash_issued' WHERE id=$1`, [id]);
    // Прямой вызов внутреннего UPDATE невозможен без HTTP; поэтому проверяем,
    // что штатный submit такой счёт уже не подаёт (JS-гейт) — а окно остаётся.
    const r = await call('POST', '/api/payment-invoices/submit', t.owner, { ids: [id] });
    const row = await readPay(id);
    check('P3 submit: счёт со следом денег не подаётся (JS-гейт)',
      row && row.status === 'draft',
      `HTTP ${r.status}; БД status=${row && row.status} payment_status=${row && row.payment_status}`);
  }

  // ═══ Q. UI: кнопка «Отозвать» ════════════════════════════════════════════
  {
    const desktop = fs.readFileSync(path.resolve('public/assets/js/procurement-page.js'), 'utf8');
    const mobile = fs.readFileSync(path.resolve('public/mobile-app/src/pages/MyRequests.jsx'), 'utf8');
    const dWin = desktop.slice(desktop.indexOf("status === 'awaiting_dir'"), desktop.indexOf("status === 'awaiting_dir'") + 400);
    check('Q1 desktop: «Отозвать» скрыта при следе денег',
      /!payHasMoney\(/.test(dWin) || /!payHasMoney\(it\)/.test(desktop),
      'procurement-page.js: ' + dWin.replace(/\s+/g, ' ').slice(0, 160));
    const mWin = mobile.slice(mobile.indexOf("detail.status === 'awaiting_dir'"), mobile.indexOf("detail.status === 'awaiting_dir'") + 300);
    check('Q2 mobile: «Отозвать» скрыта при следе денег',
      /!hasPayMoney\(/.test(mWin) || /!hasPayMoney\(detail\)/.test(mobile),
      'MyRequests.jsx: ' + mWin.replace(/\s+/g, ' ').slice(0, 160));
    const dFn = desktop.slice(desktop.indexOf('function payHasMoney'), desktop.indexOf('function payHasMoney') + 900);
    check('Q3 desktop: payHasMoney учитывает все шесть следов',
      ['paid', 'cash_issued', 'cash_received', 'expense_reported'].every(s => dFn.includes(s))
        && /pp_number/.test(dFn) && /pp_date/.test(dFn) && /pp_file_path/.test(dFn) && /payment_doc_id/.test(dFn),
      'procurement-page.js payHasMoney: ' + dFn.replace(/\s+/g, ' ').slice(0, 220));
    const mFn = mobile.slice(mobile.indexOf('function hasPayMoney'), mobile.indexOf('function hasPayMoney') + 900);
    check('Q4 mobile: hasPayMoney учитывает все шесть следов',
      ['paid', 'cash_issued', 'cash_received', 'expense_reported'].every(s => mFn.includes(s))
        && /pp_number/.test(mFn) && /pp_date/.test(mFn) && /pp_file_path/.test(mFn) && /payment_doc_id/.test(mFn),
      'MyRequests.jsx hasPayMoney: ' + mFn.replace(/\s+/g, ' ').slice(0, 220));
  }

  // ═══ V. Настоящая гонка: параллельные HTTP-запросы на один счёт ══════════
  // Не подсовываем снимок в БД — бьём по живому роуту N разом и смотрим,
  // сколько раз деньги реально «прошли» (200 + запись расхода).
  {
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000 });
    const before = (await q(`SELECT count(*)::int c FROM work_expenses WHERE source_table='payment_invoices' AND source_key=$1`, [id])).rows[0].c;
    const results = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/api/payment-invoices/' + id + '/pay-bank', t.buh, { comment: 'гонка-банк' })));
    const okCount = results.filter((r) => r.status === 200).length;
    const alreadyCount = results.filter((r) => r.status === 200 && r.data && r.data.already === true).length;
    const row = await readPay(id);
    const after = (await q(`SELECT count(*)::int c FROM work_expenses WHERE source_table='payment_invoices' AND source_key=$1`, [id])).rows[0].c;
    /* Допустимо: один реальный переход + идемпотентные «уже оплачено» (200 already).
       Недопустимо: больше одного РЕАЛЬНОГО перехода (okCount - alreadyCount > 1)
       или дубли побочных эффектов (расход/уведомления). */
    const realTransitions = okCount - alreadyCount;
    check('V1 8 параллельных pay-bank → один реальный платёж, остальные идемпотентны',
      realTransitions === 1 && row && row.payment_status === 'paid' && (after - before) <= 1,
      `HTTP 200: ${okCount}/8 (из них already=true: ${alreadyCount}; коды ${results.map((r) => r.status).join(',')}); БД ${row && row.status}/${row && row.payment_status}; расходов +${after - before}`);
  }
  {
    /* V1b: два бухгалтера платят ОДИН счёт разными ПП одновременно. Второй
       обязан получить 409: иначе его номер ПП теряется молча, а интерфейс
       показывает «Оплачено» (ровно класс D-560k — «думали, что оплатили»). */
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000 });
    const tags = ['ПП-X1', 'ПП-X2', 'ПП-X3', 'ПП-X4'];
    const results = await Promise.all(tags.map((pp) =>
      call('POST', '/api/payment-invoices/' + id + '/pay-bank', t.buh, { comment: 'конкурент', pp_number: pp })));
    const row = await readPay(id);
    const accepted = results.map((r, i) => ({ pp: tags[i], status: r.status, already: !!(r.data && r.data.already) }))
      .filter((x) => x.status === 200);
    const lostPp = accepted.filter((x) => x.already && String(row && row.pp_number) !== x.pp);
    check('V1b второй параллельный платёж получает 409, его № ПП не теряется молча',
      lostPp.length === 0 && accepted.length === 1,
      `200-ответов: ${accepted.length} (${accepted.map((x) => x.pp + (x.already ? '/already' : '')).join(', ')}); `
      + `в БД pp_number=${row && row.pp_number}; молча потеряны ПП: ${lostPp.map((x) => x.pp).join(',') || '—'}`);
  }
  {
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000 });
    const balBefore = Number((await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
    const results = await Promise.all(Array.from({ length: 8 }, () => call('POST', '/api/approval/payment_invoices/' + id + '/issue-cash', t.buh, { amount: 100, comment: 'гонка-касса' })));
    const okCount = results.filter((r) => r.status === 200).length;
    const row = await readPay(id);
    const balAfter = Number((await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
    check('V2 8 параллельных issue-cash → ровно одна выдача, касса списана один раз',
      okCount === 1 && row && row.payment_status === 'cash_issued' && (balBefore - balAfter) === 100,
      `HTTP 200: ${okCount}/8 (коды ${results.map((r) => r.status).join(',')}); касса ${balBefore} -> ${balAfter}; БД ${row && row.payment_status}`);
  }
  {
    // Банк и касса одновременно: должна пройти РОВНО одна операция.
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000 });
    const balBefore = Number((await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
    const [bank, cash] = await Promise.all([
      call('POST', '/api/payment-invoices/' + id + '/pay-bank', t.buh, { comment: 'гонка-микс-банк' }),
      call('POST', '/api/approval/payment_invoices/' + id + '/issue-cash', t.buh, { amount: 100, comment: 'гонка-микс-касса' }),
    ]);
    const bankOk = bank.status === 200 && !(bank.data && bank.data.already);
    const cashOk = cash.status === 200;
    const okCount = [bankOk, cashOk].filter(Boolean).length;
    const row = await readPay(id);
    const balAfter = Number((await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
    /* Если победил банк — касса обязана остаться нетронутой (лог отката). */
    const cashLeak = row && row.payment_status === 'paid' && (balBefore - balAfter) !== 0;
    check('V3 банк и касса одновременно → один платёж, касса не списана впустую',
      okCount === 1 && !cashLeak,
      `реальных операций: ${okCount}/2 (банк ${bank.status}, касса ${cash.status}); БД ${row && row.payment_status}; касса ${balBefore} -> ${balAfter}`);
  }

  // ═══ W. «В оплату» из хаба на счёте, по которому уже ушли деньги ═════════
  {
    for (const [label, extra] of [
      ['W1 cash_issued', { payment_status: 'cash_issued' }],
      ['W2 pp_number', { pp_number: 'ПП-W-1' }],
      ['W3 payment_doc_id', { payment_doc_id: '__DOC__' }],
    ]) {
      const o = Object.assign({ status: 'pending_payment', amount: 5000 }, extra);
      if (o.payment_doc_id === '__DOC__') o.payment_doc_id = (await mkDocument('W платёжка')).id;
      const id = await mk(o);
      const drId = await mkDocRegistry(id);
      const before = (await q('SELECT count(*)::int c FROM payment_invoices WHERE doc_registry_id=$1', [drId])).rows[0].c;
      const r = await call('POST', '/api/doc-registry/' + drId + '/quick', t.owner, { action: 'pay' });
      const after = (await q('SELECT count(*)::int c FROM payment_invoices WHERE doc_registry_id=$1', [drId])).rows[0].c;
      const row = await readPay(id);
      check(label + ': «В оплату» не создаёт вторую заявку по счёту с деньгами',
        after === before && row && row.payment_status === (extra.payment_status || 'pending_payment'),
        `HTTP ${r.status} reused=${r.data && r.data.reused}; заявок ${before} -> ${after}; payment_status=${row && row.payment_status}`);
    }
  }

  // ═══ X. Детерминированные (без гонки) потери через штатный HTTP ═══════════
  {
    /* issueCash пишет `payment_comment = $2` — без COALESCE. Комментарий
       возврата/причина возврата исчезает, если бухгалтер выдал наличные,
       не вписав свой комментарий. Воспроизводим ТОЛЬКО HTTP-роутом. */
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000,
      payment_comment: 'Причина возврата бухгалтерии: неверный счёт' });
    const r = await call('POST', '/api/approval/payment_invoices/' + id + '/issue-cash', t.buh, { amount: 100 });
    const row = await readPay(id);
    check('X1 issue-cash (HTTP) не стирает прежний payment_comment',
      String(row && row.payment_comment || '').includes('Причина возврата'),
      `HTTP ${r.status}; payment_comment="${row && row.payment_comment}" (ожидалось сохранение причины возврата)`);
  }
  {
    /* pay-bank через `/api/approval/...` (сервисный путь) — проверяем, что и он
       не теряет комментарий и payment_doc_id при пустом теле. */
    const docId = (await mkDocument('X2 платёжка')).id;
    const id = await mk({ status: 'pending_payment', payment_status: 'pending_payment', amount: 5000,
      payment_comment: 'комментарий инициатора', payment_doc_id: docId });
    const r = await call('POST', '/api/approval/payment_invoices/' + id + '/pay-bank', t.buh, {});
    const row = await readPay(id);
    check('X2 approval/pay-bank (HTTP) не теряет payment_doc_id и payment_comment',
      row && Number(row.payment_doc_id) === Number(docId) && String(row.payment_comment || '') === 'комментарий инициатора',
      `HTTP ${r.status}; payment_doc_id=${row && row.payment_doc_id} (было ${docId}); payment_comment="${row && row.payment_comment}"`);
  }
  {
    /* Фоновое распознавание `recognizeAndFill` вызывается из attach-invoice и
       авторазбора, минуя маршрут `/recognize`. Проверяем, что внутри функции
       есть собственный гейт «деньги двигались» (иначе OCR перепишет сумму). */
    const src = fs.readFileSync(path.resolve('src/routes/payment-invoices.js'), 'utf8');
    const body = src.slice(src.indexOf('async function recognizeAndFill'), src.indexOf('async function recognizeAndFill') + 900);
    check('X3 recognizeAndFill (фон/attach) сам проверяет hasPaymentFacts',
      /hasPaymentFacts\(pay\)/.test(body),
      'payment-invoices.js recognizeAndFill: ' + (body.replace(/\s+/g, ' ').slice(0, 200)));
  }

  // ═══ R. Общий Data API не даёт обойти инвариант ══════════════════════════
  {
    const id = await mk({ status: 'paid', payment_status: 'paid' });
    const r1 = await call('DELETE', '/api/data/payment_invoices/' + id, t.admin);
    const still = await exists(id);
    check('R1 generic DELETE /api/data/payment_invoices/:id не удаляет оплаченный счёт',
      still,
      `HTTP ${r1.status} ${JSON.stringify(r1.data && r1.data.error)}; строка в БД=${still} (ожидается: таблица вне ALLOWED_TABLES)`);
  }
}

(async () => {
  let crashed = null;
  try {
    await main();
  } catch (e) {
    crashed = e;
    console.error('\nКРУШЕНИЕ ПРОВЕРКИ: ' + (e && e.stack || e));
  } finally {
    try { await cleanup(); } catch (_) {}
    try { await pool.end(); } catch (_) {}
  }
  console.log('\n──────────────────────────────────────────────');
  console.log('PASS=' + pass + '  FAIL=' + fail);
  if (FAILS.length) {
    console.log('FAIL-список:');
    for (const f of FAILS) console.log('  - ' + f.name + ' :: ' + f.evidence);
  }
  if (crashed) process.exitCode = 2;
  else process.exitCode = fail ? 1 : 0;
})();
