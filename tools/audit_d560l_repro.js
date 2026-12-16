'use strict';
/**
 * audit_d560l_repro.js — воспроизведение FAIL'ов десятого L3-аудита (13.12.2026).
 *
 * НЕ переиспользует verify_d560* (их писал исполнитель, доверие недопустимо).
 * Каждая проверка создаёт СВОИ строки, атакует по HTTP, читает фактическое
 * состояние из БД и удаляет строки за собой. Клон: asgard_crm_clone +
 * http://127.0.0.1:3100. Баланс кассы в конце компенсируется до исходного.
 *
 * Запуск:  node tools/audit_d560l_repro.js [fail1|fail2|fail3|fail4|obs5|all]
 *
 * fail1 — счёт, возвращённый бухгалтерией на доработку (payment_status='rework'),
 *         платится через POST /:id/pay-bank: HTTP 200, деньги ушли по счёту,
 *         который бухгалтерия вернула на исправление.
 * fail2 — гонка «бухгалтерия вернула ↔ оплатили»: обе операции 200.
 * fail3 — PUT /api/data/documents/:id подменяет файл платёжки оплаченного счёта
 *         (payment_doc_id цел, а по ссылке другой файл / 404).
 * fail4 — бухгалтерия возвращает счёт, который ещё у директора: причина ложится
 *         в dir_comment, инициатор видит «вернул директор» (ложная подпись).
 * obs5  — POST /:id/owner переписывает автора ОПЛАЧЕННОГО счёта (наблюдение,
 *         в инвариант «движение денег» буквально не входит).
 */
const path = require('path');
const fs = require('fs');
try { require('dotenv').config({ path: path.join(process.cwd(), '.env') }); } catch (_) { }
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.env.CLONE_BASE || 'http://127.0.0.1:3100';
const DB_URL = process.env.CLONE_DB || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const pool = new Pool({ connectionString: DB_URL });
const q = (s, p) => pool.query(s, p);

let PASS = 0, FAIL = 0;
function verdict(name, isDefect, evidence) {
  if (isDefect) { FAIL++; console.log('FAIL  | ' + name + '\n        ' + String(evidence).replace(/\n/g, '\n        ')); }
  else { PASS++; console.log('ok    | ' + name + '\n        ' + String(evidence).replace(/\n/g, '\n        ')); }
}

async function call(method, url, token, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text.slice(0, 200) }; }
  return { status: res.status, data };
}

const USERS = {};
const tok = (u) => jwt.sign({ id: u.id, role: u.role, name: u.name, login: u.name }, SECRET, { expiresIn: '2h' });
const T = () => ({ proc: tok(USERS.proc), buh: tok(USERS.buh), dir: tok(USERS.dir), office: tok(USERS.office) });

async function loadUsers() {
  const pick = async (roles) => (await q(
    `SELECT id, role, name FROM users WHERE is_active=true AND role = ANY($1::text[]) ORDER BY id LIMIT 1`, [roles])).rows[0];
  USERS.proc = await pick(['PROC', 'PM', 'OFFICE_MANAGER']);
  USERS.buh = await pick(['BUH', 'BUH_MAIN', 'ACCOUNTANT']);
  USERS.dir = await pick(['DIRECTOR_GEN', 'DIRECTOR']);
  USERS.office = await pick(['OFFICE_MANAGER', 'PROC']);
}

async function mkInvoice(over) {
  const b = Object.assign({
    supplier_name: 'AUDIT-REPRO-' + Math.random().toString(36).slice(2, 8).toUpperCase(),
    amount: 5000,
    created_by: USERS.proc.id,
    status: 'pending_payment',
    payment_status: 'pending_payment',
    submitted_at: new Date(),
    line_items_json: [{ name: 'Позиция', quantity: 1, unit_price: 5000, sum: 5000 }]
  }, over || {});
  const cols = Object.keys(b);
  const vals = cols.map((c) => (c === 'line_items_json' ? JSON.stringify(b[c]) : b[c]));
  const ph = cols.map((c, i) => (c === 'line_items_json' ? `$${i + 1}::jsonb` : `$${i + 1}`));
  return (await q(`INSERT INTO payment_invoices (${cols.join(',')}) VALUES (${ph.join(',')}) RETURNING id`, vals)).rows[0].id;
}

