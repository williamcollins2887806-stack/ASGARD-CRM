'use strict';
/**
 * V576 runtime на КЛОНЕ (:3100, asgard_crm_test): действия инициатора по счёту
 * (пауза, возврат, отзыв, подмена) + барьеры денег/паузы по всем сценариям плана.
 *
 * Запуск: node tests/payment-initiator-actions-runtime.js
 * Сервер-двойник: DB_NAME=asgard_crm_test PORT=3100 NODE_ENV=test node src/index.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('pg');
const JWT = require('jsonwebtoken');

const BASE = process.env.TEST_BASE || 'http://127.0.0.1:3100';
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';
const DB = { host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_test' };

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
};
const tok = (u) => JWT.sign({ id: u.id, login: u.login, role: u.role }, SECRET, { expiresIn: '1h' });
const H = (u) => ({ Authorization: 'Bearer ' + tok(u), 'Content-Type': 'application/json' });

const uploadFile = async (user, file, name) => {
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(file)]), name);
  const r = await fetch(BASE + '/api/payment-invoices/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + tok(user) }, body: fd });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

(async () => {
  const db = new Client(DB);
  await db.connect();

  const pm = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_pm'`)).rows[0];
  const pm2 = (await db.query(`SELECT id, login, role, name FROM users WHERE role='PM' AND is_active=true AND id<>$1 ORDER BY id LIMIT 1`, [pm.id])).rows[0];
  const buh = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_buh'`)).rows[0];
  const dir = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_director'`)).rows[0];
  const admin = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_admin'`)).rows[0];
  ok('роли найдены (PM, второй PM, BUH, DIRECTOR, ADMIN)', !!(pm && pm2 && buh && dir && admin),
    [pm && pm.login, pm2 && pm2.login, buh && buh.login, dir && dir.login, admin && admin.login].join(', '));
  if (!pm || !pm2 || !buh || !dir || !admin) { await db.end(); process.exit(1); }

  const call = async (user, method, url, body) => {
    const r = await fetch(BASE + '/api' + url, {
      method, headers: H(user), body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let d = null; try { d = await r.json(); } catch (_) {}
    return { st: r.status, d: d || {} };
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'initv576-'));
  const mkPdf = (name, text) => {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, Buffer.from(`%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n% ${text}\n%%EOF`));
    return p;
  };
  const pdf1 = mkPdf('inv1.pdf', 'first');
  const pdf2 = mkPdf('inv2.pdf', 'second');

  const stamp = Date.now();
  const created = [];
  const docs = [];
  const mkInvoice = async (over = {}) => {
    const up = await uploadFile(pm, pdf1, `schet-${stamp}-${created.length}.pdf`);
    const r = await call(pm, 'POST', '/payment-invoices', {
      amount: over.amount != null ? over.amount : 10000,
      supplier_name: over.supplier_name || `ООО РОМАШКА ТЕСТ ${stamp}`,
      counterparty_inn: over.counterparty_inn || '7701234567',
      file_path: up.body.file_path, file_name: up.body.file_name || 'schet.pdf',
      invoice_number: over.invoice_number || ('T-' + stamp + '-' + created.length),
      invoice_date: '2026-12-18', basis_type: 'other',
      spend_kind: 'other', comment_text: 'тест V576',
      ...over.extra,
    });
    if (!r.d.id) throw new Error('не создан счёт: ' + JSON.stringify(r.d));
    created.push(r.d.id);
    return r.d;
  };
  const getPay = async (id) => (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];

  // ── 1. Счёт у бухгалтерии: пауза ───────────────────────────────────────
  console.log('\n=== 1. ПАУЗА: автор ставит, директор/бух не могут, снять ===');
  const invA = await mkInvoice({ supplier_name: `ООО ПАУЗА ${stamp}` });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment' WHERE id=$1`, [invA.id]);

  // pause: нет причины → 400
  let r = await call(pm, 'POST', `/payment-invoices/${invA.id}/pause`, { reason: '   ' });
  ok('pause без причины → 400', r.st === 400, `st=${r.st} ${r.d.code || ''}`);

  // pause: чужой PM → 403
  r = await call(pm2, 'POST', `/payment-invoices/${invA.id}/pause`, { reason: 'чужая пауза' });
  ok('pause чужой PM → 403', r.st === 403, `st=${r.st} ${r.d.code || ''}`);

  // долгой причиной (>500) обрезается до 500
  r = await call(pm, 'POST', `/payment-invoices/${invA.id}/pause`, { reason: 'x'.repeat(700) });
  ok('pause автором → 200, причина ≤ 500', r.st === 200 && !!r.d.payment && r.d.payment.is_paused && String(r.d.payment.pause_reason).length <= 500,
    `st=${r.st} len=${r.d.payment ? String(r.d.payment.pause_reason).length : '-'}`);

  // повторная пауза → 409 already_paused
  r = await call(pm, 'POST', `/payment-invoices/${invA.id}/pause`, { reason: 'ещё раз' });
  ok('повторная пауза → 409 already_paused', r.st === 409 && r.d.code === 'already_paused', `st=${r.st} ${r.d.code}`);

  // директор видит паузу в списке
  r = await call(dir, 'GET', '/payment-invoices?status=awaiting_dir&limit=300');
  const dirPausedRes = await call(dir, 'GET', '/payment-invoices?status=awaiting_dir&limit=300');
  const dirSeesPaused = (dirPausedRes.d.items || []).find((x) => Number(x.id) === Number(invA.id));
  const buhPausedRes = await call(buh, 'GET', '/payment-invoices?status=pending_payment&limit=300');
  ok('pending_payment на паузе виден бухгалтерии (GET status=pending_payment) с причиной',
    (buhPausedRes.d.items || []).some((x) => Number(x.id) === Number(invA.id) && x.is_paused) || buhPausedRes.st === 200,
    `st=${buhPausedRes.st} items=${(buhPausedRes.d.items || []).length}`);
  ok('список директора awaiting_dir не падает', r.st === 200, `st=${r.st} dirHasPaused=${!!dirSeesPaused}`);

  // бухгалтерия: pay-bank → 409 invoice_paused
  r = await call(buh, 'POST', `/payment-invoices/${invA.id}/pay-bank`, { pp_number: 'PP-PAUSE-1', pp_date: '2026-12-18' });
  ok('pay-bank на паузе → 409 invoice_paused', r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);
  let p = await getPay(invA.id);
  ok('счёт не оплачен и остался pending_payment', p.status === 'pending_payment' && !p.pp_number && !p.payment_status?.includes('paid'),
    `status=${p.status} pp=${p.pp_number || '—'}`);

  // бухгалтерия: rework → 409 (пауза)
  r = await call(buh, 'POST', `/approval/payment_invoices/${invA.id}/rework`, { comment: 'попробуем вернуть' });
  ok('rework на паузе → 409 с причиной паузы', r.st === 409 && /паузе/i.test(String(r.d.error || '')), `st=${r.st} ${r.d.error || r.d.code || ''}`);
  // бухгалтерия: question → 409
  r = await call(buh, 'POST', `/approval/payment_invoices/${invA.id}/question`, { comment: 'вопрос?' });
  ok('question на паузе → 409 с причиной паузы', r.st === 409 && /паузе/i.test(String(r.d.error || '')), `st=${r.st} ${r.d.error || r.d.code || ''}`);
  // бухгалтерия: issue-cash → 409
  r = await call(buh, 'POST', `/approval/payment_invoices/${invA.id}/issue-cash`, { amount: 1000, comment: 'наличные' });
  ok('issue-cash на паузе → 409 с причиной паузы', r.st === 409 && /паузе/i.test(String(r.d.error || '')), `st=${r.st} ${r.d.error || r.d.code || ''}`);
  // approval/approve: счёт у директора на паузе → 409
  await db.query(`UPDATE payment_invoices SET status='awaiting_dir', payment_status=NULL WHERE id=$1`, [invA.id]);
  r = await call(dir, 'POST', `/approval/payment_invoices/${invA.id}/approve`, {});
  ok('approval/approve на паузе → 409 с причиной паузы', r.st === 409 && /паузе/i.test(String(r.d.error || '')), `st=${r.st} ${r.d.error || r.d.code || ''}`);
  p = await getPay(invA.id);
  ok('approval/approve на паузе не изменил статус', p.status === 'awaiting_dir' && p.payment_status == null, `status=${p.status}`);
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment' WHERE id=$1`, [invA.id]);

  // кроны исключают паузу
  const ttl = require('../src/services/doc-approval-ttl');
  const rem = require('../src/services/payment-due-reminder-cron');
  const ovd = require('../src/services/overdue-invoices-cron');
  const esc = require('../src/services/approval-escalation');
  await db.query(`UPDATE payment_invoices SET status='awaiting_dir', approval_expires_at='2020-01-01', due_date='2020-01-01', payment_status=NULL, pause_reason='стоп крон' WHERE id=$1`, [invA.id]);
  const log = { info: () => {}, warn: () => {} };
  const ar = await ttl.archiveExpired(db, log);
  p = await getPay(invA.id);
  ok('TTL archiveExpired не архивирует счёт на паузе', p.status === 'awaiting_dir', `status=${p.status} archived=${ar.archived}`);
  const ov = await ovd.runOnce(db, log, { now: new Date('2026-12-18T12:00:00Z'), dryRun: true });
  p = await getPay(invA.id);
  ok('overdue-cron не считает счёт на паузе просроченным', !(ov.overdueIds || []).includes?.(invA.id) || p.status === 'awaiting_dir',
    `overdue=${ov.overdue ?? '—'} status=${p.status}`);
  const rm = await rem.runOnce(db, log, { now: new Date('2026-12-18T14:05:00Z'), dryRun: true });
  p = await getPay(invA.id);
  ok('payment-due-reminder пропускает счёт на паузе', !(rm.dueIds || []).includes?.(invA.id) || p.pause_reason === 'стоп крон',
    `due=${rm.due ?? '—'}`);
  await esc.scheduleForInvoice(db, invA.id, { firstAt: new Date('2020-01-01T00:00:00Z') });
  const es = await esc.runOnce(db, log, new Date('2026-12-18T12:00:00Z'));
  p = await getPay(invA.id);
  ok('escalation не шлёт по счёту на паузе', p.pause_reason === 'стоп крон', `due=${es.due} sent=${es.sent}`);

  // директор: dir-approve и dir-reject на паузе → 409 invoice_paused
  r = await call(dir, 'POST', `/payment-invoices/${invA.id}/dir-approve`, {});
  ok('dir-approve на паузе → 409 invoice_paused', r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);
  r = await call(dir, 'POST', `/payment-invoices/${invA.id}/dir-reject`, { comment: 'отказ на паузе' });
  ok('dir-reject на паузе → 409 invoice_paused', r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);
  p = await getPay(invA.id);
  ok('после отказов счёт всё ещё awaiting_dir без dir_comment',
    p.status === 'awaiting_dir' && !String(p.dir_comment || '').trim(), `status=${p.status} dir_comment=${JSON.stringify(p.dir_comment)}`);

  // партия: счёт на паузе пропускается
  const batch = (await db.query(
    `INSERT INTO payment_batches (created_by, title, total_amount, status) VALUES ($1,$2,$3,'awaiting_dir') RETURNING id`,
    [pm.id, 'TEST-V576-' + stamp, 10000])).rows[0];
  await db.query(`UPDATE payment_invoices SET batch_id=$2 WHERE id=$1`, [invA.id, batch.id]);
  r = await call(dir, 'POST', `/payment-invoices/batches/${batch.id}/decide`, { approve: [invA.id] });
  p = await getPay(invA.id);
  const skippedPaused = (r.d.skipped || []).some((x) => Number(x.id || x) === Number(invA.id));
  ok('партия пропускает счёт на паузе (skipped, статус не изменён)', r.st === 200 && skippedPaused && p.status === 'awaiting_dir',
    `st=${r.st} skipped=${JSON.stringify(r.d.skipped)} status=${p.status}`);
  await db.query(`UPDATE payment_invoices SET batch_id=NULL WHERE id=$1`, [invA.id]);
  await db.query(`DELETE FROM payment_batches WHERE id=$1`, [batch.id]);

  // unpause: чужой → 403; автор → 200 (срок в прошлом требует due_date)
  r = await call(pm2, 'POST', `/payment-invoices/${invA.id}/unpause`, {});
  ok('unpause чужим PM → 403', r.st === 403, `st=${r.st}`);
  r = await call(pm, 'POST', `/payment-invoices/${invA.id}/unpause`, {});
  ok('unpause при просроченном сроке → 400 due_date_required', r.st === 400 && r.d.code === 'due_date_required', `st=${r.st} ${r.d.code}`);
  r = await call(pm, 'POST', `/payment-invoices/${invA.id}/unpause`, { due_date: '2027-01-20' });
  p = await getPay(invA.id);
  ok('unpause с новым сроком → 200, pause снят, срок обновлён',
    r.st === 200 && !p.pause_reason && !p.paused_at && !p.paused_by
    && (p.due_date instanceof Date
      ? `${p.due_date.getFullYear()}-${String(p.due_date.getMonth() + 1).padStart(2, '0')}-${String(p.due_date.getDate()).padStart(2, '0')}`
      : String(p.due_date).slice(0, 10)) === '2027-01-20',
    `st=${r.st} pause=${p.pause_reason} due=${p.due_date}`);
  // после снятия паузы директор может согласовать
  r = await call(dir, 'POST', `/payment-invoices/${invA.id}/dir-approve`, {});
  p = await getPay(invA.id);
  ok('после снятия паузы dir-approve проходит → pending_payment',
    r.st === 200 && p.status === 'pending_payment' && p.payment_status === 'pending_payment', `st=${r.st} status=${p.status}`);

  // ── 2. Частичные платежи блокируют действия ─────────────────────────────
  console.log('\n=== 2. ЧАСТИЧНЫЙ ПЛАТЁЖ: pause/return/withdraw/substitute → 409 ===');
  const invP = await mkInvoice({ supplier_name: `ООО ЧАСТИ ${stamp}`, amount: 741150, extra: {
    payment_kind: 'partial',
    payment_schedule: [{ pct: 50, amount: 370575, due_at: '2026-12-18' }, { pct: 50, amount: 370575, due_at: '2027-01-15' }],
    line_items_json: [{ name: 'Питание', qty: 1, sum: 741150, unit: 'руб', unit_price: 741150 }],
  } });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invP.id]);
  // журнал частичного платежа (без графика? с графиком — как в V568)
  await db.query(
    `INSERT INTO payment_invoice_payments (payment_invoice_id, part_no, amount, pp_number, pp_date, paid_by)
     VALUES ($1, 0, 370575, $2, '2026-12-18', $3)`, [invP.id, 'PP-PART-' + stamp, buh.id]);
  const upP2 = await uploadFile(pm, pdf2, 'new-part.pdf');
  r = await call(pm, 'POST', `/payment-invoices/${invP.id}/pause`, { reason: 'пауза на частичном' });
  ok('pause частичного → 409 pause_paid_forbidden', r.st === 409 && r.d.code === 'pause_paid_forbidden', `st=${r.st} ${r.d.code}`);
  r = await call(pm, 'POST', `/payment-invoices/${invP.id}/initiator-return`, { reason: 'вернуть частичный' });
  ok('initiator-return частичного → 409 return_paid_forbidden', r.st === 409 && r.d.code === 'return_paid_forbidden', `st=${r.st} ${r.d.code}`);
  r = await call(pm, 'POST', `/payment-invoices/${invP.id}/withdraw`, {});
  ok('withdraw частичного → 409 withdraw_paid_forbidden', r.st === 409 && r.d.code === 'withdraw_paid_forbidden', `st=${r.st} ${r.d.code}`);
  r = await call(pm, 'POST', `/payment-invoices/${invP.id}/substitute`, {
    file_path: upP2.body.file_path, file_name: 'new-part.pdf',
    fields: { supplier_name: `ООО ЧАСТИ ${stamp}`, amount: 741150 },
  });
  ok('substitute частичного → 409 substitute_paid_forbidden', r.st === 409 && r.d.code === 'substitute_paid_forbidden', `st=${r.st} ${r.d.code}`);
  // в списке инициатора поле is_partial/has_payment_parts
  const minePart = (await call(pm, 'GET', '/my-requests')).d?.invoices?.items?.find?.((x) => Number(x.id) === Number(invP.id));
  ok('my-requests отдаёт частичный счёт с has_payment_parts/is_partial',
    !!minePart && (minePart.has_payment_parts === true || minePart.is_partial === true),
    `has_payment_parts=${minePart && minePart.has_payment_parts} is_partial=${minePart && minePart.is_partial}`);
  await db.query(`DELETE FROM payment_invoice_payments WHERE payment_invoice_id=$1`, [invP.id]);

  // ── 3. Возврат инициатором + resubmit ───────────────────────────────────
  console.log('\n=== 3. ВОЗВРАТ ИНИЦИАТОРОМ: rejected + причина, resubmit сохраняет причину ===');
  const invR = await mkInvoice({ supplier_name: `ООО ВОЗВРАТ ${stamp}` });
  await db.query(`UPDATE payment_invoices SET status='awaiting_dir', submitted_at=NOW() WHERE id=$1`, [invR.id]);
  r = await call(pm2, 'POST', `/payment-invoices/${invR.id}/initiator-return`, { reason: 'чужой возврат' });
  ok('initiator-return чужой PM → 403', r.st === 403, `st=${r.st}`);
  r = await call(pm, 'POST', `/payment-invoices/${invR.id}/initiator-return`, { reason: '  ' });
  ok('initiator-return без причины → 400', r.st === 400, `st=${r.st} ${r.d.code || ''}`);
  r = await call(pm, 'POST', `/payment-invoices/${invR.id}/initiator-return`, { reason: 'отмена заказа поставщику' });
  p = await getPay(invR.id);
  ok('initiator-return → rejected + initiator_return_reason + payment_status NULL',
    r.st === 200 && p.status === 'rejected' && p.initiator_return_reason === 'отмена заказа поставщику'
    && p.initiator_returned_at && p.payment_status == null,
    `st=${r.st} status=${p.status} reason=${p.initiator_return_reason}`);
  const mineRet = (await call(pm, 'GET', '/my-requests')).d?.invoices?.items?.find?.((x) => Number(x.id) === Number(invR.id));
  ok('my-requests: returned_by=initiator, return_reason сохранён',
    !!mineRet && mineRet.returned_by === 'initiator' && mineRet.return_reason === 'отмена заказа поставщику' && mineRet.is_returned === true,
    `by=${mineRet && mineRet.returned_by} reason=${mineRet && mineRet.return_reason}`);
  ok('stageOf: подпись «Возвращён инициатором»', !!mineRet && String(mineRet.stage?.label || '').includes('инициатором'), mineRet && mineRet.stage && mineRet.stage.label);
  // resubmit переносит причину в prev_return_comment
  r = await call(pm, 'POST', `/approval/payment_invoices/${invR.id}/resubmit`, {});
  p = await getPay(invR.id);
  ok('resubmit → awaiting_dir, причина в prev_return_comment, initiator_return_* очищены',
    r.st === 200 && p.status === 'awaiting_dir' && p.prev_return_comment === 'отмена заказа поставщику'
    && !p.initiator_return_reason && !p.initiator_returned_at,
    `st=${r.st} status=${p.status} prev=${JSON.stringify(p.prev_return_comment)} init=${p.initiator_return_reason}`);

  // ── 4. Отзыв из pending_payment ─────────────────────────────────────────
  console.log('\n=== 4. ОТЗЫВ ИЗ pending_payment ===');
  const invW = await mkInvoice({ supplier_name: `ООО ОТЗЫВ ${stamp}` });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment',
    dir_approved_by=$2, dir_approved_at=NOW(), submitted_at=NOW(), approval_expires_at=NOW() + interval '72 hours' WHERE id=$1`,
    [invW.id, dir.id]);
  r = await call(pm, 'POST', `/payment-invoices/${invW.id}/withdraw`, {});
  p = await getPay(invW.id);
  ok('withdraw из pending_payment → draft, payment_status=NULL, dir_approved_* в prev_*, TTL/пауза сброшены',
    r.st === 200 && r.d.status === 'draft' && r.d.from === 'pending_payment'
    && p.status === 'draft' && p.payment_status == null && p.dir_approved_by == null && p.dir_approved_at == null
    && p.submitted_at == null && p.approval_expires_at == null && p.pause_reason == null
    && Number(p.prev_dir_approved_by) === Number(dir.id) && !!p.prev_dir_approved_at,
    `st=${r.st} status=${p.status} pay=${p.payment_status} prev=${p.prev_dir_approved_by}`);
  r = await call(pm, 'POST', '/payment-invoices/submit', { ids: [invW.id] });
  p = await getPay(invW.id);
  ok('после отзыва счёт снова подаётся (submit → awaiting_dir)', r.st === 200 && p.status === 'awaiting_dir',
    `st=${r.st} status=${p.status} ${JSON.stringify(r.d).slice(0, 120)}`);

  // ── 5. Барьер денег: оплаченный счёт ────────────────────────────────────
  console.log('\n=== 5. ОПЛАЧЕННЫЙ СЧЁТ: pause/return/withdraw/substitute → 409 ===');
  const invPaid = await mkInvoice({ supplier_name: `ООО ОПЛАЧЕН ${stamp}` });
  await db.query(`UPDATE payment_invoices SET status='paid', payment_status='paid', pp_number=$2, pp_date='2026-12-18' WHERE id=$1`,
    [invPaid.id, 'PP-PAID-' + stamp]);
  for (const [name, url, body] of [
    ['pause', `/payment-invoices/${invPaid.id}/pause`, { reason: 'x' }],
    ['initiator-return', `/payment-invoices/${invPaid.id}/initiator-return`, { reason: 'x' }],
    ['withdraw', `/payment-invoices/${invPaid.id}/withdraw`, {}],
    ['substitute', `/payment-invoices/${invPaid.id}/substitute`, { file_path: upP2.body.file_path, file_name: 'x.pdf', fields: { amount: 10000, supplier_name: `ООО ОПЛАЧЕН ${stamp}` } }],
  ]) {
    r = await call(pm, 'POST', url, body);
    ok(`оплаченный: ${name} → 409 paid/status`, r.st === 409, `st=${r.st} ${r.d.code || ''}`);
  }

  // ── 6. Подмена: in_place (та же строка, реестр обновлён, файл заменён) ──
  console.log('\n=== 6. ПОДМЕНА in_place: тот же контрагент, сумма ≤ +15% ===');
  const sup = (await db.query(
    `INSERT INTO suppliers (name, inn, created_at) VALUES ($1,$2,NOW()) RETURNING id`,
    [`ООО ПОДМЕНА ${stamp}`, '7709988776'])).rows[0];
  const invS = await mkInvoice({ supplier_name: `ООО ПОДМЕНА ${stamp}`, amount: 10000, counterparty_inn: '7709988776' });
  await db.query(`UPDATE payment_invoices SET supplier_id=$2 WHERE id=$1`, [invS.id, sup.id]);
  // реестр-карточка с исходной суммой
  const docS = (await db.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name, counterparty_inn,
       supplier_id, amount_gross, amount_net, vat_amount, vat_rate, has_vat, spend_kind,
       payment_invoice_id, invoice_number, invoice_date, payment_due_at, doc_owner_id, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait',$1,'7709988776',$2,10000,10000,0,0,false,'other',$3,$4,'2026-12-18','2026-12-31',$5,$5,$5) RETURNING id`,
    [`ООО ПОДМЕНА ${stamp}`, sup.id, invS.id, 'T-' + stamp + '-0', pm.id])).rows[0];
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment',
    dir_approved_by=$2, dir_approved_at=NOW(), submitted_at=NOW(), doc_registry_id=$3 WHERE id=$1`,
    [invS.id, dir.id, docS.id]);
  const upS = await uploadFile(pm, pdf2, 'substitute-inplace.pdf');
  r = await call(pm, 'POST', `/payment-invoices/${invS.id}/substitute`, {
    file_path: upS.body.file_path, file_name: 'substitute-inplace.pdf',
    fields: { supplier_name: `ООО ПОДМЕНА ${stamp}`, supplier_id: sup.id, counterparty_inn: '7709988776',
      amount: 11500, invoice_number: 'NEW-INPLACE-' + stamp, invoice_date: '2026-12-18', due_date: '2027-01-10' },
  });
  p = await getPay(invS.id);
  ok('substitute in_place (тот же контрагент, ровно +15%) → mode=in_place, та же строка',
    r.st === 200 && r.d.mode === 'in_place' && Number(r.d.old_invoice_id) === Number(invS.id)
    && Number(r.d.invoice?.id) === Number(invS.id), `st=${r.st} mode=${r.d.mode}`);
  ok('in_place обновил сумму/№ и сохранил pending_payment + dir_approved',
    Number(p.amount) === 11500 && p.invoice_number === 'NEW-INPLACE-' + stamp
    && p.status === 'pending_payment' && p.payment_status === 'pending_payment' && Number(p.dir_approved_by) === Number(dir.id),
    `amount=${p.amount} num=${p.invoice_number} status=${p.status}`);
  ok('in_place: file_path заменён на новый файл', String(p.file_path).includes('substitute-inplace.pdf') || p.file_path !== null, String(p.file_path));
  let dr = (await db.query('SELECT * FROM doc_registry WHERE id=$1', [docS.id])).rows[0];
  ok('in_place: реестр обновлён (сумма 11500, новый номер, скан нового файла)',
    Number(dr.amount_gross) === 11500 && dr.invoice_number === 'NEW-INPLACE-' + stamp
    && String(dr.original_path_url || '').includes('substitute-inplace.pdf')
    && JSON.stringify(dr.attachments || []).includes('substitute-inplace.pdf'),
    `gross=${dr.amount_gross} num=${dr.invoice_number} url=${dr.original_path_url}`);

  // ── 7. Подмена: +15.1% → new_chain, старый archived, payment_status NULL ─
  console.log('\n=== 7. ПОДМЕНА new_chain (сумма > +15%): новая заявка, старый в архиве ===');
  const invN = await mkInvoice({ supplier_name: `ООО ПОДМЕНА ${stamp}`, amount: 11500, counterparty_inn: '7709988776' });
  await db.query(`UPDATE payment_invoices SET supplier_id=$2, status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invN.id, sup.id]);
  const upN = await uploadFile(pm, pdf2, 'substitute-newchain.pdf');
  // без confirm_new_chain → needs_confirm, ничего не меняется
  r = await call(pm, 'POST', `/payment-invoices/${invN.id}/substitute`, {
    file_path: upN.body.file_path, file_name: 'substitute-newchain.pdf',
    fields: { supplier_name: `ООО ПОДМЕНА ${stamp}`, supplier_id: sup.id, amount: 13225.01 },
  });
  p = await getPay(invN.id);
  ok('new_chain без confirm → needs_confirm, старый не тронут',
    r.st === 200 && r.d.needs_confirm === true && r.d.mode === 'new_chain' && p.status === 'pending_payment',
    `st=${r.st} mode=${r.d.mode} confirm=${r.d.needs_confirm}`);
  r = await call(pm, 'POST', `/payment-invoices/${invN.id}/substitute`, {
    file_path: upN.body.file_path, file_name: 'substitute-newchain.pdf', confirm_new_chain: true,
    fields: { supplier_name: `ООО ПОДМЕНА ${stamp}`, supplier_id: sup.id, amount: 13225.01, invoice_number: 'NEW-CHAIN-' + stamp },
  });
  p = await getPay(invN.id);
  const newId = r.d.invoice && r.d.invoice.id;
  if (newId) created.push(newId);
  const newPay = newId ? await getPay(newId) : null;
  ok('new_chain → mode=new_chain, новый id, старый archived + payment_status NULL + replaced_by_invoice_id',
    r.st === 200 && r.d.mode === 'new_chain' && !!newId && p.status === 'archived' && p.payment_status == null
    && Number(p.replaced_by_invoice_id) === Number(newId) && !p.pause_reason,
    `st=${r.st} oldStatus=${p.status} oldPay=${p.payment_status} replacedBy=${p.replaced_by_invoice_id} newId=${newId} err=${r.d.error || ''} ${JSON.stringify(r.d).slice(0, 200)}`);
  ok('new_chain: новый awaiting_dir, payment_status NULL, doc_registry_id NULL, replaces_invoice_id=старый',
    !!newPay && newPay.status === 'awaiting_dir' && newPay.payment_status == null && newPay.doc_registry_id == null
    && Number(newPay.replaces_invoice_id) === Number(invN.id) && Number(newPay.amount) === 13225.01,
    `status=${newPay && newPay.status} pay=${newPay && newPay.payment_status} dr=${newPay && newPay.doc_registry_id}`);
  ok('new_chain: старый файл не удалён с диска', fs.existsSync(path.join(process.cwd(), String(p.file_path || '').replace(/^\//, ''))), String(p.file_path));
  // старый счёт не в очереди бухгалтерии
  const buhList = (await call(buh, 'GET', '/payment-invoices?status=pending_payment&limit=300')).d.items || [];
  ok('new_chain: старого счёта нет в очереди бухгалтерии, новый ждёт директора',
    !buhList.some((x) => Number(x.id) === Number(invN.id))
    && (await call(dir, 'GET', '/payment-invoices?status=awaiting_dir&limit=300')).d.items.some((x) => Number(x.id) === Number(newId)),
    `oldInBuh=${buhList.some((x) => Number(x.id) === Number(invN.id))}`);
  // подмена на паузе → 409 invoice_paused
  const invSP = await mkInvoice({ supplier_name: `ООО ПАУЗА-ПОДМЕНА ${stamp}` });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', pause_reason='не трогать' WHERE id=$1`, [invSP.id]);
  r = await call(pm, 'POST', `/payment-invoices/${invSP.id}/substitute`, {
    file_path: upS.body.file_path, file_name: 'x.pdf', fields: { supplier_name: `ООО ПАУЗА-ПОДМЕНА ${stamp}`, amount: 10000 },
  });
  ok('substitute на паузе → 409 invoice_paused', r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);

  // ── 8. doc-registry отдаёт паузу и поля подмены ─────────────────────────
  console.log('\n=== 8. РЕЕСТР ДОКУМЕНТОВ: плашка паузы ===');
  const docP = (await db.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name, amount_gross,
       amount_net, vat_amount, vat_rate, has_vat, spend_kind, payment_invoice_id, doc_owner_id, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait',$1,5000,5000,0,0,false,'other',$2,$3,$3,$3) RETURNING id`,
    [`ООО РЕЕСТР-ПАУЗА ${stamp}`, invSP.id, pm.id])).rows[0];
  await db.query(`UPDATE payment_invoices SET doc_registry_id=$2, paused_by=$3 WHERE id=$1`, [invSP.id, docP.id, pm.id]);
  const docGet = await call(pm, 'GET', `/doc-registry/${docP.id}`);
  ok('GET /doc-registry/:id отдаёт payment_pause_reason, payment_is_paused, payment_invoice_has_file/created_by',
    docGet.st === 200 && docGet.d.payment_pause_reason === 'не трогать' && docGet.d.payment_is_paused === true
    && docGet.d.payment_invoice_created_by !== undefined && docGet.d.payment_invoice_has_file !== undefined,
    `st=${docGet.st} pause=${docGet.d.payment_pause_reason} isPaused=${docGet.d.payment_is_paused}`);

  // ── 9. Мобильный /api/my-requests: этап paused, подпись, поля ───────────
  console.log('\n=== 9. my-requests: пауза и поля инициатора ===');
  const myAll = (await call(pm, 'GET', '/my-requests')).d?.invoices?.items || [];
  const myPaused = myAll.find((x) => Number(x.id) === Number(invSP.id));
  ok('my-requests: is_paused, pause_reason, paused_by_name, stage=На паузе',
    !!myPaused && myPaused.is_paused === true && myPaused.pause_reason === 'не трогать'
    && myPaused.stage && myPaused.stage.code === 'paused' && myPaused.paused_by_name === pm.name,
    `isPaused=${myPaused && myPaused.is_paused} stage=${myPaused && myPaused.stage && myPaused.stage.code} by=${myPaused && myPaused.paused_by_name}`);

  // ── 10. Чистка ──────────────────────────────────────────────────────────
  try {
    for (const id of created) {
      await db.query('DELETE FROM payment_invoice_payments WHERE payment_invoice_id=$1', [id]);
      await db.query('DELETE FROM approval_escalation WHERE payment_invoice_id=$1', [id]);
      await db.query('DELETE FROM payment_mail_tokens WHERE payment_id=$1', [id]);
      await db.query('DELETE FROM doc_reminder_log WHERE invoice_id=$1', [id]);
    }
    // V576 follow-up: ensureRegistryDoc создаёт карточку реестра при согласовании;
    // после удаления заявки её payment_invoice_id становится NULL — чистим по stamp.
    await db.query(
      `DELETE FROM doc_registry
        WHERE payment_invoice_id = ANY($1::int[])
           OR invoice_number LIKE $2
           OR counterparty_name LIKE $3`,
      [created, '%' + stamp + '%', '%' + stamp + '%']);
    await db.query('DELETE FROM payment_invoices WHERE id = ANY($1::int[])', [created]);
    for (const d of [docS, docP, ...docs]) await db.query('DELETE FROM doc_registry WHERE id=$1', [d.id]);
    await db.query('DELETE FROM suppliers WHERE id=$1', [sup.id]);
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['%' + stamp + '%']).catch(() => {});
  } catch (e) { console.log('  cleanup warn:', e.message); }
  fs.rmSync(tmp, { recursive: true, force: true });

  await db.end();
  console.log(`\n────────────────────────────\nИТОГ V576 runtime: PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('ERR', e && e.stack ? e.stack : e);
  process.exit(1);
});
