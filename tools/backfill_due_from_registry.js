/**
 * D-561 бэкфилл: срок оплаты живёт в `doc_registry.payment_due_at`,
 * а в заявке `payment_invoices.due_date` пуст — очередь показывала
 * «срок не указан» у счетов со сроком 22.01.2027.
 *
 * Заказчик (01.12.2026): «если ты брал срок из комментариев, а в бухгалтерии
 * срок из заявки — тогда заполни и этих счетов срок в заявку».
 *
 * Запуск: node tools/backfill_due_from_registry.js [--apply]
 * Без --apply только считает, ничего не пишет.
 */
const db = require('../src/services/db');

const APPLY = process.argv.includes('--apply');

(async () => {
  // Сколько строк затронем.
  const cnt = (await db.query(`
    SELECT count(*) c, sum(pi.amount) s
      FROM payment_invoices pi
      JOIN doc_registry d ON d.id = pi.doc_registry_id
     WHERE pi.due_date IS NULL
       AND d.payment_due_at IS NOT NULL
       AND pi.status IN ('draft','awaiting_dir','pending_payment')`)).rows[0];
  console.log(`к бэкфиллу: ${cnt.c} счетов на ${Number(cnt.s || 0).toLocaleString('ru-RU')} ₽`);

  if (!APPLY) {
    const preview = (await db.query(`
      SELECT pi.id, pi.supplier_name, pi.amount, pi.status, d.payment_due_at
        FROM payment_invoices pi
        JOIN doc_registry d ON d.id = pi.doc_registry_id
       WHERE pi.due_date IS NULL AND d.payment_due_at IS NOT NULL
         AND pi.status IN ('draft','awaiting_dir','pending_payment')
       ORDER BY d.payment_due_at LIMIT 30`)).rows;
    console.log('\nпервые 30:');
    for (const x of preview) {
      console.log(`  #${String(x.id).padEnd(5)} ${String(x.supplier_name || '').slice(0, 26).padEnd(28)} ` +
        `${String(Math.round(x.amount)).padStart(9)} | ${String(x.status).padEnd(16)} → ${String(x.payment_due_at).slice(0, 10)}`);
    }
    console.log('\n(без --apply ничего не изменено)');
    process.exit(0);
  }

  const r = await db.query(`
    UPDATE payment_invoices pi
       SET due_date = d.payment_due_at,
           updated_at = NOW()
      FROM doc_registry d
     WHERE d.id = pi.doc_registry_id
       AND pi.due_date IS NULL
       AND d.payment_due_at IS NOT NULL
       AND pi.status IN ('draft','awaiting_dir','pending_payment')`);
  console.log(`обновлено строк: ${r.rowCount}`);

  // Контроль: сколько ещё pending_payment без срока.
  const left = (await db.query(`
    SELECT count(*) c FROM payment_invoices pi
      LEFT JOIN doc_registry d ON d.id = pi.doc_registry_id
     WHERE pi.status='pending_payment' AND COALESCE(pi.due_date, d.payment_due_at) IS NULL`)).rows[0];
  console.log(`pending_payment без срока (ни в заявке, ни в реестре): ${left.c}`);
  process.exit(0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