const readPay = async (id) => (await q('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];

// ── FAIL 1: возвращённый на доработку счёт платится банком ──────────────────
async function fail1() {
  const t = T();
  const id = await mkInvoice({});
  let out = '';
  let defect = false;
  try {
    const rw = await call('POST', `/api/approval/payment_invoices/${id}/rework`, t.buh,
      { comment: 'ПРИЧИНА: сумма не совпадает с договором' });
    const mid = await readPay(id);
    const pay = await call('POST', `/api/payment-invoices/${id}/pay-bank`, t.buh,
      { pp_number: 'ПП-REPRO-1', pp_date: '2026-12-13' });
    const after = await readPay(id);
    defect = after.status === 'paid' && after.payment_status === 'paid';
    out = `возврат HTTP ${rw.status} → status=${mid.status}/payment_status=${mid.payment_status} `
      + `(барьер pay-bank смотрит на status='pending_payment' → пропускает)\n`
      + `pay-bank HTTP ${pay.status} ${JSON.stringify(pay.data && (pay.data.code || pay.data.status))} → `
      + `status=${after.status}/payment_status=${after.payment_status}, pp=${after.pp_number}`;
  } finally { await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null); }
  verdict('FAIL-1 счёт, возвращённый бухгалтерией (payment_status=rework), оплачивается через pay-bank', defect, out);
}

// ── FAIL 2: гонки «вернули ↔ оплатили» ─────────────────────────────────────
async function fail2() {
  const t = T();
  const N = 30;
  let bothBank = 0, bothCash = 0;
  const sample = [];
  for (let i = 0; i < N; i++) {
    const id = await mkInvoice({});
    try {
      const [rw, pay] = await Promise.all([
        call('POST', `/api/approval/payment_invoices/${id}/rework`, t.buh, { comment: 'возврат ' + i }),
        call('POST', `/api/payment-invoices/${id}/pay-bank`, t.buh, { pp_number: 'ПП-RACE-' + i, pp_date: '2026-12-13' })
      ]);
      if (rw.status === 200 && pay.status === 200) {
        bothBank++;
        if (sample.length < 2) sample.push(`#${id}: rework 200 + pay-bank 200`);
      }
    } finally { await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null); }
  }
  for (let i = 0; i < N; i++) {
    const id = await mkInvoice({ amount: 5000 });
    try {
      const [rw, cash] = await Promise.all([
        call('POST', `/api/approval/payment_invoices/${id}/rework`, t.buh, { comment: 'возврат ' + i }),
        call('POST', `/api/approval/payment_invoices/${id}/issue-cash`, t.buh, { amount: 100, comment: 'касса ' + i })
      ]);
      if (rw.status === 200 && cash.status === 200) bothCash++;
    } finally { await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null); }
  }
  verdict('FAIL-2 гонка «бухгалтерия вернула ↔ банк оплатил»', bothBank > 0,
    `двойных успехов ${bothBank}/${N}; ${sample.join('; ')}`);
  verdict('FAIL-2b гонка «бухгалтерия вернула ↔ касса выдала наличные»', bothCash > 0,
    `двойных успехов ${bothCash}/${N}`);
}

