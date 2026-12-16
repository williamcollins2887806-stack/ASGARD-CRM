'use strict';
/**
 * 06.12.2026: исправление ИНН договоров по ДОКУМЕНТАМ.
 *
 * Доказано сканами счетов:
 *   • «НОВЫЙ РЕСУРС», счёт НР/12000345: «Поставщик: ООО "Новый Ресурс",
 *     ИНН 7736289909, КПП 771401001». Договор §66 записан с ИНН 9810012152.
 *   • «УДАЧНЫЙ ВЫБОР», счета №151026-1354 и №151126-1390:
 *     «Поставщик: ООО "Удачный Выбор", ИНН 7710489237, КПП 781101001».
 *     Договор §28 записан с ИНН 7727647354.
 *
 * То есть в ДОГОВОРЕ опечатка в ИНН, а счета и карточки верные. Правим ИНН
 * договора, а не снимаем связь — тогда основание платежа остаётся у счёта.
 *
 * Отдельно ОФИСМАГ и ППР: рабочий ИНН уже определён (счета идут на него),
 * дубли-поставщики помечаем удалёнными и переносим возможные ссылки.
 *
 * Запуск: node /tmp/fixinn.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const APPLY = process.argv.includes('--apply');

/** Договоры, у которых ИНН в документе ДРУГОЙ: правим на доказанный. */
const FIX_CONTRACT_INN = [
  { ctr: 28, number: '201025-2295126', fromInn: '7727647354', toInn: '7710489237',
    proof: 'счета №151026-1354 и №151126-1390: «ООО "Удачный Выбор", ИНН 7710489237, КПП 781101001»' },
  { ctr: 66, number: '02/26', fromInn: '9810012152', toInn: '7736289909',
    proof: 'счёт НР/12000345: «ООО "Новый Ресурс", ИНН 7736289909, КПП 771401001»' },
  { ctr: 31, number: 'ТД 25', fromInn: '3666113066', toInn: '5009062762',
    proof: 'заказчик: один ИНН Офисмаг — 5009062762 (все 12 счетов на нём)' },
  { ctr: 37, number: '107380', fromInn: '7840117279', toInn: '7743036465',
    proof: 'заказчик: один ИНН ППР — 7743036465 (все счета на нём)' },
];

/** Дубли поставщиков: помечаем удалёнными, ссылки переносим на рабочий. */
const MERGE = [
  { dupInn: '3666113066', keepInn: '5009062762', why: 'ОФИСМАГ' },
  { dupInn: '7840117279', keepInn: '7743036465', why: 'ППР' },
  { dupInn: '7727647354', keepInn: '7710489237', why: 'УДАЧНЫЙ ВЫБОР' },
  { dupInn: '9810012152', keepInn: '7736289909', why: 'НОВЫЙ РЕСУРС' },
  // БЕЗОПАСНОСТЬ ТРУДА — рабочий 3017052355 (46 заявок, 37 документов у него).
  { dupInn: '1651037757', keepInn: '3017052355', why: 'БЕЗОПАСНОСТЬ ТРУДА (второй ИНН — дубль)' },
];

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  console.log('══════ ЧАСТЬ 1: ИНН договоров по документам ══════');
  for (const f of FIX_CONTRACT_INN) {
    const c = (await db.query('SELECT id, number, counterparty_name, customer_inn, counterparty_id FROM contracts WHERE id=$1', [f.ctr])).rows[0];
    if (!c) { console.log(`§${f.ctr}: НЕ НАЙДЕН`); continue; }
    console.log(`\n§${f.ctr} №${c.number} «${c.counterparty_name}»`);
    console.log(`  было ИНН: customer_inn=${c.customer_inn || '—'} counterparty_id=${c.counterparty_id || '—'}`);
    console.log(`  станет:   ${f.toInn}`);
    console.log(`  доказательство: ${f.proof}`);
    if (APPLY) {
      await db.query('UPDATE contracts SET customer_inn=$2, counterparty_id=$2 WHERE id=$1', [f.ctr, f.toInn]);
      console.log('  → ИСПРАВЛЕНО');
    }
  }

  console.log('\n══════ ЧАСТЬ 2: сведение дублей поставщиков ══════');
  for (const m of MERGE) {
    const q = `SELECT id, name, inn, deleted_at FROM suppliers
                 WHERE regexp_replace(COALESCE(inn,''),'\\D','','g') = $1`;
    const dup = (await db.query(q, [m.dupInn])).rows[0];
    const keep = (await db.query(q, [m.keepInn])).rows[0];
    console.log(`\n${m.why}: дубль ${dup ? `#${dup.id}(${dup.inn})` : 'нет'} → рабочий ${keep ? `#${keep.id}(${keep.inn})` : 'НЕТ'}`);

    /* 06.12.2026: у «Нового Ресурса» карточки с рабочим ИНН нет вовсе —
       поставщик записан под ИНН 9810012152, а в счетах 7736289909. Создаём
       рабочую карточку из дубля (имя/КПП/контакты) и помечаем старую удалённой. */
    if (dup && !keep) {
      console.log('  рабочей карточки нет — создаём');
      if (APPLY) {
        const created = await db.query(
          `INSERT INTO suppliers (name, inn, kpp, ogrn, phone, email)
           SELECT name, $2, kpp, ogrn, phone, email FROM suppliers WHERE id=$1
           RETURNING id`, [dup.id, m.keepInn]);
        const newId = created.rows[0].id;
        const a = await db.query('UPDATE doc_registry SET supplier_id=$1 WHERE supplier_id=$2', [newId, dup.id]);
        const b = await db.query('UPDATE payment_invoices SET supplier_id=$1 WHERE supplier_id=$2', [newId, dup.id]);
        await db.query('UPDATE suppliers SET deleted_at=NOW() WHERE id=$1', [dup.id]);
        console.log(`  создан #${newId}(${m.keepInn}); перенесено: документов ${a.rowCount}, заявок ${b.rowCount}`);
      }
      continue;
    }
    if (!dup || !keep) { console.log('  пропуск'); continue; }

    if (APPLY) {
      const a = await db.query('UPDATE doc_registry SET supplier_id=$1 WHERE supplier_id=$2', [keep.id, dup.id]);
      const b = await db.query('UPDATE payment_invoices SET supplier_id=$1 WHERE supplier_id=$2', [keep.id, dup.id]);
      // Если у «рабочего» не заполнено имя/КПП, а у дубля есть — переносим полезное.
      await db.query(`UPDATE suppliers k SET name = CASE WHEN COALESCE(TRIM(k.name),'')='' THEN d.name ELSE k.name END,
                             kpp = COALESCE(k.kpp, d.kpp)
                        FROM suppliers d WHERE k.id=$1 AND d.id=$2`, [keep.id, dup.id]);
      await db.query('UPDATE suppliers SET deleted_at=NOW() WHERE id=$1 AND deleted_at IS NULL', [dup.id]);
      console.log(`  перенесено: документов ${a.rowCount}, заявок ${b.rowCount}; дубль помечен удалённым`);
    }
  }

  if (!APPLY) console.log('\n(dry-run: добавьте --apply)');
  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
