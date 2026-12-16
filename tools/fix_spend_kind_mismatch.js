'use strict';
/**
 * 06.12.2026: исправить 2 карточки, где вид расхода «работы» появился ОШИБОЧНО.
 *
 * Причина: upsertFromPaymentInvoice при оплате не переносил spend_kind, колонка
 * получала DEFAULT 'work'. Заявка при этом говорит 'office'. Из-за этого реестр
 * требовал объект у офисных счетов и крон слал «не указан объект».
 *
 * Правим ТОЛЬКО те строки, где заявка ПРЯМО говорит «не работа», а карточка
 * стоит 'work' и объекта нет. Обратные случаи (карточка office, заявка work) —
 * это ручная правка бухгалтерии, её не трогаем.
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');

const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id, d.spend_kind AS doc_kind, pi.spend_kind AS pay_kind,
           d.work_id, d.counterparty_name, d.amount_gross
      FROM doc_registry d
      JOIN payment_invoices pi ON pi.doc_registry_id = d.id
     WHERE d.deleted_at IS NULL
       AND COALESCE(pi.spend_kind,'') IN ('office','warehouse','other')
       AND COALESCE(d.spend_kind,'') = 'work'
       AND d.work_id IS NULL`);

  console.log('карточек с ошибочным «работы»:', rows.length);
  for (const r of rows) {
    console.log(`  #${r.id} ${r.pay_kind} → card=${r.doc_kind} | ${r.counterparty_name} | ${r.amount_gross} ₽`);
    if (!APPLY) continue;
    // Вид расхода — из заявки (она источник истины), метку «нет объекта» снимаем:
    // офису/складу/прочему объект не нужен.
    await db.query(`
      UPDATE doc_registry
         SET spend_kind = $2,
             incomplete_reasons = ARRAY(
               SELECT x FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) x
                WHERE x NOT IN ('no_work','no_work_for_expense')),
             is_incomplete = (cardinality(ARRAY(
               SELECT x FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) x
                WHERE x NOT IN ('no_work','no_work_for_expense'))) > 0),
             updated_at = NOW()
       WHERE id = $1`, [r.id, r.pay_kind]);
    console.log(`     → spend_kind=${r.pay_kind}, метка «нет объекта» снята`);
  }

  if (!APPLY) console.log('\n(dry-run: добавьте --apply)');
  else {
    const left = await db.query(`
      SELECT count(*)::int n FROM doc_registry
       WHERE deleted_at IS NULL AND incomplete_reasons && ARRAY['no_work','no_work_for_expense']::text[]`);
    console.log(`\nосталось карточек с «нет объекта»: ${left.rows[0].n}`);
  }
  await db.end();
})().catch((e) => { console.log('ERR', e.stack); process.exit(1); });