// ── FAIL 3: подмена файла платёжки через generic CRUD ───────────────────────
async function fail3() {
  const t = T();
  const dir = path.join(process.cwd(), 'uploads', 'payment-invoices');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = Date.now().toString(36);
  const realName = `audit-pay-${stamp}.pdf`;
  const realPath = path.join(dir, realName);
  fs.writeFileSync(realPath, Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'));

  const id = await mkInvoice({ status: 'paid', payment_status: 'paid', pp_number: 'ПП-DOC-1', pp_date: '2026-12-13' });
  // filename — относительный путь от uploads/, как его хранит реальная загрузка.
  const relName = `payment-invoices/${realName}`;
  const doc = (await q(
    `INSERT INTO documents (filename, original_name, type, download_url, uploaded_by, created_at)
     VALUES ($2,$2,'payment',$3,$1,NOW()) RETURNING id`,
    [USERS.proc.id, relName, `/uploads/${relName}`])).rows[0];
  try {
    await q('UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1', [id, doc.id]);
    const before = await call('GET', `/api/files/preview/doc/${doc.id}`, t.proc);
    const put = await call('PUT', `/api/data/documents/${doc.id}`, t.proc, {
      download_url: '/uploads/payment-invoices/no-such-file-forever.pdf',
      filename: 'payment-invoices/no-such-file-forever.pdf',
      original_name: 'no-such-file-forever.pdf'
    });
    const after = await call('GET', `/api/files/preview/doc/${doc.id}`, t.proc);
    const row = await readPay(id);
    const broken = put.status === 200 && before.status === 200 && after.status !== 200;
    verdict('FAIL-3 PUT /api/data/documents/:id подменяет файл платёжки ОПЛАЧЕННОГО счёта', broken,
      `PUT HTTP ${put.status}; превью до HTTP ${before.status} → после HTTP ${after.status}; `
      + `payment_doc_id=${row.payment_doc_id} цел, pp=${row.pp_number}, status=${row.status}`);
  } finally {
    await q('UPDATE payment_invoices SET payment_doc_id=NULL WHERE id=$1', [id]).catch(() => null);
    await q('DELETE FROM documents WHERE id=$1', [doc.id]).catch(() => null);
    await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null);
    try { fs.unlinkSync(realPath); } catch (_) { }
  }
}

// ── FAIL 4: ложная подпись «вернул директор» ────────────────────────────────
async function fail4() {
  const t = T();
  const id = await mkInvoice({ status: 'awaiting_dir', payment_status: null });
  try {
    const rw = await call('POST', `/api/approval/payment_invoices/${id}/rework`, t.buh,
      { comment: 'ПРИЧИНА-БУХ: сумма не совпадает с договором' });
    const row = await readPay(id);
    const wrong = rw.status === 200
      && String(row.dir_comment || '').includes('ПРИЧИНА-БУХ')
      && !String(row.payment_comment || '').includes('ПРИЧИНА-БУХ');
    verdict('FAIL-4 возврат бухгалтерии на счёте у директора пишется в dir_comment («вернул директор»)', wrong,
      `HTTP ${rw.status}; status=${row.status}, payment_status=${row.payment_status}; `
      + `payment_comment=${JSON.stringify(row.payment_comment)}, dir_comment=${JSON.stringify(row.dir_comment)}`);
  } finally { await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null); }
}

