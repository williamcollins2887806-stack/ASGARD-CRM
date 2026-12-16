'use strict';
/**
 * D-560i (четвёртый L3-аудит 12.12.2026) — гейт на СЕМЬ обходов цепочки оплаты.
 *
 * У каждого запрета есть контрольный случай: неоплаченный счёт по-прежнему
 * удаляется, отклоняется, переподаётся и получает вопрос. Запрет не должен
 * превращаться в «кнопки не работают вообще».
 *
 * Все проверки — на клоне `asgard_crm_clone`, приложение-двойник `:3100`.
 * Свой счёт и своя строка реестра создаются на тест и удаляются в конце.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const { chromium } = require('playwright');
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

async function call(method, url, token, body) {
  const r = await fetch(BASE + url, {
    method,
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch (_) {}
  return { status: r.status, json };
}

const MARK = 'Проверка D-560i: обходы оплаты';

(async () => {
  const byRole = async (role) => (await pool.query(
    "SELECT id, login, name, role, email FROM users WHERE role=$1 ORDER BY id LIMIT 1", [role])).rows[0];
  const owner = await byRole('OFFICE_MANAGER');
  const dir = await byRole('DIRECTOR_GEN');
  const buh = await byRole('BUH');
  const adm = await byRole('ADMIN');
  if (!owner || !dir || !buh || !adm) { console.log('нет нужных ролей'); process.exit(1); }
  const tOwner = tok(owner); const tDir = tok(dir); const tBuh = tok(buh); const tAdm = tok(adm);

  /* ── подготовка: строки, которые обязана пережить защита ─────────────── */
  async function mkInvoice(fields) {
    const cols = Object.keys(fields);
    const vals = cols.map((c) => fields[c]);
    const ph = cols.map((_, i) => '$' + (i + 1));
    const { rows } = await pool.query(
      `INSERT INTO payment_invoices (${cols.join(',')}) VALUES (${ph.join(',')}) RETURNING id`, vals);
    return rows[0].id;
  }
  const baseRow = { supplier_name: MARK, amount: 5000, created_by: owner.id, submitted_at: new Date() };

  const invPaid = await mkInvoice({ ...baseRow, status: 'paid', payment_status: 'paid' });
  const invCash = await mkInvoice({ ...baseRow, status: 'pending_payment', payment_status: 'cash_issued' });
  const invPpOnly = await mkInvoice({ ...baseRow, status: 'pending_payment', pp_number: 'ПП-560i', pp_date: '2026-12-01' });
  const invPaidRework = await mkInvoice({ ...baseRow, status: 'rework', payment_status: 'rework', payment_comment: 'Оплачено, п/п нет', pp_number: 'ПП-RW' });
  const invFree = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: null });
  const invFree2 = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: null });
  const invFreeRework = await mkInvoice({ ...baseRow, status: 'rework', payment_status: 'rework', payment_comment: 'исправьте дату' });
  const invBuhQuestion = await mkInvoice({ ...baseRow, status: 'rework', payment_status: null, dir_comment: 'директор вернул' });
  const invDraftPaid = await mkInvoice({ ...baseRow, status: 'draft', pp_number: 'ПП-DRAFT' });
  const invDraftFree = await mkInvoice({ ...baseRow, status: 'draft' });
  const made = [invPaid, invCash, invPpOnly, invPaidRework, invFree, invFree2, invFreeRework,
    invBuhQuestion, invDraftPaid, invDraftFree];

  /* Строка реестра, привязанная к оплаченному и к неоплаченному счёту —
     для проверки delete-chain. */
  async function mkDoc(invoiceId, ops) {
    const { rows } = await pool.query(
      `INSERT INTO doc_registry
         (dir, package_type, ops_status, counterparty_name, contract_mode,
          amount_gross, amount_net, vat_amount, vat_rate, has_vat,
          pay_status, closing_json, purpose_customer, purpose_asgard,
          purpose_consumables, wh_status, attachments, parsed_json,
          is_incomplete, incomplete_reasons, payment_source,
          obs_letter_status, contract_has_scan, contract_has_original,
          spend_kind, doc_owner_id, created_by, payment_invoice_id)
       VALUES ('in','invoice',$1,$2,'none',5000,5000,0,0,false,
          'unpaid','{}'::jsonb,false,false,false,'none','[]'::jsonb,'{}'::jsonb,
          false,'{}',  'regular','none',false,false,
          'work',$3,$3,$4) RETURNING id`,
      [ops, MARK, owner.id, invoiceId]);
    return rows[0].id;
  }
  const docPaid = await mkDoc(invPaid, 'new');
  const docCash = await mkDoc(invCash, 'new');
  const docPaidRework = await mkDoc(invPaidRework, 'new');
  const docFree = await mkDoc(invFree, 'new');
  const docsMade = [docPaid, docCash, docPaidRework, docFree];

  const invoiceRow = async (id) => (await pool.query(
    `SELECT status, payment_status, pp_number, payment_comment, dir_comment,
            payment_doc_id, buh_acted_at, dir_decided_at
       FROM payment_invoices WHERE id=$1`, [id])).rows[0];
  const docRow = async (id) => (await pool.query(
    'SELECT deleted_at FROM doc_registry WHERE id=$1', [id])).rows[0];

  /* ── F1. delete-chain не сносит цепочку с деньгами ──────────────────── */
  console.log('=== F1. delete-chain обходит запрет удаления ===');
  for (const [label, docId, invId] of [
    ['оплата (paid/paid)', docPaid, invPaid],
    ['наличные (cash_issued)', docCash, invCash],
    ['оплата + остаток rework', docPaidRework, invPaidRework],
  ]) {
    const r = await call('POST', `/api/doc-registry/${docId}/delete-chain`, tAdm, { confirm: true });
    ok(`delete-chain: ${label} → 409`, r.status === 409,
      `HTTP ${r.status} ${(r.json && (r.json.error || '')).slice(0, 40)}`);
    ok(`delete-chain: ${label} — счёт жив`, !!(await invoiceRow(invId)));
    ok(`delete-chain: ${label} — строка не в корзине`, (await docRow(docId)).deleted_at === null);
  }
  {
    const r = await call('POST', `/api/doc-registry/${docFree}/delete-chain`, tAdm, { confirm: true });
    ok('delete-chain: неоплаченный удаляется (контроль)', r.status === 200,
      `HTTP ${r.status} ${(r.json && (r.json.error || '')).slice(0, 40)}`);
    ok('delete-chain: контроль — счёт удалён', !(await invoiceRow(invFree)));
    ok('delete-chain: контроль — строка в корзине', (await docRow(docFree)).deleted_at !== null);
  }

  /* ── F2. directorReject не отклоняет оплаченный ─────────────────────── */
  console.log('\n=== F2. directorReject и оплаченный счёт ===');
  {
    const r = await call('POST', `/api/approval/payment_invoices/${invFree2}/reject`, tDir,
      { comment: 'нет оснований' });
    ok('reject: неоплаченный отклоняется (контроль)', r.status === 200, `HTTP ${r.status}`);
    ok('reject: контроль — статус rejected', (await invoiceRow(invFree2)).status === 'rejected');
  }
  {
    /* Оплаченный счёт в статусе ожидания директора — самый прямой обход:
       доска директора показывает его кнопкой «Отказать». */
    const inv = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: 'paid' });
    const r = await call('POST', `/api/approval/payment_invoices/${inv}/reject`, tDir,
      { comment: 'оплаченный, но отклоняю' });
    ok('reject: оплаченный → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && (r.json.code || '')).slice(0, 40)}`);
    const row = await invoiceRow(inv);
    ok('reject: оплаченный остался awaiting_dir', row.status === 'awaiting_dir', row.status);
    ok('reject: причина не записалась', !String(row.dir_comment || '').trim(), String(row.dir_comment));
    made.push(inv);
  }

  /* ── F3. Удаление одного счёта ──────────────────────────────────────── */
  console.log('\n=== F3. Одиночное удаление и поля факта платежа ===');
  for (const [label, invId] of [
    ['paid', invPaid], ['cash_issued', invCash], ['только номер ПП', invPpOnly],
  ]) {
    const r = await call('DELETE', `/api/payment-invoices/${invId}`, tOwner);
    ok(`DELETE: ${label} → 409`, r.status === 409, `HTTP ${r.status}`);
    ok(`DELETE: ${label} — строка жива`, !!(await invoiceRow(invId)));
  }

  /* ── F4. Массовое удаление черновиков ──────────────────────────────── */
  console.log('\n=== F4. /drafts/delete и след ПП у черновика ===');
  {
    const r = await call('POST', '/api/payment-invoices/drafts/delete', tOwner,
      { ids: [invDraftPaid, invDraftFree] });
    ok('/drafts/delete: отвечает 200', r.status === 200, `HTTP ${r.status}`);
    const deleted = (r.json && r.json.deleted) || [];
    const skipped = (r.json && r.json.skipped) || [];
    ok('/drafts/delete: черновик со следом ПП НЕ удалён', !deleted.includes(invDraftPaid),
      `deleted=${JSON.stringify(deleted)}`);
    ok('/drafts/delete: причина отказа названа', skipped.some((s) => Number(s.id) === Number(invDraftPaid)),
      JSON.stringify(skipped));
    ok('/drafts/delete: черновик со следом ПП жив', !!(await invoiceRow(invDraftPaid)));
    ok('/drafts/delete: чистый черновик удалён (контроль)', deleted.includes(invDraftFree));
  }

  /* ── F5. Вопрос по счёту ────────────────────────────────────────────── */
  console.log('\n=== F5. «Вопрос» по счёту ===');
  {
    const inv = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: null });
    made.push(inv);
    const r = await call('POST', `/api/approval/payment_invoices/${inv}/question`, tDir,
      { comment: 'уточните номер договора' });
    ok('вопрос директора: 200', r.status === 200, `HTTP ${r.status} ${(r.json && (r.json.error || '')).slice(0, 50)}`);
    const row = await invoiceRow(inv);
    ok('вопрос директора: status=rework', row.status === 'rework', String(row.status));
    ok('вопрос директора: текст в dir_comment', row.dir_comment === 'уточните номер договора', String(row.dir_comment));
    ok('вопрос директора: отметка решения', !!row.dir_decided_at);
  }
  {
    /* Бухгалтерский вопрос по счёту, который директор уже вернул:
       раньше он падал в ветку директора и подписывался «вернул директор». */
    const r = await call('POST', `/api/approval/payment_invoices/${invBuhQuestion}/question`, tBuh,
      { comment: 'нужен акт сверки' });
    ok('вопрос бухгалтерии: 200', r.status === 200, `HTTP ${r.status} ${(r.json && (r.json.error || '')).slice(0, 50)}`);
    const row = await invoiceRow(invBuhQuestion);
    ok('вопрос бухгалтерии: payment_comment', row.payment_comment === 'нужен акт сверки', String(row.payment_comment));
    ok('вопрос бухгалтерии: payment_status=rework', row.payment_status === 'rework', String(row.payment_status));
    ok('вопрос бухгалтерии: buh_acted_at заполнен', !!row.buh_acted_at);
  }
  {
    const inv = await mkInvoice({ ...baseRow, status: 'pending_payment', payment_status: 'paid' });
    made.push(inv);
    const r = await call('POST', `/api/approval/payment_invoices/${inv}/question`, tBuh, { comment: 'вопрос по оплаченному' });
    ok('вопрос по оплаченному → 409', r.status === 409, `HTTP ${r.status}`);
  }

  /* ── F6. Реестр «Возвращённые»: счётчики и содержимое ──────────────── */
  console.log('\n=== F6. Реестр возвращённых и KPI ===');
  {
    const r = await call('GET', '/api/payment-invoices/returned?limit=500', tAdm);
    const items = (r.json && r.json.items) || [];
    const total = r.json && r.json.total;
    ok('реестр: total = длине выборки', total === items.length, `total=${total}, items=${items.length}`);
    ok('реестр: оплаченный с остатком rework не показан',
      !items.some((x) => Number(x.id) === Number(invPaidRework)));
    ok('реестр: возвращённый неоплаченный показан',
      items.some((x) => Number(x.id) === Number(invFreeRework)));

    const sql = (await pool.query(
      `SELECT count(*)::int AS n FROM payment_invoices
        WHERE (status IN ('rejected','rework') OR payment_status='rework')
          AND status <> 'paid'
          AND COALESCE(payment_status,'') NOT IN ('paid','cash_issued','cash_received','expense_reported')
          AND pp_number IS NULL AND pp_date IS NULL AND payment_doc_id IS NULL`)).rows[0].n;
    ok('реестр: total = SQL-эталон', total === sql, `API ${total} / SQL ${sql}`);

    const mine = await call('GET', '/api/my-requests?limit=500&all=1', tAdm);
    const kpi = (mine.json && mine.json.invoices && mine.json.invoices.kpi) || {};
    ok('KPI.returned = реестр при all=1', kpi.returned === sql, `kpi=${kpi.returned} / SQL=${sql}`);

    /* Инициатор: плитка обязана совпасть с ЕГО реестром, а не с чужим. */
    const ownReg = await call('GET', '/api/payment-invoices/returned?all=0', tOwner);
    const ownTotal = ownReg.json && ownReg.json.total;
    const ownMine = await call('GET', '/api/my-requests?limit=500', tOwner);
    const ownKpi = (ownMine.json && ownMine.json.invoices && ownMine.json.invoices.kpi) || {};
    ok('инициатор: KPI.returned = его реестр', ownKpi.returned === ownTotal,
      `kpi=${ownKpi.returned} / own=${ownTotal}`);
  }

  /* ── F7. Переподача оплаченного ────────────────────────────────────── */
  console.log('\n=== F7. Переподача ===');
  {
    const r = await call('POST', `/api/approval/payment_invoices/${invPaidRework}/resubmit`, tOwner, {});
    ok('переподача оплаченного → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && (r.json.code || '')).slice(0, 40)}`);
    const row = await invoiceRow(invPaidRework);
    ok('переподача: след оплаты на месте', row.pp_number === 'ПП-RW', String(row.pp_number));
  }
  {
    const r = await call('POST', `/api/approval/payment_invoices/${invFreeRework}/resubmit`, tOwner, {});
    ok('переподача неоплаченного принята (контроль)', r.status === 200, `HTTP ${r.status}`);
    ok('переподача: статус awaiting_dir', (await invoiceRow(invFreeRework)).status === 'awaiting_dir');
  }

  /* ── F8. Реальные маршруты UI: кнопки директора ─────────────────────── */
  /* Пятый L3-аудит (13.12.2026) поймал, что гейт проверял ТОЛЬКО сервисный
     маршрут `/api/approval/.../reject`, а весь интерфейс (desktop-карточка,
     approval_payment.js, mobile Approvals.jsx/Procurement.jsx) и решение по
     партии ходят в `/api/payment-invoices/:id/dir-reject` и `.../dir-approve`.
     Обход жил ровно там. Теперь проверяются все три входа. */
  console.log('\n=== F8. Кнопки директора: dir-approve и dir-reject ===');
  {
    const invRej = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: 'paid', pp_number: 'ПП-REJ' });
    made.push(invRej);
    const r = await call('POST', `/api/payment-invoices/${invRej}/dir-reject`, tDir,
      { comment: 'оплаченный, но отклоняю' });
    ok('dir-reject: оплаченный → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && (r.json.code || r.json.error || '')).slice(0, 40)}`);
    const row = await invoiceRow(invRej);
    ok('dir-reject: статус не стал rejected', row.status === 'awaiting_dir', String(row.status));
    ok('dir-reject: чужой комментарий не записан', !String(row.dir_comment || '').trim(),
      String(row.dir_comment));
  }
  {
    const invApp = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: 'cash_issued' });
    made.push(invApp);
    const r = await call('POST', `/api/payment-invoices/${invApp}/dir-approve`, tDir, {});
    ok('dir-approve: наличные → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && (r.json.code || '')).slice(0, 40)}`);
    const row = await invoiceRow(invApp);
    ok('dir-approve: след наличных не стёрт', row.payment_status === 'cash_issued', String(row.payment_status));
  }
  {
    /* Главное последствие дефекта дефекта Д2: `dir-approve` писал
       `payment_status='pending_payment'` поверх `paid`, после чего `pay-bank`
       оплачивал счёт ВТОРОЙ раз. Проверяем именно эту последовательность. */
    const invPaid2 = await mkInvoice({
      ...baseRow, status: 'awaiting_dir', payment_status: 'paid', pp_number: 'ПП-DBL',
    });
    made.push(invPaid2);
    const r2 = await call('POST', `/api/payment-invoices/${invPaid2}/dir-approve`, tDir, {});
    ok('dir-approve: оплаченный банком → 409', r2.status === 409,
      `HTTP ${r2.status} ${(r2.json && (r2.json.code || '')).slice(0, 40)}`);
    const row2 = await invoiceRow(invPaid2);
    ok('dir-approve: отметка оплаты не стёрта', row2.payment_status === 'paid', String(row2.payment_status));
    ok('dir-approve: номер ПП не стёрт', row2.pp_number === 'ПП-DBL', String(row2.pp_number));
    const dbl = await call('POST', `/api/approval/payment_invoices/${invPaid2}/pay-bank`, tBuh,
      { comment: 'повторная оплата' });
    ok('повторная оплата того же счёта не проходит', dbl.status === 409, `HTTP ${dbl.status}`);
    const after = await invoiceRow(invPaid2);
    ok('после отказа номер ПП на месте', after.pp_number === 'ПП-DBL', String(after.pp_number));
  }
  {
    const invOk = await mkInvoice({ ...baseRow, status: 'awaiting_dir', payment_status: null });
    made.push(invOk);
    const r = await call('POST', `/api/payment-invoices/${invOk}/dir-approve`, tDir, {});
    ok('dir-approve: неоплаченный согласуется (контроль)', r.status === 200, `HTTP ${r.status}`);
    ok('dir-approve: стал pending_payment', (await invoiceRow(invOk)).status === 'pending_payment');
  }

  /* ── F9. Решение по партии ─────────────────────────────────────────── */
  console.log('\n=== F9. Решение по партии не трогает оплаченные ===');
  {
    const batchId = (await pool.query(
      `INSERT INTO payment_batches (title, created_by, status) VALUES ($1,$2,'awaiting_dir') RETURNING id`,
      [MARK, owner.id])).rows[0].id;
    const mkInBatch = async (ps) => {
      const { rows } = await pool.query(
        `INSERT INTO payment_invoices (status, payment_status, supplier_name, amount, created_by,
           submitted_at, batch_id) VALUES ('awaiting_dir',$1,$2,500,$3,NOW(),$4) RETURNING id`,
        [ps, MARK, owner.id, batchId]);
      made.push(rows[0].id);
      return rows[0].id;
    };
    const bPaid = await mkInBatch('paid');
    const bCash = await mkInBatch('cash_issued');
    const bFree = await mkInBatch(null);
    const r = await call('POST', `/api/payment-invoices/batches/${batchId}/decide`, tDir,
      { approve: [], reject: [bPaid, bCash, bFree], comment: 'отклоняю партию' });
    ok('партия: запрос принят', r.status === 200, `HTTP ${r.status}`);
    const rej = (r.json && r.json.rejected) || [];
    const skip = (r.json && r.json.skipped) || [];
    ok('партия: оплаченный не отклонён', !rej.includes(bPaid) && skip.includes(bPaid),
      `rejected=${JSON.stringify(rej)} skipped=${JSON.stringify(skip)}`);
    ok('партия: наличные не отклонены', !rej.includes(bCash) && skip.includes(bCash));
    ok('партия: чистый счёт отклонён (контроль)', rej.includes(bFree));
    for (const [label, id, want] of [['оплаченный', bPaid, 'awaiting_dir'], ['наличные', bCash, 'awaiting_dir']]) {
      const row = await invoiceRow(id);
      ok(`партия: ${label} остался awaiting_dir`, row.status === want, String(row.status));
      ok(`партия: ${label} без чужого комментария`, !String(row.dir_comment || '').trim(),
        String(row.dir_comment));
    }
  }

  /* ── F10. Браузер: кнопок возврата у оплаченного счёта нет ──────────── */
  console.log('\n=== F10. Десктоп: карточка оплаченного счёта ===');
  {
    /* Счёт с узнаваемым поставщиком, видимый в выдаче: оплачен, но помечен
       rework. Кнопки «Подать заново»/«Удалить возвращённый» появляться не
       должны — сервер их всё равно отклонит. */
    const invUi = await mkInvoice({
      ...baseRow,
      supplier_name: 'ПРОВЕРКА D-560i UI-ОПЛАЧЕН',
      status: 'rework',
      payment_status: 'rework',
      payment_comment: 'Оплачено, п/п нет',
      pp_number: 'ПП-UI-560I',
    });
    made.push(invUi);
    const browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript((x) => {
      localStorage.setItem('asgard_token', x); localStorage.setItem('auth_token', x);
    }, tAdm);
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    /* Открываем карточку по прямому адресу `#/approval-payment?id=...` — тот,
       что реально ставят колокольчик и пуш (payment-mail: link
       `#/approval-payment?id=`). Список «Счета на оплату» не используем:
       счёт может не попасть на первый экран, и проверка отсутствия кнопок
       ничего бы не доказывала. */
    await page.goto(BASE + `/#/approval-payment?id=${invUi}`, { waitUntil: 'commit', timeout: 60000 });
    await page.waitForTimeout(8000);
    const modalEl = page.locator('.proc-pay-modal').first();
    const hasModal = (await modalEl.count()) > 0;
    const modal = hasModal ? await modalEl.innerText() : '';
    ok('карточка счёта открылась модалкой', hasModal && modal.length > 50,
      hasModal ? modal.slice(0, 70).replace(/\n/g, ' | ') : 'модалки нет');
    if (hasModal) {
      /* Доказываем, что открылась ИМЕННО наша карточка, а не другая оплаченная:
         иначе проверка отсутствия кнопок ничего не стоит. */
      ok('открылась именно наша карточка', /UI-ОПЛАЧЕН/.test(modal),
        (modal.match(/UI-ОПЛАЧЕН/g) || []).join(',') || 'нет');
      ok('в карточке нет «Подать заново директору»', !/Подать заново директору/.test(modal),
        modal.match(/Подать заново[^\n]{0,30}/)?.[0] || 'нет');
      ok('в карточке нет «Удалить возвращённый счёт»', !/Удалить возвращённый счёт/.test(modal),
        modal.match(/Удалить возвращённый[^\n]{0,40}/)?.[0] || 'нет');
      ok('в карточке нет «Возвращён бухгалтерией»', !/Возвращён бухгалтерией/.test(modal),
        modal.match(/Возвращён бухгалтерией/)?.[0] || 'нет');
      ok('в карточке есть отметка оплаты', /ПП-UI-560I|Оплачено|Оплачен/.test(modal),
        modal.match(/ПП-UI-560I|Оплачено[^\n]{0,20}|Оплачен[^\n]{0,20}/)?.[0] || 'нет');
      /* Директорская карточка (`approval_payment.js`) и карточка списка
         (`procurement-page.js`) — два разных файла. У оплаченного счёта
         кнопки решения не рисуются ни там, ни там: сервер их отклонит (409),
         и нажимать их незачем. */
      const aprBtn = await page.locator('#dir-approve').count();
      const rejBtn = await page.locator('#dir-reject').count();
      ok('нет кнопки «Согласовать» у оплаченного', aprBtn === 0, `найдено ${aprBtn}`);
      ok('нет кнопки «Вернуть» у оплаченного', rejBtn === 0, `найдено ${rejBtn}`);
      ok('вместо кнопок — пояснение об оплате', /уже оплачен/i.test(modal),
        modal.match(/Сч[ёе]т уже оплачен[^\n]{0,30}/)?.[0] || 'нет');
    }
    ok('нет JS-ошибок', errs.length === 0, errs.slice(0, 2).join(' | ') || '0');
    await browser.close();
  }

  /* ── уборка ─────────────────────────────────────────────────────────── */
  await pool.query('DELETE FROM doc_registry WHERE counterparty_name=$1', [MARK]);
  await pool.query('DELETE FROM payment_invoices WHERE id = ANY($1::int[])', [made]);
  await pool.query('DELETE FROM payment_invoices WHERE supplier_name=$1', [MARK]);
  await pool.query('DELETE FROM payment_batches WHERE title=$1', [MARK]);
  ok('тестовые строки убраны',
    (await pool.query('SELECT 1 FROM payment_invoices WHERE supplier_name=$1', [MARK])).rowCount === 0
    && (await pool.query('SELECT 1 FROM doc_registry WHERE counterparty_name=$1', [MARK])).rowCount === 0);

  await pool.end();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'ОБХОДЫ ОПЛАТЫ ЗАКРЫТЫ' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('ПАДЕНИЕ:', e && e.message);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
