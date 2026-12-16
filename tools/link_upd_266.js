/**
 * Привязка УПД #266 (email 5618, attachment 1442) к счёту №973 (doc 2265).
 *
 * ПРОВЕРКА ТОЖДЕСТВА (три независимых признака совпали):
 *   1. ИНН: 301700368537 — и в счёте, и в УПД.
 *   2. Сумма: УПД amount_net 604 523,81 + НДС 30 226,19 = 634 750,00 — ровно сумма счёта.
 *   3. Имя файла: «Счет-фактура и УПД 15.11.26 _ 985 _ 634 750.00 в т.ч. НДС 30 226.19.pdf»
 *      — сумма в имени файла совпадает до копейки.
 *   Плюс объект: work_hint «АГПЗ: ОБС» = работа 417 «АГПЗ (Астрахань)», куда счёт уже привязан.
 *
 * Почему intake не связал сам: в распознанном УПД doc_email_intake.invoice_number
 * пустой (в самом документе номер не назван — это УПД №985, а счёт №973).
 * Поиск шёл по номеру счёта и промахнулся. Привязываем по сумме+ИНН.
 *
 * Режимы: --dry-run (по умолчанию), --apply
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));

const APPLY = process.argv.includes('--apply');
const DOC_ID = 2265;
const INTAKE_ID = 266;
const EMAIL_ID = 5618;
const ATTACH_ID = 1442;

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY' : 'DRY-RUN'}\n`);

  // ── Сверка тождества ПЕРЕД любой записью ──────────────────────────────
  const { rows: doc } = await pool.query(
    `SELECT id, invoice_number, counterparty_inn, counterparty_name,
            amount_gross, amount_net, vat_amount, work_id, closing_json
       FROM doc_registry WHERE id = $1`, [DOC_ID]);
  const { rows: intake } = await pool.query(
    `SELECT id, email_id, attachment_id, parse_raw FROM doc_email_intake WHERE id = $1`, [INTAKE_ID]);
  const { rows: att } = await pool.query(
    `SELECT id, filename FROM email_attachments WHERE id = $1`, [ATTACH_ID]);

  if (!doc[0] || !intake[0] || !att[0]) throw new Error('не найдены счёт / intake / вложение');
  const d = doc[0];
  const p = intake[0].parse_raw || {};

  const docInn = String(d.counterparty_inn || '').replace(/\D/g, '');
  const updInn = String(p.payee_inn || p.inn || '').replace(/\D/g, '');
  const updTotal = Number(p.amount_net || 0) + Number(p.vat_amount || 0);
  const docTotal = Number(d.amount_gross);

  console.log('счёт:  #' + d.id, d.invoice_number, '| ИНН', docInn,
    '| сумма', docTotal.toFixed(2), '| работа', d.work_id);
  console.log('УПД:   intake #' + intake[0].id, '| файл:', att[0].filename);
  console.log('       ИНН', updInn, '| net', p.amount_net, '+ НДС', p.vat_amount,
    '= ', updTotal.toFixed(2));

  const checks = [
    ['ИНН совпадает', docInn === updInn && !!docInn],
    ['сумма совпадает до копейки', Math.abs(updTotal - docTotal) < 0.01],
    ['сумма есть в имени файла', String(att[0].filename).includes('634 750.00')],
    ['счёт привязан к работе', !!d.work_id],
  ];
  let ok = true;
  for (const [name, pass] of checks) {
    console.log(`  ${pass ? 'OK  ' : 'FAIL'} ${name}`);
    if (!pass) ok = false;
  }
  if (!ok) { console.log('\nТОЖДЕСТВО НЕ ПОДТВЕРЖДЕНО — не привязываю'); await pool.end(); process.exit(1); }

  // Уже привязан?
  const closing = Array.isArray(d.closing_json) ? d.closing_json : [];
  const already = closing.some((x) => String(x.attachment_id) === String(ATTACH_ID)
    || (x && x.file === att[0].filename));
  console.log(`\nв карточке уже есть этот файл: ${already}`);

  if (!APPLY) {
    console.log('DRY-RUN: ничего не изменено. Для записи — --apply');
    await pool.end();
    return;
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const entry = {
      kind: 'УПД',
      file: att[0].filename,
      attachment_id: ATTACH_ID,
      email_id: EMAIL_ID,
      invoice_number: '985',
      amount: docTotal,
      vat_amount: Number(p.vat_amount || 0),
      received_at: new Date().toISOString().slice(0, 10),
      source: 'manual_link',
    };

    const next = already ? closing : [...closing, entry];

    await client.query(
      `UPDATE doc_registry
          SET closing_json = $2::jsonb,
              sf_received_at = COALESCE(sf_received_at, CURRENT_DATE),
              ops_status = 'done',
              updated_at = NOW()
        WHERE id = $1`, [DOC_ID, JSON.stringify(next)]);

    await client.query(
      `UPDATE doc_email_intake
          SET status = 'linked', doc_id = $2, error = NULL, updated_at = NOW()
        WHERE id = $1`, [INTAKE_ID, DOC_ID]);

    await client.query('COMMIT');

    // ПРОВЕРКА ПОСЛЕ КОММИТА — иначе aborted-транзакция молча откатится
    const chk = await pool.query(
      `SELECT closing_json, ops_status, sf_received_at FROM doc_registry WHERE id = $1`, [DOC_ID]);
    const got = chk.rows[0];
    const files = Array.isArray(got.closing_json) ? got.closing_json.length : 0;
    const chkIntake = await pool.query(`SELECT status, doc_id FROM doc_email_intake WHERE id = $1`, [INTAKE_ID]);

    console.log('\nПОСЛЕ КОММИТА:');
    console.log('  файлов в карточке:', files, '| статус:', got.ops_status,
      '| sf_received_at:', got.sf_received_at);
    console.log('  intake:', JSON.stringify(chkIntake.rows[0]));

    if (!files || chkIntake.rows[0].status !== 'linked') {
      throw new Error('запись не сохранилась');
    }
    console.log('\nИТОГ: OK — УПД привязан к счёту 973');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.log('FAIL:', e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
})();
