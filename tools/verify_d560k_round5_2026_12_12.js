'use strict';
/**
 * D-560k (шестой L3-аудит 13.12.2026) — гейт на обходы, найденные после D-560j:
 *   H1) withdraw оплаченного счёта возвращает его в черновик;
 *   H2) pay-bank оплачивает счёт, лежащий У ДИРЕКТОРА
 *       (`status='awaiting_dir'`, `payment_status='pending_payment'`);
 *   H3) issue-cash выдаёт наличные такому же счёту;
 *   H4) attach-invoice стирает `payment_status='cash_issued'`;
 *   H5) cleanup-drafts закрывает оплаченный черновик с причиной возврата;
 *   H6) TTL-крон уводит в архив `awaiting_dir` с деньгами;
 *   H7) issue-cash по счёту падает на FK `cash_balance_log`.
 *
 * У каждого запрета — контрольный случай: неоплаченный счёт по-прежнему
 * отзывается, оплачивается, получает наличные. Иначе «запрет» = «не работает».
 *
 * Клон `asgard_crm_clone`, приложение-двойник `:3100`. Свои строки создаются
 * на тест и удаляются в конце.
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

const MARK = 'Проверка D-560k: обходы оплаты';

(async () => {
  const byRole = async (role) => (await pool.query(
    'SELECT id, login, name, role, email FROM users WHERE role=$1 ORDER BY id LIMIT 1', [role])).rows[0];
  const owner = await byRole('OFFICE_MANAGER');
  const dir = await byRole('DIRECTOR_GEN');
  const buh = await byRole('BUH');
  const adm = await byRole('ADMIN');
  if (!owner || !dir || !buh || !adm) { console.log('нет нужных ролей'); process.exit(1); }
  const tOwner = tok(owner); const tDir = tok(dir); const tBuh = tok(buh); const tAdm = tok(adm);

  async function mkInvoice(fields) {
    const cols = Object.keys(fields);
    const ph = cols.map((_, i) => '$' + (i + 1));
    const { rows } = await pool.query(
      `INSERT INTO payment_invoices (${cols.join(',')}) VALUES (${ph.join(',')}) RETURNING id`,
      cols.map((c) => fields[c]));
    return rows[0].id;
  }
  const baseRow = { supplier_name: MARK, amount: 5000, created_by: owner.id, submitted_at: new Date() };
  const made = [];
  const mk = async (f) => { const id = await mkInvoice({ ...baseRow, ...f }); made.push(id); return id; };
  const row = async (id) => (await pool.query(
    `SELECT status, payment_status, pp_number, dir_comment FROM payment_invoices WHERE id=$1`, [id])).rows[0];

  /* ── H1. withdraw оплаченного счёта ─────────────────────────────────── */
  console.log('=== H1. Отзыв: оплаченный счёт не возвращается в черновик ===');
  {
    const paid = await mk({ status: 'awaiting_dir', payment_status: 'paid', pp_number: 'ПП-K-1' });
    const r = await call('POST', `/api/payment-invoices/${paid}/withdraw`, tOwner, {});
    ok('withdraw: оплаченный → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const after = await row(paid);
    ok('withdraw: статус не стал draft', after.status === 'awaiting_dir', after.status);
    ok('withdraw: след оплаты цел',
      after.payment_status === 'paid' && after.pp_number === 'ПП-K-1',
      `${after.payment_status}/${after.pp_number}`);

    const cash = await mk({ status: 'awaiting_dir', payment_status: 'cash_issued' });
    const r2 = await call('POST', `/api/payment-invoices/${cash}/withdraw`, tOwner, {});
    ok('withdraw: наличные → 409', r2.status === 409, `HTTP ${r2.status}`);
    ok('withdraw: наличные не стёрты', (await row(cash)).payment_status === 'cash_issued');

    const free = await mk({ status: 'awaiting_dir', payment_status: null });
    const r3 = await call('POST', `/api/payment-invoices/${free}/withdraw`, tOwner, {});
    ok('withdraw: неоплаченный отзывается (контроль)', r3.status === 200, `HTTP ${r3.status}`);
    ok('withdraw: контроль — стал draft', (await row(free)).status === 'draft');
  }

  /* ── H2. pay-bank на счёт у директора ───────────────────────────────── */
  console.log('\n=== H2. pay-bank: счёт у директора не оплачивается ===');
  {
    /* Ровно этот случай: переподача оставила payment_status='pending_payment',
       а status вернулся в 'awaiting_dir'. */
    const wait = await mk({ status: 'awaiting_dir', payment_status: 'pending_payment' });
    const r = await call('POST', `/api/approval/payment_invoices/${wait}/pay-bank`, tBuh,
      { comment: 'в обход директора' });
    ok('pay-bank: awaiting_dir → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const after = await row(wait);
    ok('pay-bank: счёт не стал paid', after.status !== 'paid', after.status);
    ok('pay-bank: payment_status не paid', after.payment_status !== 'paid', after.payment_status);

    const good = await mk({ status: 'pending_payment', payment_status: 'pending_payment' });
    const r2 = await call('POST', `/api/approval/payment_invoices/${good}/pay-bank`, tBuh,
      { comment: 'оплата по регламенту' });
    ok('pay-bank: согласованный оплачивается (контроль)', r2.status === 200, `HTTP ${r2.status}`);
    ok('pay-bank: контроль — статус paid', (await row(good)).status === 'paid');
  }

  /* ── H3. issue-cash на счёт у директора ─────────────────────────────── */
  console.log('\n=== H3. issue-cash: счёт у директора не получает наличные ===');
  {
    const wait = await mk({ status: 'awaiting_dir', payment_status: 'pending_payment' });
    const r = await call('POST', `/api/approval/payment_invoices/${wait}/issue-cash`, tBuh,
      { amount: 100, comment: 'в обход директора' });
    ok('issue-cash: awaiting_dir → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    ok('issue-cash: наличные не выданы',
      (await row(wait)).payment_status === 'pending_payment', (await row(wait)).payment_status);
  }

  /* ── H4. attach-invoice не стирает след наличных ────────────────────── */
  console.log('\n=== H4. attach-invoice: заявка с деньгами не становится счётом ===');
  {
    const docId = (await pool.query(
      `INSERT INTO doc_registry
         (dir, package_type, ops_status, counterparty_name, contract_mode,
          amount_gross, amount_net, vat_amount, vat_rate, has_vat,
          pay_status, closing_json, purpose_customer, purpose_asgard,
          purpose_consumables, wh_status, attachments, parsed_json,
          is_incomplete, incomplete_reasons, payment_source,
          obs_letter_status, contract_has_scan, contract_has_original,
          spend_kind, doc_owner_id, created_by)
       VALUES ('in','request','new',$1,'none',5000,5000,0,0,false,
          'unpaid','{}'::jsonb,false,false,false,'none','[]'::jsonb,'{}'::jsonb,
          false,'{}','regular','none',false,false,
          'work',$2,$2) RETURNING id`,
      [MARK, owner.id])).rows[0].id;
    const inv = await mk({ status: 'awaiting_dir', payment_status: 'cash_issued', doc_registry_id: docId });
    const r = await call('POST', `/api/payment-invoices/${inv}/attach-invoice`, tOwner,
      { file_path: 'uploads/payment-invoices/проверка-560k.pdf', file_name: 'проверка-560k.pdf' });
    ok('attach-invoice: след наличных → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    ok('attach-invoice: payment_status не стёрт',
      (await row(inv)).payment_status === 'cash_issued', (await row(inv)).payment_status);
    ok('attach-invoice: статус не сброшен',
      (await row(inv)).status === 'awaiting_dir', (await row(inv)).status);
  }

  /* ── H5. cleanup-drafts не закрывает оплаченный черновик ────────────── */
  console.log('\n=== H5. cleanup-drafts: черновик с деньгами не закрывается ===');
  {
    const old = new Date(Date.now() - 400 * 3600 * 1000);
    const paidDraft = await mk({ status: 'draft', payment_status: 'paid', created_at: old });
    const freeDraft = await mk({ status: 'draft', created_at: old });
    const r = await call('POST', '/api/payment-invoices/cleanup-drafts', tAdm, { hours: 168 });
    ok('cleanup-drafts: 200', r.status === 200, `HTTP ${r.status}`);
    const a = await row(paidDraft);
    ok('cleanup-drafts: оплаченный черновик не закрыт', a.status === 'draft', a.status);
    ok('cleanup-drafts: причина возврата не приписана', !a.dir_comment, a.dir_comment || 'пусто');
    ok('cleanup-drafts: чистый черновик закрыт (контроль)',
      (await row(freeDraft)).status === 'rejected', (await row(freeDraft)).status);
  }

  /* ── H6. TTL-крон не архивирует счёт с деньгами ────────────────────── */
  console.log('\n=== H6. TTL-крон: оплаченный awaiting_dir не уходит в архив ===');
  {
    const past = new Date(Date.now() - 48 * 3600 * 1000);
    const paidWait = await mk({ status: 'awaiting_dir', payment_status: 'paid', approval_expires_at: past });
    const freeWait = await mk({ status: 'awaiting_dir', payment_status: null, approval_expires_at: past });
    const ttl = require('../src/services/doc-approval-ttl');
    const res = await ttl.archiveExpired(pool, null);
    ok('TTL: крон отработал', res && typeof res.archived === 'number', JSON.stringify(res));
    ok('TTL: оплаченный не в архиве', (await row(paidWait)).status === 'awaiting_dir',
      (await row(paidWait)).status);
    ok('TTL: просроченный неоплаченный в архиве (контроль)',
      (await row(freeWait)).status === 'archived', (await row(freeWait)).status);
  }

  /* ── H7. issue-cash по счёту не падает на FK кассы ─────────────────── */
  console.log('\n=== H7. issue-cash по счёту: FK кассы ===');
  {
    const inv = await mk({ status: 'pending_payment', payment_status: 'pending_payment' });
    const bal = (await pool.query(
      'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0];
    const cur = bal ? Number(bal.amount) : 0;
    if (cur < 500) {
      await pool.query(
        `INSERT INTO cash_balance_log (amount, change_amount, change_type, description, user_id)
         VALUES ($1, 500, 'income', 'Проверка D-560k: пополнение кассы', $2)`,
        [cur + 500, adm.id]);
    }
    const before = (await pool.query(
      'SELECT count(*)::int n FROM cash_balance_log')).rows[0].n;
    const r = await call('POST', `/api/approval/payment_invoices/${inv}/issue-cash`, tBuh,
      { amount: 100, comment: 'выдача по счёту' });
    ok('issue-cash по счёту не 500', r.status !== 500,
      `HTTP ${r.status} ${(r.json && r.json.error) || ''}`);
    ok('issue-cash по счёту: 200', r.status === 200, `HTTP ${r.status}`);
    const after = (await pool.query(
      'SELECT count(*)::int n FROM cash_balance_log')).rows[0].n;
    ok('issue-cash: запись в кассе появилась', after === before + 1, `${before} → ${after}`);
    ok('issue-cash: след в счёте', (await row(inv)).payment_status === 'cash_issued',
      (await row(inv)).payment_status);
  }

  /* ── H8. pay-bank не платит второй раз (наличные, отчёт, ПП) ────────── */
  console.log('\n=== H8. pay-bank: след денег любой природы блокирует оплату ===');
  {
    /* D-560l (седьмой L3-аудит): `status` для наличных источником истины НЕ
       является — issue-cash меняет только payment_status. Счёт с выданными
       наличными оставался в очереди и оплачивался банком второй раз. */
    const cases = [
      ['наличные (cash_issued)', { status: 'pending_payment', payment_status: 'cash_issued' }, 'cash_issued'],
      ['отчёт о расходе (expense_reported)', { status: 'pending_payment', payment_status: 'expense_reported' }, 'expense_reported'],
      ['только номер ПП', { status: 'pending_payment', payment_status: 'pending_payment', pp_number: 'ПП-L3-EXIST' }, 'ПП-L3-EXIST'],
      ['получены наличные (cash_received)', { status: 'pending_payment', payment_status: 'cash_received' }, 'cash_received'],
    ];
    for (const [label, fields, keep] of cases) {
      const inv = await mk(fields);
      const r = await call('POST', `/api/approval/payment_invoices/${inv}/pay-bank`, tBuh,
        { comment: 'вторая оплата', skip_pp: true });
      ok(`pay-bank: ${label} → 409`, r.status === 409,
        `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
      const after = await row(inv);
      ok(`pay-bank: ${label} — след цел`, after.payment_status === keep || after.pp_number === keep,
        `${after.payment_status}/${after.pp_number}`);
      ok(`pay-bank: ${label} — статус не paid`, after.status !== 'paid', after.status);
    }
  }

  /* ── H9. issue-cash не выдаёт наличные поверх банковского платежа ───── */
  console.log('\n=== H9. issue-cash: наличные поверх уже проведённого платежа ===');
  {
    const inv = await mk({ status: 'pending_payment', payment_status: 'pending_payment', pp_number: 'ПП-L3-BANKPAID' });
    const balBefore = Number((await pool.query(
      'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
    const r = await call('POST', `/api/approval/payment_invoices/${inv}/issue-cash`, tBuh,
      { amount: 100, comment: 'наличные поверх ПП' });
    ok('issue-cash поверх ПП → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const after = await row(inv);
    ok('issue-cash: след ПП цел', after.payment_status === 'pending_payment' && after.pp_number === 'ПП-L3-BANKPAID',
      `${after.payment_status}/${after.pp_number}`);
    const balAfter = Number((await pool.query(
      'SELECT amount FROM cash_balance_log ORDER BY created_at DESC, id DESC LIMIT 1')).rows[0].amount);
    ok('issue-cash: касса не списана', balAfter === balBefore, `${balBefore} → ${balAfter}`);
  }

  /* ── H10. submit не стирает след денег у черновика ──────────────────── */
  console.log('\n=== H10. submit: черновик с деньгами не подаётся ===');
  {
    const inv = await mk({ status: 'draft', payment_status: 'cash_issued' });
    const r = await call('POST', '/api/payment-invoices/submit', tOwner, { ids: [inv] });
    ok('submit: отвечает 200', r.status === 200, `HTTP ${r.status}`);
    const skipped = (r.json && r.json.skipped) || [];
    ok('submit: черновик с наличными пропущен',
      skipped.some((s) => Number(s.id) === Number(inv) && s.reason === 'paid_forbidden'),
      JSON.stringify(skipped));
    const after = await row(inv);
    ok('submit: след наличных цел', after.payment_status === 'cash_issued', after.payment_status);
    ok('submit: статус остался draft', after.status === 'draft', after.status);
  }

  /* ── H11. pay-bank не затирает payment_doc_id и комментарий ─────────── */
  console.log('\n=== H11. pay-bank: чужой ПП-документ не отвязывается ===');
  {
    const inv = await mk({
      status: 'pending_payment', payment_status: 'pending_payment',
      payment_comment: 'исходный комментарий',
    });
    /* payment_doc_id — FK на documents. Заводим настоящий документ, иначе
       проверка падает на 23503 и ничего не доказывает.
       D-560l: наличие привязанного ПП-документа — уже факт платежа, поэтому
       оплата обязана получить 409, а документ и комментарий — остаться. */
    const docId = (await pool.query(
      `INSERT INTO documents (filename, original_name, type, uploaded_by)
       VALUES ('proverka-560l-pp.pdf', 'Проверка D-560l: ПП', 'payment_order', $1) RETURNING id`,
      [owner.id]).catch(() => ({ rows: [] }))).rows[0];
    if (docId) {
      await pool.query('UPDATE payment_invoices SET payment_doc_id=$2 WHERE id=$1', [inv, docId.id]);
      const r = await call('POST', `/api/approval/payment_invoices/${inv}/pay-bank`, tBuh, {});
      ok('pay-bank при привязанном ПП → 409', r.status === 409,
        `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
      const after = (await pool.query(
        'SELECT payment_doc_id, payment_comment FROM payment_invoices WHERE id=$1', [inv])).rows[0];
      ok('pay-bank: payment_doc_id не затёрт', after.payment_doc_id === docId.id,
        `${after.payment_doc_id} (было ${docId.id})`);
      ok('pay-bank: комментарий не затёрт',
        String(after.payment_comment || '') === 'исходный комментарий', after.payment_comment);

      /* Контроль: пустой комментарий при нормальной оплате не должен стереть
         уже существующий текст — проверяем на счёте без ПП. */
      const inv2 = await mk({ status: 'pending_payment', payment_status: 'pending_payment' });
      await pool.query('UPDATE payment_invoices SET payment_comment=$2 WHERE id=$1', [inv2, 'прежний текст']);
      const r2 = await call('POST', `/api/approval/payment_invoices/${inv2}/pay-bank`, tBuh, {});
      const after2 = (await pool.query(
        'SELECT payment_comment FROM payment_invoices WHERE id=$1', [inv2])).rows[0];
      ok('pay-bank без комментария: текст не стёрт (контроль)',
        r2.status === 200 && String(after2.payment_comment || '') === 'прежний текст',
        `HTTP ${r2.status} / ${after2.payment_comment}`);

      /* D-560p: счёт с `payment_doc_id` теперь защищён и на уровне триггера,
         поэтому сначала снимаем привязку, и только потом удаляем документ. */
      await pool.query('UPDATE payment_invoices SET payment_doc_id=NULL WHERE id=$1', [inv]);
      await pool.query('DELETE FROM documents WHERE id=$1', [docId.id]);
    } else {
      ok('pay-bank: есть documents для FK', false, 'не удалось создать документ');
    }
  }

  /* ── H12. recognize не переписывает сумму оплаченного счёта ─────────── */
  console.log('\n=== H12. recognize: поля оплаченного счёта не переписываются ===');
  {
    const inv = await mk({
      status: 'paid', payment_status: 'paid', pp_number: 'ПП-L3-REC',
      amount: 1, file_path: 'uploads/payment-invoices/проверка-560l.pdf',
    });
    const r = await call('POST', `/api/payment-invoices/${inv}/recognize`, tOwner, {});
    ok('recognize: оплаченный → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const after = (await pool.query('SELECT amount FROM payment_invoices WHERE id=$1', [inv])).rows[0];
    ok('recognize: сумма не переписана', Number(after.amount) === 1, String(after.amount));
  }

  /* ── H13. PATCH: черновик с деньгами не правится по сумме ───────────── */
  console.log('\n=== H13. PATCH: черновик с движением денег не меняет сумму ===');
  {
    const inv = await mk({
      status: 'draft', payment_status: 'cash_issued', amount: 5000,
      line_items_json: JSON.stringify([{ name: 'Позиция H13', qty: 1, price: 5000, sum: 5000 }]),
    });
    const r = await call('PATCH', `/api/payment-invoices/${inv}`, tOwner, { amount: 99999 });
    ok('PATCH суммы черновика с наличными → 409', r.status === 409,
      `HTTP ${r.status} ${(r.json && r.json.code) || ''}`);
    const after = (await pool.query('SELECT amount, payment_status FROM payment_invoices WHERE id=$1', [inv])).rows[0];
    ok('PATCH: сумма не подменена', Number(after.amount) === 5000, String(after.amount));
    ok('PATCH: след наличных цел', after.payment_status === 'cash_issued', after.payment_status);

    const inv2 = await mk({
      status: 'draft', payment_status: 'cash_issued', amount: 5000,
      line_items_json: JSON.stringify([{ name: 'Позиция H13b', qty: 1, price: 5000, sum: 5000 }]),
    });
    const r2 = await call('PATCH', `/api/payment-invoices/${inv2}`, tOwner,
      { line_items_json: [{ name: 'Подмена', qty: 1, price: 1, sum: 1 }] });
    ok('PATCH позиций черновика с наличными → 409', r2.status === 409, `HTTP ${r2.status}`);
    const after2 = (await pool.query('SELECT line_items_json FROM payment_invoices WHERE id=$1', [inv2])).rows[0];
    const n2 = (Array.isArray(after2.line_items_json) ? after2.line_items_json : []).length;
    ok('PATCH: позиции не подменены', n2 === 1
      && String(after2.line_items_json[0].name || '') === 'Позиция H13b', JSON.stringify(after2.line_items_json).slice(0, 80));

    /* Контроль: черновик БЕЗ денег правится как раньше. */
    const free = await mk({ status: 'draft', payment_status: null, amount: 5000 });
    const r3 = await call('PATCH', `/api/payment-invoices/${free}`, tOwner, { amount: 777 });
    const after3 = (await pool.query('SELECT amount FROM payment_invoices WHERE id=$1', [free])).rows[0];
    ok('PATCH: черновик без денег правится (контроль)',
      r3.status === 200 && Number(after3.amount) === 777, `HTTP ${r3.status} / ${after3.amount}`);
  }

  /* ── уборка ─────────────────────────────────────────────────────────── */
  await pool.query('DELETE FROM doc_registry WHERE counterparty_name=$1', [MARK]);
  await pool.query('DELETE FROM payment_invoices WHERE id = ANY($1::int[])', [made]);
  await pool.query('DELETE FROM payment_invoices WHERE supplier_name=$1', [MARK]);
  ok('тестовые строки убраны',
    (await pool.query('SELECT 1 FROM payment_invoices WHERE supplier_name=$1', [MARK])).rowCount === 0
    && (await pool.query('SELECT 1 FROM doc_registry WHERE counterparty_name=$1', [MARK])).rowCount === 0);

  await pool.end();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: ОБХОДЫ ЗАКРЫТЫ' : '  ИТОГ: ЕСТЬ ДЕФЕКТЫ');
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('СБОЙ:', e);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