// ── FAIL 6: attach-invoice TOCTOU — перезапись суммы ОПЛАЧЕННОГО счёта ──────
//
// `POST /:id/attach-invoice` проверяет hasPaymentFacts ОДИН раз на входе
// (payment-invoices.js:3390), затем пишет поля счёта БЕЗ барьера (стр. 3456),
// рвёт связь реестра (3473/3475) и только в конце проверяет барьер (3510).
// Между входом и концом счёт успевают согласовать и оплатить — перезапись
// суммы и номера уже состоялась, реестр отвязан.
//
// Воспроизведение детерминированное: держим FOR UPDATE строку реестра —
// attach-invoice доходит до `UPDATE doc_registry` (3475) и встаёт; пока он
// ждёт, счёт согласуют и оплачивают; затем отпускаем.
async function fail6() {
  const t = T();
  const dir = path.join(process.cwd(), 'uploads', 'payment-invoices');
  fs.mkdirSync(dir, { recursive: true });
  const scanName = `audit-scan-${Date.now().toString(36)}.pdf`;
  const scanPath = path.join(dir, scanName);
  fs.writeFileSync(scanPath, Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n'));

  const id = await mkInvoice({
    status: 'awaiting_dir', payment_status: null, amount: 125000,
    invoice_number: 'ORIG-SUM', supplier_name: 'AUDIT-REPRO-ATTACH',
    line_items_json: null
  });
  const dr = (await q(
    `INSERT INTO doc_registry (dir, package_type, counterparty_name, invoice_number, amount_gross,
        payment_invoice_id, doc_owner_id, created_by, created_at, updated_at)
     VALUES ('in','request','AUDIT-REPRO-ATTACH','ORIG-SUM',125000,$1,$2,$2,NOW(),NOW()) RETURNING id`,
    [id, USERS.proc.id])).rows[0];
  await q('UPDATE payment_invoices SET doc_registry_id=$2 WHERE id=$1', [id, dr.id]);

  const locker = await pool.connect();
  let out = '', defect = false;
  try {
    await locker.query('BEGIN');
    await locker.query('SELECT id FROM doc_registry WHERE id=$1 FOR UPDATE', [dr.id]);

    const attachPromise = fetch(BASE + `/api/payment-invoices/${id}/attach-invoice`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + t.proc },
      body: JSON.stringify({
        file_path: `/uploads/payment-invoices/${scanName}`,
        file_name: scanName,
        invoice_number: 'HACK-SUM',
        amount: 999999
      })
    }).then(async (r) => ({ status: r.status, text: await r.text() }));

    // Ждём, пока attach запишет поля (3456) и встанет на UPDATE реестра (3475).
    let blocked = false;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const cur = await readPay(id);
      if (Number(cur.amount) === 999999) { blocked = true; break; }
    }

    // Пока attach висит — счёт согласуют и оплачивают.
    const appr = await call('POST', `/api/payment-invoices/${id}/dir-approve`, t.dir, {});
    const pay = await call('POST', `/api/payment-invoices/${id}/pay-bank`, t.buh,
      { pp_number: 'ПП-TOCTOU-1', pp_date: '2026-12-13' });
    const mid = await readPay(id);

    await locker.query('COMMIT');

    const res = await attachPromise;
    const after = await readPay(id);
    const oldReg = (await q('SELECT payment_invoice_id FROM doc_registry WHERE id=$1', [dr.id])).rows[0];
    defect = blocked && mid.payment_status === 'paid'
      && (Number(after.amount) === 999999 || after.invoice_number === 'HACK-SUM');
    out = `поля перезаписаны до оплаты: ${blocked} (amount=999999, invoice_number=HACK-SUM)\n`
      + `dir-approve HTTP ${appr.status} ${JSON.stringify(appr.data).slice(0, 300)}\n`
      + `pay-bank HTTP ${pay.status} ${JSON.stringify(pay.data).slice(0, 200)} → `
      + `status=${mid.status}/payment_status=${mid.payment_status}, pp=${mid.pp_number}\n`
      + `attach-invoice ответ HTTP ${res.status} ${JSON.stringify((JSON.parse(res.text || '{}') || {}).code)}\n`
      + `итог в БД: status=${after.status} payment_status=${after.payment_status} amount=${after.amount} `
      + `invoice_number=${after.invoice_number} doc_registry_id=${after.doc_registry_id} `
      + `(создан как 125000/ORIG-SUM)\n`
      + `строка реестра #${dr.id}: payment_invoice_id=${oldReg && oldReg.payment_invoice_id}`;
  } finally {
    try { await locker.query('ROLLBACK'); } catch (_) { }
    locker.release();
    await q('UPDATE doc_registry SET payment_invoice_id=NULL WHERE id=$1', [dr.id]).catch(() => null);
    await q('DELETE FROM doc_registry WHERE payment_invoice_id=$1', [id]).catch(() => null);
    await q('DELETE FROM doc_registry WHERE id=$1', [dr.id]).catch(() => null);
    await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null);
    try { fs.unlinkSync(scanPath); } catch (_) { }
  }
  verdict('FAIL-6 attach-invoice: гонка перезаписывает сумму/номер ОПЛАЧЕННОГО счёта и рвёт связь реестра', defect, out);
}

