'use strict';
/**
 * V576 follow-up runtime на КЛОНЕ (:3100, asgard_crm_test).
 * Закрывает 4 регрессии из отчёта верификатора 18.12.2026:
 *   1. финальный платёж последней части счёта через POST /pay-bank → status=paid (не 409);
 *   2. неоплаченный счёт с графиком частей: is_partial=false (деньги не двигались),
 *      директор/бухгалтерия могут согласовать/оплатить;
 *   3. sameCounterparty: конфликт supplier_id / ИНН при одинаковом имени → false (new_chain);
 *   4. подмена in_place не затирает line_items_json старого счёта пустым массивом.
 *
 * Запуск: node tests/payment-initiator-followup-runtime.js
 * Сервер-двойник: DB_NAME=asgard_crm_test PORT=3100 NODE_ENV=test node src/index.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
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
  const r = await fetch(BASE + '/api/payment-invoices/upload', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok(user) }, body: fd,
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

(async () => {
  const db = new Client(DB);
  await db.connect();

  const pm = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_pm'`)).rows[0];
  const buh = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_buh'`)).rows[0];
  const dir = (await db.query(`SELECT id, login, role, name FROM users WHERE login='test_director'`)).rows[0];
  ok('роли найдены (PM, BUH, DIRECTOR)', !!(pm && buh && dir),
    [pm && pm.login, buh && buh.login, dir && dir.login].join(', '));
  if (!pm || !buh || !dir) { await db.end(); process.exit(1); }

  const call = async (user, method, url, body) => {
    const r = await fetch(BASE + '/api' + url, {
      method, headers: H(user), body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let d = null; try { d = await r.json(); } catch (_) {}
    return { st: r.status, d: d || {} };
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'v576followup-'));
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
      invoice_number: over.invoice_number || ('F-' + stamp + '-' + created.length),
      invoice_date: '2026-12-18', basis_type: 'other',
      spend_kind: 'other', comment_text: 'тест V576 follow-up',
      ...over.extra,
    });
    if (!r.d.id) throw new Error('не создан счёт: ' + JSON.stringify(r.d));
    created.push(r.d.id);
    return r.d;
  };
  const getPay = async (id) => (await db.query('SELECT * FROM payment_invoices WHERE id=$1', [id])).rows[0];

  // ── 1. Неоплаченный partial-счёт: is_partial=false, согласование и оплата ──
  console.log('\n=== 1. НЕОПЛАЧЕННЫЙ СЧЁТ С ГРАФИКОМ: is_partial=false, можно согласовать/оплатить ===');
  const invU = await mkInvoice({
    supplier_name: `ООО ГРАФИК ${stamp}`, amount: 741150,
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 370575, due_at: '2026-12-18' },
        { pct: 50, amount: 370575, due_at: '2027-01-15' },
      ],
      line_items_json: [{ name: 'Питание', qty: 1, sum: 741150, unit: 'руб', unit_price: 741150 }],
    },
  });
  let card = await call(pm, 'GET', `/payment-invoices/${invU.id}`);
  ok('GET карточки: неоплаченный partial → is_partial=false, paid_parts=0, remain=741150',
    card.st === 200 && card.d.is_partial === false && Number(card.d.paid_parts) === 0
    && Number(card.d.remain_amount) === 741150,
    `is_partial=${card.d.is_partial} paid_parts=${card.d.paid_parts} remain=${card.d.remain_amount}`);
  // директор согласует неоплаченный partial-счёт (раньше UI считал его оплаченным)
  let r = await call(pm, 'POST', '/payment-invoices/submit', { ids: [invU.id] });
  ok('submit неоплаченного partial → awaiting_dir', r.st === 200 && (r.d.submitted || []).includes(invU.id),
    `st=${r.st} submitted=${JSON.stringify(r.d.submitted)} skipped=${JSON.stringify(r.d.skipped)}`);
  r = await call(dir, 'POST', `/approval/payment_invoices/${invU.id}/approve`, {});
  let p = await getPay(invU.id);
  ok('директор согласует неоплаченный partial → pending_payment',
    r.st === 200 && p.status === 'pending_payment' && p.payment_status === 'pending_payment',
    `st=${r.st} status=${p.status} pay=${p.payment_status}`);

  // ── 2. Финальный платёж последней части через pay-bank ──
  console.log('\n=== 2. ОПЛАТА ЧАСТЕЙ ЧЕРЕЗ pay-bank: первая → остаётся в очереди, вторая → paid ===');
  // первая часть
  r = await call(buh, 'POST', `/payment-invoices/${invU.id}/pay-bank`, {
    part_no: 0, pp_number: 'PP-P1-' + stamp, pp_date: '2026-12-18', comment: 'первая часть',
  });
  p = await getPay(invU.id);
  ok('первая часть → 200 partial, счёт остался pending_payment',
    r.st === 200 && r.d.partial === true && p.status === 'pending_payment'
    && p.payment_status === 'pending_payment' && Number(r.d.remain) === 370575,
    `st=${r.st} partial=${r.d.partial} status=${p.status} remain=${r.d.remain}`);
  // вторая (последняя) часть — именно этот путь раньше падал 409 not_in_payment_queue
  r = await call(buh, 'POST', `/payment-invoices/${invU.id}/pay-bank`, {
    part_no: 1, pp_number: 'PP-P2-' + stamp, pp_date: '2027-01-15', comment: 'вторая часть',
  });
  p = await getPay(invU.id);
  const journal = (await db.query(
    `SELECT part_no, amount, pp_number FROM payment_invoice_payments WHERE payment_invoice_id=$1 ORDER BY part_no`,
    [invU.id])).rows;
  ok('последняя часть через pay-bank → 200 status=paid (не 409)',
    r.st === 200 && r.d.status === 'paid' && p.status === 'paid' && p.payment_status === 'paid',
    `st=${r.st} code=${r.d.code || '—'} status=${p.status} pay=${p.payment_status}`);
  ok('журнал: 2 платежа (части 0 и 1), сумма = 741150',
    journal.length === 2 && journal.reduce((s, x) => s + Number(x.amount), 0) === 741150,
    JSON.stringify(journal));
  ok('последний ПП сохранён в счёте', String(p.pp_number || '') === 'PP-P2-' + stamp, String(p.pp_number));

  // ── 3. Подмена in_place сохраняет позиции старого счёта ──
  console.log('\n=== 3. ПОДМЕНА in_place: line_items_json не затирается пустым массивом ===');
  const oldLines = [{ name: 'Позиция старая', qty: 2, sum: 10000, unit: 'шт', unit_price: 5000 }];
  const invL = await mkInvoice({
    supplier_name: `ООО ПОЗИЦИИ ${stamp}`, amount: 10000, counterparty_inn: '7709988776',
    extra: { line_items_json: oldLines },
  });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invL.id]);
  const upL = await uploadFile(pm, pdf2, 'substitute-no-lines.pdf');
  // Новый файл — пустой PDF без позиций; fields без line_items → распознавание не даёт строк.
  r = await call(pm, 'POST', `/payment-invoices/${invL.id}/substitute`, {
    file_path: upL.body.file_path, file_name: 'substitute-no-lines.pdf',
    fields: {
      supplier_name: `ООО ПОЗИЦИИ ${stamp}`, counterparty_inn: '7709988776',
      amount: 11000, invoice_number: 'SUB-LINES-' + stamp, invoice_date: '2026-12-18',
    },
  });
  p = await getPay(invL.id);
  const keptLines = Array.isArray(p.line_items_json) ? p.line_items_json : [];
  ok('in_place без позиций в новом файле сохранил старые line_items_json (1 строка)',
    r.st === 200 && r.d.mode === 'in_place' && keptLines.length === 1 && keptLines[0].name === 'Позиция старая',
    `st=${r.st} mode=${r.d.mode} lines=${JSON.stringify(keptLines).slice(0, 120)}`);

  // ── 4. sameCounterparty: конфликт supplier_id/ИНН → new_chain ──
  console.log('\n=== 4. sameCounterparty: конфликт supplier_id/ИНН при одинаковом имени → new_chain ===');
  const svc = require('../src/services/payment-invoice-initiator');
  ok('конфликт supplier_id + одинаковое имя → false',
    !svc.sameCounterparty(
      { supplier_id: 1, supplier_name: 'ООО Ромашка' },
      { supplier_id: 2, supplier_name: 'ООО Ромашка' }),
    'sid conflict');
  ok('конфликт ИНН + одинаковое имя → false',
    !svc.sameCounterparty(
      { counterparty_inn: '7701234567', supplier_name: 'ООО Ромашка' },
      { counterparty_inn: '7707654321', supplier_name: 'ООО Ромашка' }),
    'inn conflict');
  // рантайм: подмена с другим supplier_id при том же имени (и без ИНН) уходит в new_chain
  const invC = await mkInvoice({
    supplier_name: `ООО КОНФЛИКТ ${stamp}`, amount: 10000, counterparty_inn: '',
  });
  await db.query(`UPDATE payment_invoices SET supplier_id=10, status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invC.id]);
  const upC = await uploadFile(pm, pdf2, 'substitute-cp-conflict.pdf');
  r = await call(pm, 'POST', `/payment-invoices/${invC.id}/substitute`, {
    file_path: upC.body.file_path, file_name: 'substitute-cp-conflict.pdf',
    fields: {
      supplier_name: `ООО КОНФЛИКТ ${stamp}`, supplier_id: 11,
      counterparty_inn: '', amount: 10000,
    },
  });
  ok('подмена с другим supplier_id → needs_confirm new_chain (different_counterparty)',
    r.st === 200 && r.d.needs_confirm === true && r.d.mode === 'new_chain' && r.d.reason === 'different_counterparty',
    `st=${r.st} mode=${r.d.mode} reason=${r.d.reason}`);

  // ── 5. Пауза: PATCH, recognize, doc-registry PUT, reminder-cron не обходят паузу ──
  console.log('\n=== 5. ПАУЗА: PATCH / recognize / doc-registry PUT / reminder-cron → не обходят ===');
  const invPz = await mkInvoice({
    supplier_name: `ООО ПАУЗА-БАРЬЕР ${stamp}`, amount: 10000,
    extra: { line_items_json: [{ name: 'Позиция', qty: 1, sum: 10000 }] },
  });
  await db.query(
    `UPDATE payment_invoices SET status='awaiting_dir', pause_reason='стоп правок', paused_at=NOW(), paused_by=$2, submitted_at=NOW() WHERE id=$1`,
    [invPz.id, pm.id]);
  r = await call(pm, 'PATCH', `/payment-invoices/${invPz.id}`, { line_items_json: [{ name: 'Хак', qty: 1, sum: 10000 }] });
  ok('PATCH на паузе → 409 invoice_paused', r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);
  r = await call(pm, 'POST', `/payment-invoices/${invPz.id}/recognize`, {});
  ok('POST /recognize на паузе → 409 invoice_paused', r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);
  const docPz = (await db.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name, amount_gross,
       amount_net, vat_amount, vat_rate, has_vat, spend_kind, payment_invoice_id, payment_due_at, doc_owner_id, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait',$1,10000,10000,0,0,false,'other',$2,CURRENT_DATE,$3,$3,$3) RETURNING id`,
    [`ООО ПАУЗА-БАРЬЕР ${stamp}`, invPz.id, pm.id])).rows[0];
  docs.push(docPz.id);
  await db.query(`UPDATE payment_invoices SET doc_registry_id=$2 WHERE id=$1`, [invPz.id, docPz.id]);
  r = await call(pm, 'PUT', `/doc-registry/${docPz.id}`, { counterparty_name: 'Хак' });
  ok('PUT doc-registry связанного счёта на паузе → 409 invoice_paused',
    r.st === 409 && r.d.code === 'invoice_paused', `st=${r.st} ${r.d.code}`);
  // reminder-cron: напоминание «скоро к оплате» по документу на паузе не отправляется
  const rem = require('../src/services/reminder-cron');
  try {
    await rem.processDocRegistry(db, { info: () => {}, warn: () => {}, error: () => {} });
    const remRows = (await db.query(
      `SELECT count(*)::int AS n FROM notifications
        WHERE entity_type='doc_registry' AND entity_id=$1 AND kind IN ('doc_pay_soon','doc_pay_overdue')`,
      [docPz.id])).rows[0];
    ok('reminder-cron не шлёт doc_pay_soon/overdue по счёту на паузе', remRows.n === 0, `n=${remRows.n}`);
  } catch (e) {
    ok('reminder-cron не шлёт doc_pay_soon/overdue по счёту на паузе', false, e.message);
  }

  // ── 6. Конфликт ИНН при совпавшем supplier_id → new_chain ──
  console.log('\n=== 6. sameCounterparty: тот же supplier_id, ДРУГОЙ ИНН → new_chain ===');
  const anySup = (await db.query(`SELECT id FROM suppliers WHERE deleted_at IS NULL ORDER BY id LIMIT 1`)).rows[0]?.id || null;
  ok('одинаковый supplier_id + разный ИНН → false',
    !svc.sameCounterparty(
      { supplier_id: anySup, counterparty_inn: '7701111111', supplier_name: 'ООО ВЕРИФ' },
      { supplier_id: anySup, counterparty_inn: '7702222222', supplier_name: 'ООО ВЕРИФ' }),
    'sid same + inn conflict');
  const invI = await mkInvoice({
    supplier_name: `ООО ИНН-КОНФЛИКТ ${stamp}`, amount: 10000, counterparty_inn: '7701111111',
  });
  if (anySup) await db.query(`UPDATE payment_invoices SET supplier_id=$2, status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invI.id, anySup]);
  else await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invI.id]);
  const upI = await uploadFile(pm, pdf2, 'substitute-inn-conflict.pdf');
  r = await call(pm, 'POST', `/payment-invoices/${invI.id}/substitute`, {
    file_path: upI.body.file_path, file_name: 'substitute-inn-conflict.pdf',
    fields: {
      supplier_name: `ООО ИНН-КОНФЛИКТ ${stamp}`, supplier_id: anySup,
      counterparty_inn: '7702222222', amount: 10500,
    },
  });
  p = await getPay(invI.id);
  ok('подмена с тем же supplier_id, но другим ИНН → new_chain (different_counterparty), не in_place',
    r.st === 200 && r.d.needs_confirm === true && r.d.mode === 'new_chain'
    && r.d.reason === 'different_counterparty' && Number(p.amount) === 10000,
    `st=${r.st} mode=${r.d.mode} reason=${r.d.reason} amount=${p.amount}`);

  // ── 7. new_chain сохраняет график частей ──
  console.log('\n=== 7. ПОДМЕНА new_chain частичного счёта: график частей переносится ===');
  const invNC = await mkInvoice({
    supplier_name: `ООО ГРАФИК-NC ${stamp}`, amount: 10000, counterparty_inn: '7709988776',
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 5000, due_at: '2026-12-18' },
        { pct: 50, amount: 5000, due_at: '2027-01-15' },
      ],
    },
  });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invNC.id]);
  const upNC = await uploadFile(pm, pdf2, 'substitute-newchain-partial.pdf');
  r = await call(pm, 'POST', `/payment-invoices/${invNC.id}/substitute`, {
    file_path: upNC.body.file_path, file_name: 'substitute-newchain-partial.pdf', confirm_new_chain: true,
    fields: {
      supplier_name: `ООО ГРАФИК-NC ${stamp}`, counterparty_inn: '7709988776',
      amount: 20000, invoice_number: 'NC-PART-' + stamp,
    },
  });
  const ncId = r.d.invoice && r.d.invoice.id;
  if (ncId) created.push(ncId);
  const ncPay = ncId ? await getPay(ncId) : null;
  const ncSched = ncPay && Array.isArray(ncPay.payment_schedule) ? ncPay.payment_schedule : [];
  ok('new_chain partial: график частей перенесён и пересчитан под 20000 (2 части)',
    r.st === 200 && r.d.mode === 'new_chain' && !!ncPay && String(ncPay.payment_kind) === 'partial'
    && ncSched.length === 2
    && ncSched.reduce((s, x) => s + Number(x.amount), 0) === 20000,
    `st=${r.st} mode=${r.d.mode} kind=${ncPay && ncPay.payment_kind} sched=${JSON.stringify(ncSched)}`);

  // ── 8. Недоплата части: счёт не запирается, доплата закрывает ──
  console.log('\n=== 8. НЕДОПЛАТА ЧАСТИ: доплата той же части проходит, счёт закрывается ===');
  const invUP = await mkInvoice({
    supplier_name: `ООО НЕДОПЛАТА ${stamp}`, amount: 20000,
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 10000, due_at: '2026-12-18' },
        { pct: 50, amount: 10000, due_at: '2027-01-15' },
      ],
    },
  });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invUP.id]);
  // Карточка реестра с копией графика (как на проде после согласования).
  const docUP = (await db.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name, amount_gross,
       amount_net, vat_amount, vat_rate, has_vat, spend_kind, payment_invoice_id, payment_kind, payment_schedule,
       doc_owner_id, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait',$1,20000,20000,0,0,false,'other',$2,'partial',$3::jsonb,$4,$4,$4) RETURNING id`,
    [`ООО НЕДОПЛАТА ${stamp}`, invUP.id,
      JSON.stringify([{ pct: 50, amount: 10000, due_at: '2026-12-18' }, { pct: 50, amount: 10000, due_at: '2027-01-15' }]),
      pm.id])).rows[0];
  docs.push(docUP.id);
  await db.query(`UPDATE payment_invoices SET doc_registry_id=$2 WHERE id=$1`, [invUP.id, docUP.id]);
  r = await call(buh, 'POST', `/payment-invoices/${invUP.id}/pay-bank`, {
    part_no: 0, amount: 3000, pp_number: 'PP-UP1-' + stamp, pp_date: '2026-12-18', comment: 'недоплата части 0',
  });
  p = await getPay(invUP.id);
  const upSched1 = Array.isArray(p.payment_schedule) ? p.payment_schedule : [];
  ok('недоплата 3000 из 10000 → 200 partial, счёт в очереди, остаток 17000',
    r.st === 200 && r.d.partial === true && p.status === 'pending_payment' && Number(r.d.remain) === 17000,
    `st=${r.st} partial=${r.d.partial} remain=${r.d.remain}`);
  ok('недоплаченная часть не помечена paid_at (светофор/ОБС видят график)',
    upSched1[0] && !upSched1[0].paid_at && Number(upSched1[0].paid_amount) === 3000,
    `paid_at=${upSched1[0] && upSched1[0].paid_at} paid_amount=${upSched1[0] && upSched1[0].paid_amount}`);
  const drSched1 = (await db.query(`SELECT payment_schedule FROM doc_registry WHERE id=$1`, [docUP.id])).rows[0]?.payment_schedule || [];
  ok('недоплата синхронизирована в doc_registry: paid_at=null, paid_amount=3000',
    !drSched1[0]?.paid_at && Number(drSched1[0]?.paid_amount) === 3000,
    `paid_at=${drSched1[0] && drSched1[0].paid_at} paid_amount=${drSched1[0] && drSched1[0].paid_amount}`);
  r = await call(buh, 'POST', `/payment-invoices/${invUP.id}/pay-bank`, {
    part_no: 0, pp_number: 'PP-UP2-' + stamp, pp_date: '2026-12-19', comment: 'доплата части 0',
  });
  p = await getPay(invUP.id);
  const upSched2 = Array.isArray(p.payment_schedule) ? p.payment_schedule : [];
  const upJournal = (await db.query(
    `SELECT part_no, amount FROM payment_invoice_payments WHERE payment_invoice_id=$1 ORDER BY part_no`,
    [invUP.id])).rows;
  ok('доплата части 0 закрывает часть: в журнале 10000 по части 0, paid_at поставлен',
    r.st === 200 && upJournal.length === 1 && Number(upJournal[0].amount) === 10000
    && !!upSched2[0]?.paid_at,
    `st=${r.st} journal=${JSON.stringify(upJournal)} paid_at=${upSched2[0] && upSched2[0].paid_at}`);
  // V576 follow-up (верификатор 18.12.2026): реестр держит свою копию графика —
  // светофор/ОБС читают её. После доплаты paid_at должен быть и в doc_registry.
  const upDr = (await db.query(
    `SELECT id, payment_schedule FROM doc_registry
      WHERE deleted_at IS NULL AND (id=$1 OR payment_invoice_id=$2) LIMIT 1`,
    [p.doc_registry_id || null, invUP.id])).rows[0] || null;
  if (upDr) {
    const drSched = Array.isArray(upDr.payment_schedule) ? upDr.payment_schedule : [];
    ok('doc_registry.payment_schedule синхронизирован (paid_at части 0 есть в реестре)',
      !!drSched[0]?.paid_at,
      `dr=${upDr.id} paid_at=${drSched[0] && drSched[0].paid_at}`);
  } else {
    ok('doc_registry.payment_schedule синхронизирован (paid_at части 0 есть в реестре)', false, 'реестр не найден');
  }
  r = await call(buh, 'POST', `/payment-invoices/${invUP.id}/pay-bank`, {
    part_no: 1, pp_number: 'PP-UP3-' + stamp, pp_date: '2027-01-15', comment: 'часть 1',
  });
  p = await getPay(invUP.id);
  ok('часть 1 после доплаты → счёт закрыт (paid)',
    r.st === 200 && p.status === 'paid' && p.payment_status === 'paid',
    `st=${r.st} status=${p.status} pay=${p.payment_status}`);

  // ── 9. Частичный платёж с document_id не запирает вторую часть ──
  console.log('\n=== 9. ЧАСТИЧНЫЙ ПЛАТЁЖ С document_id: вторая часть проходит, не 409 ===');
  const invD = await mkInvoice({
    supplier_name: `ООО ДОК-ЧАСТЬ ${stamp}`, amount: 20000,
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 10000, due_at: '2026-12-18' },
        { pct: 50, amount: 10000, due_at: '2027-01-15' },
      ],
    },
  });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invD.id]);
  r = await call(buh, 'POST', `/payment-invoices/${invD.id}/pay-bank`, {
    part_no: 0, amount: 10000, document_id: 1, pp_number: 'PP-D1-' + stamp, pp_date: '2026-12-18', comment: 'часть с ПП',
  });
  p = await getPay(invD.id);
  ok('часть 0 с document_id → 200 partial, payment_doc_id в заявке не заперт',
    r.st === 200 && r.d.partial === true && p.status === 'pending_payment' && p.payment_doc_id == null,
    `st=${r.st} partial=${r.d.partial} doc=${p.payment_doc_id}`);
  r = await call(buh, 'POST', `/payment-invoices/${invD.id}/pay-bank`, {
    part_no: 1, document_id: 1, pp_number: 'PP-D2-' + stamp, pp_date: '2027-01-15', comment: 'вторая часть',
  });
  p = await getPay(invD.id);
  ok('вторая часть после document_id → 200 status=paid (не 409 pay_bank_paid_forbidden)',
    r.st === 200 && p.status === 'paid' && p.payment_status === 'paid',
    `st=${r.st} code=${r.d.code || '—'} status=${p.status}`);
  // последняя часть тоже с document_id — барьер partialClose не должен мешать
  const invD2 = await mkInvoice({
    supplier_name: `ООО ДОК-ЧАСТЬ2 ${stamp}`, amount: 20000,
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 10000, due_at: '2026-12-18' },
        { pct: 50, amount: 10000, due_at: '2027-01-15' },
      ],
    },
  });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invD2.id]);
  const upD = await uploadFile(pm, pdf2, 'pay-slip-part2.pdf');
  r = await call(buh, 'POST', `/payment-invoices/${invD2.id}/pay-bank`, {
    part_no: 0, pp_number: 'PP-D3-' + stamp, pp_date: '2026-12-18',
  });
  r = await call(buh, 'POST', `/payment-invoices/${invD2.id}/pay-bank`, {
    part_no: 1, pp_number: 'PP-D4-' + stamp, pp_date: '2027-01-15',
    pp_file_path: upD.body.file_path, pp_file_name: upD.body.file_name,
  });
  p = await getPay(invD2.id);
  ok('последняя часть с файлом ПП → 200 paid, pp_file_path сохранён',
    r.st === 200 && p.status === 'paid' && !!p.pp_file_path,
    `st=${r.st} status=${p.status} ppFile=${p.pp_file_path}`);

  // ── 10. PUT /parts clear и барьер частичных платежей, PATCH draft → реестр ──
  console.log('\n=== 10. PUT /parts clear: реестр чистится, частично оплаченный — 409; PATCH draft → реестр ===');
  // (а) частично оплаченный счёт: PUT /parts {clear:true} → 409 parts_locked_paid
  const invJD = await mkInvoice({
    supplier_name: `ООО ЖУРНАЛ-БАРЬЕР ${stamp}`, amount: 20000,
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 10000, due_at: '2026-12-18' },
        { pct: 50, amount: 10000, due_at: '2027-01-15' },
      ],
    },
  });
  await db.query(`UPDATE payment_invoices SET status='pending_payment', payment_status='pending_payment', submitted_at=NOW() WHERE id=$1`, [invJD.id]);
  r = await call(buh, 'POST', `/payment-invoices/${invJD.id}/pay-bank`, {
    part_no: 0, amount: 3000, pp_number: 'PP-JD-' + stamp, pp_date: '2026-12-18', comment: 'частичный платёж',
  });
  ok('подготовка: частичный платёж 3000 записан', r.st === 200 && r.d.partial === true, `st=${r.st} partial=${r.d.partial}`);
  r = await call(pm, 'PUT', `/payment-invoices/${invJD.id}/parts`, { clear: true });
  ok('PUT /parts clear на частично оплаченном → 409 parts_locked_paid (hasInvoiceMoney видит журнал)',
    r.st === 409 && r.d.code === 'parts_locked_paid',
    `st=${r.st} code=${r.d.code || '—'}`);

  // (б) неоплаченный частичный счёт с карточкой реестра: clear → оба чистятся
  const invCL = await mkInvoice({
    supplier_name: `ООО ЧИСТКА-ГРАФИКА ${stamp}`, amount: 20000,
    extra: {
      payment_kind: 'partial',
      payment_schedule: [
        { pct: 50, amount: 10000, due_at: '2026-12-18' },
        { pct: 50, amount: 10000, due_at: '2027-01-15' },
      ],
    },
  });
  const docCL = (await db.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name, amount_gross,
       amount_net, vat_amount, vat_rate, has_vat, spend_kind, payment_invoice_id, payment_kind, payment_schedule,
       doc_owner_id, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait',$1,20000,20000,0,0,false,'other',$2,'partial',$3::jsonb,$4,$4,$4) RETURNING id`,
    [`ООО ЧИСТКА-ГРАФИКА ${stamp}`, invCL.id,
      JSON.stringify([{ pct: 50, amount: 10000, due_at: '2026-12-18' }, { pct: 50, amount: 10000, due_at: '2027-01-15' }]),
      pm.id])).rows[0];
  docs.push(docCL.id);
  await db.query(`UPDATE payment_invoices SET doc_registry_id=$2, submitted_at=NOW() WHERE id=$1`, [invCL.id, docCL.id]);
  r = await call(pm, 'PUT', `/payment-invoices/${invCL.id}/parts`, { clear: true });
  const piCL = await getPay(invCL.id);
  const drCL = (await db.query('SELECT payment_kind, payment_schedule FROM doc_registry WHERE id=$1', [docCL.id])).rows[0];
  const drCLs = Array.isArray(drCL?.payment_schedule) ? drCL.payment_schedule : [];
  ok('PUT /parts clear: график снят и в заявке, и в doc_registry',
    r.st === 200 && r.d.cleared === true && piCL.payment_kind == null
    && (Array.isArray(piCL.payment_schedule) ? piCL.payment_schedule.length : 0) === 0
    && drCL && drCL.payment_kind == null && drCLs.length === 0,
    `st=${r.st} pi=${piCL.payment_kind}/${JSON.stringify(piCL.payment_schedule)} dr=${drCL && drCL.payment_kind}/${JSON.stringify(drCLs)}`);

  // (в) PATCH черновика payment_kind/payment_schedule → синхронизируется в реестр
  const invPD = await mkInvoice({ supplier_name: `ООО ПАТЧ-ГРАФИКА ${stamp}`, amount: 20000 });
  const docPD = (await db.query(
    `INSERT INTO doc_registry (dir, package_type, ops_status, pay_status, counterparty_name, amount_gross,
       amount_net, vat_amount, vat_rate, has_vat, spend_kind, payment_invoice_id,
       doc_owner_id, created_by, updated_by)
     VALUES ('in','invoice','wait_pay','wait',$1,20000,20000,0,0,false,'other',$2,$3,$3,$3) RETURNING id`,
    [`ООО ПАТЧ-ГРАФИКА ${stamp}`, invPD.id, pm.id])).rows[0];
  docs.push(docPD.id);
  await db.query(`UPDATE payment_invoices SET doc_registry_id=$2 WHERE id=$1`, [invPD.id, docPD.id]);
  r = await call(pm, 'PATCH', `/payment-invoices/${invPD.id}`, {
    payment_kind: 'partial',
    payment_schedule: [
      { pct: 50, amount: 10000, due_at: '2026-12-18' },
      { pct: 50, amount: 10000, due_at: '2027-01-15' },
    ],
  });
  const drPD = (await db.query('SELECT payment_kind, payment_schedule FROM doc_registry WHERE id=$1', [docPD.id])).rows[0];
  const drPDs = Array.isArray(drPD?.payment_schedule) ? drPD.payment_schedule : [];
  ok('PATCH draft payment_kind/payment_schedule синхронизирует doc_registry',
    r.st === 200 && drPD && drPD.payment_kind === 'partial' && drPDs.length === 2
    && drPDs.reduce((s, x) => s + Number(x.amount), 0) === 20000,
    `st=${r.st} dr=${drPD && drPD.payment_kind}/${JSON.stringify(drPDs)}`);

  // ── Чистка ──
  try {
    for (const id of created) {
      await db.query('DELETE FROM payment_invoice_payments WHERE payment_invoice_id=$1', [id]);
      await db.query('DELETE FROM approval_escalation WHERE payment_invoice_id=$1', [id]);
      await db.query('DELETE FROM payment_mail_tokens WHERE payment_id=$1', [id]);
      await db.query('DELETE FROM doc_reminder_log WHERE invoice_id=$1', [id]);
    }
    // V576 follow-up: карточки реестра, созданные согласованием ensureRegistryDoc,
    // после удаления заявок остаются с payment_invoice_id=NULL — чистим по stamp.
    await db.query(
      `DELETE FROM doc_registry
        WHERE payment_invoice_id = ANY($1::int[])
           OR invoice_number LIKE $2
           OR counterparty_name LIKE $3`,
      [created, '%' + stamp + '%', '%' + stamp + '%']);
    await db.query('DELETE FROM payment_invoices WHERE id = ANY($1::int[])', [created]);
    await db.query(`DELETE FROM suppliers WHERE name LIKE $1`, ['%' + stamp + '%']).catch(() => {});
    for (const d of docs) {
      await db.query('DELETE FROM notifications WHERE entity_type=$1 AND entity_id=$2', ['doc_registry', d]).catch(() => {});
      await db.query('DELETE FROM doc_registry WHERE id=$1', [d]).catch(() => {});
    }
  } catch (e) { console.log('  cleanup warn:', e.message); }
  fs.rmSync(tmp, { recursive: true, force: true });

  await db.end();
  console.log(`\n────────────────────────────\nИТОГ V576 follow-up: PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('ERR', e && e.stack ? e.stack : e);
  process.exit(1);
});
