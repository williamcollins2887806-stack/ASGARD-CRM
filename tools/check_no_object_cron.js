/**
 * Проверка крона на ПРОДЕ без отправки: кого он выбрал бы.
 *
 * Главное, что проверяем: «по старым не отправляй». В реестре есть счета,
 * которые висят без объекта месяц и больше — они НЕ должны попасть в выборку.
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));
const cron = require(path.resolve(__dirname, '..', 'src/services/no-object-reminder-cron'));

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

(async () => {
  // Сколько всего «бездомных» и как они распределены по возрасту
  const { rows: ages } = await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '72 hours') AS younger_72,
      COUNT(*) FILTER (WHERE created_at BETWEEN NOW() - INTERVAL '96 hours' AND NOW() - INTERVAL '72 hours') AS window_72_96,
      COUNT(*) FILTER (WHERE created_at < NOW() - INTERVAL '96 hours') AS older_96,
      COUNT(*) AS total,
      SUM(amount_gross) AS total_sum
    FROM doc_registry
    WHERE deleted_at IS NULL AND dir='in'
      AND COALESCE(package_type,'invoice')='invoice'
      AND work_id IS NULL`);

  const a = ages[0];
  console.log('=== СЧЕТА БЕЗ ОБЪЕКТА по возрасту ===');
  console.log(`  моложе 72ч (ещё рано):      ${a.younger_72}`);
  console.log(`  окно 72–96ч (получат письмо): ${a.window_72_96}`);
  console.log(`  старше 96ч (НЕ тронем):      ${a.older_96}`);
  console.log(`  всего: ${a.total}, на ${Number(a.total_sum).toLocaleString('ru-RU')} ₽`);

  const due = await cron.findDue(pool);
  console.log(`\n=== КРОН ВЫБРАЛ: ${due.length} ===`);
  due.forEach((d) => {
    console.log(`  #${d.id} ${String(d.invoice_number).padEnd(20)} ${String(d.counterparty_name).slice(0, 30).padEnd(32)}`
      + ` ${Number(d.amount_gross).toLocaleString('ru-RU').padStart(10)} ₽ → ${d.initiator_email || '(нет автора)'}`);
  });

  const chk = await pool.query('SELECT COUNT(*)::int n FROM doc_no_object_reminder');
  console.log(`\nотметок в doc_no_object_reminder: ${chk.rows[0].n}`);

  // ГЛАВНАЯ ПРОВЕРКА: среди выбранных нет счёта старше 96 часов
  const tooOld = await pool.query(`
    SELECT COUNT(*)::int n FROM doc_registry
     WHERE deleted_at IS NULL AND dir='in'
       AND COALESCE(package_type,'invoice')='invoice'
       AND work_id IS NULL
       AND created_at < NOW() - INTERVAL '96 hours'
       AND id = ANY($1::int[])`, [due.map((d) => d.id)]);
  console.log(`\nстарых счетов в выборке: ${tooOld.rows[0].n} ${tooOld.rows[0].n === 0 ? 'OK' : '<< ДЕФЕКТ ОКНА'}`);

  await pool.end();
  process.exit(tooOld.rows[0].n === 0 ? 0 : 1);
})();