// ── obs5: смена автора оплаченного счёта ────────────────────────────────────
async function obs5() {
  const t = T();
  const id = await mkInvoice({ status: 'paid', payment_status: 'paid', pp_number: 'ПП-OW-1', pp_date: '2026-12-13' });
  try {
    const before = await readPay(id);
    const r = await call('POST', `/api/payment-invoices/${id}/owner`, t.office, { user_id: USERS.dir.id });
    const after = await readPay(id);
    console.log('набл. | POST /:id/owner на оплаченном счёте: HTTP ' + r.status
      + `; created_by ${before.created_by} → ${after.created_by} при payment_status=${after.payment_status}, pp=${after.pp_number}`);
  } finally { await q('DELETE FROM payment_invoices WHERE id=$1', [id]).catch(() => null); }
}

(async () => {
  await loadUsers();
  const h = await call('GET', '/api/health', null);
  if (h.status !== 200) throw new Error('клон не отвечает: HTTP ' + h.status);
  const balBefore = Number((await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
  console.log('clone: ' + BASE + '  db: ' + DB_URL);
  console.log('users: ' + Object.entries(USERS).map(([k, u]) => k + '#' + (u && u.id) + '/' + (u && u.role)).join(' '));
  console.log('');
  const which = (process.argv[2] || 'all').toLowerCase();
  const run = async (name, fn) => { if (which === 'all' || which === name) { await fn(); console.log(''); } };
  await run('fail1', fail1);
  await run('fail2', fail2);
  await run('fail3', fail3);
  await run('fail4', fail4);
  await run('fail6', fail6);
  await run('obs5', obs5);

  // Касса: возвращаем к БАЗОВОМУ балансу клона, а не к тому, что было на входе.
  /* D-560r (13.12.2026): раньше здесь стояло восстановление к `balBefore` —
     балансу, прочитанному на старте. Если предыдущий прогон уже оставил кассу
     «просевшей» (упавший процесс, параллельный скрипт, убитый терминал),
     ошибка закреплялась: следующий прогон считал просевший баланс нормой.
     Из-за этого `verify_d560p` падал с HTTP 400 на выдаче наличных — касса
     клона уползала к 500 ₽ и ниже. Теперь цель — фиксированный базовый
     баланс клона; переопределяется AUDIT_CASH_BASE при необходимости. */
  const CASH_BASE = Number(process.env.AUDIT_CASH_BASE || 662300);
  const balAfter = Number((await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
  if (Math.abs(balAfter - CASH_BASE) >= 0.01) {
    await q(
      `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, related_request_id, user_id)
       VALUES ($1, $2, 'audit_restore', $3, NULL, $4)`,
      [CASH_BASE, Math.round((CASH_BASE - balAfter) * 100) / 100,
        'audit_d560l: возврат кассы к базовому балансу клона ' + CASH_BASE.toFixed(2), USERS.buh.id]);
  }
  const left = (await q(`SELECT count(*)::int n FROM payment_invoices WHERE supplier_name LIKE 'AUDIT-REPRO-%'`)).rows[0].n;
  console.log('──────────────────────────────────────────');
  console.log('PASS=' + PASS + '  FAIL=' + FAIL);
  console.log('касса ' + balBefore + ' → ' + balAfter + ' → восстановлено '
    + (await q('SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount
    + '; строк счетов осталось: ' + left);
  await pool.end();
})().catch((e) => { console.error('ERR', e && e.stack); process.exit(1); });
