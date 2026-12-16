/**
 * Проверка ловли НОВЫХ счетов: подставляем в запрос фиктивное «сейчас»
 * так, чтобы реальные счета попали в окно 72–96 ч. Писем не отправляем.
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
  // Как выглядел бы выбор, если бы сейчас было на N часов позже.
  // Так проверяем окно, не меняя данные.
  for (const shift of [0, 24, 48, 72]) {
    const { rows } = await pool.query(`
      SELECT d.id, d.invoice_number, LEFT(d.counterparty_name,28) AS cp,
             d.amount_gross, d.created_at,
             ROUND(EXTRACT(EPOCH FROM (NOW() - d.created_at))/3600)::int AS age_h,
             u.email AS recipient
        FROM doc_registry d
        LEFT JOIN users u ON u.id = COALESCE(d.doc_owner_id, d.pm_id, d.created_by)
       WHERE d.deleted_at IS NULL AND d.dir='in'
         AND COALESCE(d.package_type,'invoice')='invoice'
         AND d.work_id IS NULL
         AND d.created_at BETWEEN NOW() - INTERVAL '96 hours' - ($1 || ' hours')::interval
                              AND NOW() - INTERVAL '72 hours' - ($1 || ' hours')::interval
       ORDER BY d.created_at`, [String(shift)]);

    console.log(`\nесли сдвинуть время на +${shift}ч → в окно попадут ${rows.length}:`);
    rows.forEach(r => console.log(`  #${r.id} ${String(r.invoice_number).padEnd(18)} ${String(r.cp).padEnd(30)}`
      + ` ${String(r.age_h).padStart(4)}ч  ${r.recipient || '(нет ответственного)'}`));

    if (shift === 0) continue;
    if (rows.length) {
      console.log(`  → значит крон их поймает через ${shift}ч после создания`);
      break;
    }
  }

  // Кто из «моложе 72ч» вообще есть — чтобы понимать, кого ждём
  const { rows: fresh } = await pool.query(`
    SELECT d.id, d.invoice_number, LEFT(d.counterparty_name,30) AS cp, d.amount_gross,
           ROUND(EXTRACT(EPOCH FROM (NOW() - d.created_at))/3600)::int AS age_h,
             u.email AS recipient
      FROM doc_registry d
     LEFT JOIN users u ON u.id = COALESCE(d.doc_owner_id, d.pm_id, d.created_by)
     WHERE d.deleted_at IS NULL AND d.dir='in'
       AND COALESCE(d.package_type,'invoice')='invoice'
       AND d.work_id IS NULL
       AND d.created_at >= NOW() - INTERVAL '72 hours'
     ORDER BY d.created_at DESC`);
  console.log(`\n=== СВЕЖИЕ (получат письмо через 72ч) ===`);
  fresh.forEach(r => console.log(`  #${r.id} ${String(r.invoice_number).padEnd(20)} ${String(r.cp).padEnd(32)}`
      + ` ${Number(r.amount_gross).toLocaleString('ru-RU').padStart(10)} ₽  возраст ${r.age_h}ч  → ${r.recipient || '(нет ответственного, уйдёт офису)'}`));

  await pool.end();
})();
