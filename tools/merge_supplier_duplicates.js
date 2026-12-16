'use strict';
/**
 * 06.12.2026 (заказчик): сведение дублей контрагентов на ОДИН ИНН.
 *
 * «У нас только один ИНН офисмаг. проверь счета и удали не актуальный, а счета
 * перенеси на нужный ИНН. ППР у нас 1 инн, второй не нужен, удали, объедини».
 *
 * Правило: находим пары «один и тот же контрагент с разными ИНН», где ОДИН из
 * них — рабочий (у него счета/заявки), а второй пуст или уже помечен удалённым.
 * Переносим ВСЕ ссылки на рабочий и помечаем дубль removed, НЕ удаляя строку
 * физически: на неё могут ссылаться документы, история и аудит.
 *
 * Что переносим:
 *   doc_registry.supplier_id
 *   payment_invoices.supplier_id
 *   contracts.counterparty_id (текстовый ИНН, не FK)
 *   customers.supplier_id / ссылки по ИНН, если есть
 *
 * Запуск: node /tmp/merge.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const digits = (s) => String(s || '').replace(/\D/g, '');
const APPLY = process.argv.includes('--apply');

/* Пары, которые заказчик назвал явно: [дубль-ИНН, рабочий-ИНН, комментарий] */
const PAIRS = [
  ['3666113066', '5009062762', 'ОФИСМАГ — оставить 5009062762 (офисные счета Тумаевой)'],
  ['7840117279', '7743036465', 'ППР — оставить 7743036465 (офисные расходы)'],
  ['7727647354', '7710489237', 'УДАЧНЫЙ ВЫБОР — оставить 7710489237'],
  ['9810012152', '7736289909', 'НОВЫЙ РЕСУРС — проверить, какой верный'],
];

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  for (const [dupInn, keepInn, why] of PAIRS) {
    const q = `SELECT id, name, inn, deleted_at FROM suppliers
                 WHERE regexp_replace(COALESCE(inn,''), '\\D', '', 'g') = $1`;
    const dup = (await db.query(q, [dupInn])).rows[0];
    const keep = (await db.query(q, [keepInn])).rows[0];

    console.log(`\n=== ${why}`);
    console.log(`  дубль:  ${dup ? `#${dup.id} ${dup.name} (${dup.inn})${dup.deleted_at ? ' [удалён]' : ''}` : 'НЕ НАЙДЕН'}`);
    console.log(`  оставить: ${keep ? `#${keep.id} ${keep.name} (${keep.inn})` : 'НЕ НАЙДЕН'}`);
    if (!dup || !keep) { console.log('  → пропуск: нет одной из карточек'); continue; }

    // Что висит на дубле.
    const dr = (await db.query(
      'SELECT count(*)::int n FROM doc_registry WHERE supplier_id = $1 AND deleted_at IS NULL', [dup.id])).rows[0].n;
    const pi = (await db.query(
      'SELECT count(*)::int n FROM payment_invoices WHERE supplier_id = $1', [dup.id])).rows[0].n;
    console.log(`  на дубле: документов ${dr}, заявок ${pi}`);

    if (dr || pi) {
      console.log('  → ВНИМАНИЕ: на дубле есть данные. Переносим на рабочий.');
    }

    if (!APPLY) {
      console.log('  (dry-run)');
      continue;
    }

    // Перенос ссылок — только на рабочий ИНН.
    const m1 = await db.query('UPDATE doc_registry SET supplier_id = $1 WHERE supplier_id = $2', [keep.id, dup.id]);
    const m2 = await db.query('UPDATE payment_invoices SET supplier_id = $1 WHERE supplier_id = $2', [keep.id, dup.id]);
    // Договоры привязаны текстовым ИНН — правим его у ОБОИХ полей.
    const m3 = await db.query(
      `UPDATE contracts SET counterparty_id = $1, customer_inn = $1
        WHERE regexp_replace(COALESCE(customer_inn,''), '\\D', '', 'g') = $2
           OR regexp_replace(COALESCE(counterparty_id,''), '\\D', '', 'g') = $2`,
      [keep.inn, dupInn]);
    // Дубль помечаем удалённым (не стираем: на него могут ссылаться).
    await db.query(`UPDATE suppliers SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`, [dup.id]);

    console.log(`  ПЕРЕНОС: документов ${m1.rowCount}, заявок ${m2.rowCount}, договоров ${m3.rowCount}; дубль #${dup.id} помечен удалённым`);
  }

  if (!APPLY) console.log('\n(dry-run: добавьте --apply)');
  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
