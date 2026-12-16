/**
 * Письмо Морозову Ивану: у счёта не указан объект.
 *
 * Копия — Тумаева Виктория (офис-менеджер), чтобы она видела, что напоминание
 * ушло, и могла дозаполнить, если инициатор в отпуске.
 *
 * Отправляем через CRM-транспорт (от компании), а не от личного ящика: письмо
 * про учётные данные компании.
 *
 * Режимы: --dry-run (по умолчанию), --apply
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));
const { sendCrmSystemEmail } = require(path.resolve(__dirname, '..', 'src/services/crm-mailer'));

const APPLY = process.argv.includes('--apply');
const DOC_ID = 2263;
const TO = 'i.morozov@asgard-service.com';
const CC = 'office@asgard-service.com';

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

const money = (n) => Number(n).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ₽';
const fmtDate = (iso) => {
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return y ? `${d}.${m}.${y}` : '—';
};

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY' : 'DRY-RUN'}\n`);

  const { rows } = await pool.query(
    `SELECT d.id, d.invoice_number, d.invoice_date, d.counterparty_name,
            d.amount_gross, d.work_id, u.name AS initiator
       FROM doc_registry d LEFT JOIN users u ON u.id = d.created_by
      WHERE d.id = $1 AND d.deleted_at IS NULL`, [DOC_ID]);
  const d = rows[0];
  if (!d) throw new Error('счёт не найден');
  if (d.work_id) { console.log('у счёта уже есть работа — письмо не нужно'); await pool.end(); return; }

  const subject = `Не указан объект: счёт № ${d.invoice_number} от ${fmtDate(d.invoice_date)} — ${d.counterparty_name}`;

  const text = [
    `${d.initiator || 'Иван'}, добрый день.`,
    '',
    `В реестре документов у счёта не заполнено поле «Объект» — из-за этого расход`,
    `не падает в работу, и объект не видит свои затраты.`,
    '',
    `  Счёт:        № ${d.invoice_number} от ${fmtDate(d.invoice_date)}`,
    `  Контрагент:  ${d.counterparty_name}`,
    `  Сумма:       ${money(d.amount_gross)}`,
    `  Карточка:    реестр документов, строка #${d.id}`,
    '',
    `Что сделать: открыть карточку и выбрать работу в поле «Объект».`,
    `Если счёт вне объекта (закупка расходников и т.п.) — поставьте пометку`,
    `в комментарии, тогда объект не требуется.`,
    '',
    `Такие напоминания теперь приходят автоматически через 72 часа после`,
    `появления счёта в реестре, если объект не указан.`,
    '',
    `--`,
    `АСГАРД · реестр документов`,
    `Это письмо отправлено автоматически. Копия — офис-менеджеру.`,
  ].join('\n');

  const html = `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:14px;line-height:1.55;color:#1e293b">
  <p>${d.initiator || 'Иван'}, добрый день.</p>
  <p>В реестре документов у счёта <b>не заполнено поле «Объект»</b> — из-за этого расход
  не падает в работу, и объект не видит свои затраты.</p>
  <table cellpadding="6" cellspacing="0" style="border-collapse:collapse;margin:14px 0;font-size:14px">
    <tr><td style="color:#64748b">Счёт</td><td><b>№ ${d.invoice_number}</b> от ${fmtDate(d.invoice_date)}</td></tr>
    <tr><td style="color:#64748b">Контрагент</td><td>${d.counterparty_name}</td></tr>
    <tr><td style="color:#64748b">Сумма</td><td><b>${money(d.amount_gross)}</b></td></tr>
    <tr><td style="color:#64748b">Карточка</td><td>реестр документов, строка #${d.id}</td></tr>
  </table>
  <p><b>Что сделать:</b> открыть карточку и выбрать работу в поле «Объект».<br>
  Если счёт вне объекта (закупка расходников и т.п.) — поставьте пометку в комментарии,
  тогда объект не требуется.</p>
  <p style="color:#64748b;font-size:13px">Такие напоминания теперь приходят автоматически
  через 72 часа после появления счёта в реестре, если объект не указан.</p>
  <hr style="border:none;border-top:1px solid #e2e8f0;margin:18px 0">
  <p style="color:#94a3b8;font-size:12px">АСГАРД · реестр документов<br>
  Письмо отправлено автоматически. Копия — офис-менеджеру.</p>
</div>`;

  console.log('кому:', TO);
  console.log('копия:', CC);
  console.log('тема:', subject);
  console.log('\n--- текст ---\n' + text);

  if (!APPLY) {
    console.log('\nDRY-RUN: письмо не отправлено. Для отправки — --apply');
    await pool.end();
    return;
  }

  const res = await sendCrmSystemEmail(pool, { to: TO, cc: CC, subject, text, html });
  console.log('\nрезультат отправки:', JSON.stringify(res));

  if (!res.ok) {
    console.log('ОТПРАВКА НЕ УДАЛАСЬ:', res.skipped || res.error);
    await pool.end();
    process.exit(1);
  }

  // Фиксируем факт, чтобы крон не дублировал
  try {
    await pool.query(
      `UPDATE doc_registry SET doc_owner_note = COALESCE(doc_owner_note,'') ||
        CASE WHEN COALESCE(doc_owner_note,'')='' THEN '' ELSE E'\n' END ||
        $2, updated_at = NOW()
       WHERE id = $1`,
      [DOC_ID, `[${new Date().toISOString().slice(0, 16).replace('T', ' ')}] напоминание об объекте отправлено ${TO} (копия ${CC})`]);
  } catch (e) { console.log('пометка не записалась:', e.message); }

  console.log('\nИТОГ: OK — письмо ушло Ивану, копия офис-менеджеру');
  await pool.end();
})();
