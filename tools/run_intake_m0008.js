/**
 * Прямой прогон runDocIntakeForEmail на письме 5673 с полным логом.
 * Это ТОТ ЖЕ путь, что вызывает imap при получении письма.
 * ВНИМАНИЕ: может создать строку в реестре. Запускать осознанно.
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));

const EMAIL_ID = Number(process.env.EMAIL_ID || 5673);

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

// db-адаптер как в приложении (imap ждёт объект с query)
const db = { query: (sql, params) => pool.query(sql, params) };

(async () => {
  const imap = require(path.resolve(__dirname, '..', 'src/services/imap'));
  if (typeof imap.runDocIntakeForEmail !== 'function') {
    console.log('runDocIntakeForEmail не экспортирован');
    await pool.end(); return;
  }

  console.log(`прогон intake для письма ${EMAIL_ID}…`);
  try {
    const res = await imap.runDocIntakeForEmail(db, EMAIL_ID);
    console.log('РЕЗУЛЬТАТ:', JSON.stringify(res, null, 2));
  } catch (e) {
    console.log('ОШИБКА:', e.message);
    console.log(String(e.stack).split('\n').slice(0, 6).join('\n'));
  }

  const chk = await pool.query(
    `SELECT id, status, error, doc_id, invoice_number FROM doc_email_intake WHERE email_id = $1`, [EMAIL_ID]);
  console.log('\nintake-строки после прогона:', JSON.stringify(chk.rows, null, 1));

  const doc = await pool.query(
    `SELECT id, invoice_number, counterparty_name, amount_gross, work_id, ops_status
       FROM doc_registry WHERE invoice_number ILIKE '%М-0008%' OR invoice_number ILIKE '%M-0008%'`);
  console.log('счёт в реестре:', JSON.stringify(doc.rows, null, 1));

  await pool.end();
})();
