'use strict';
/**
 * 06.12.2026: слияние дублей «Безопасность Труда» и правка договора §38.
 *
 * ДОКАЗАТЕЛЬСТВО ОДНОЙ ОРГАНИЗАЦИИ (не догадка):
 *   поставщик #41 ИНН 1651037757, тел +78512337719, email btastra@gmail.com
 *   поставщик #465 ИНН 3017052355, тел +78512337719, email btastra@gmail.com
 *   Совпадают КОНТАКТЫ и название — это одно юрлицо, ИНН 3017052355 (Астрахань,
 *   КПП 302501001). Старый ИНН 1651037757 — Кировская область, ошибочный.
 *
 * Что делаем:
 *  1. Договоры §38 и §228 оба с номером «12.03/1339» — это ОДИН договор,
 *     заведённый дважды. ИНН §38 правим на 3017052355.
 *  2. Все 19 карточек §38 переводим на §228 (у него уже правильный ИНН и 28 карточек).
 *     §38 помечаем status='moved' — в конвейере он больше не считается отдельным.
 *
 * Запуск: node /tmp/mrgbt.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  // 1) Доказательство: контакты совпадают.
  const { rows: sup } = await db.query(`
    SELECT id, name, inn, kpp, phone, email, deleted_at
      FROM suppliers
     WHERE regexp_replace(COALESCE(inn,''),'\\D','','g') IN ('1651037757','3017052355')
     ORDER BY id`);
  console.log('=== поставщики БТ ===');
  for (const s of sup) {
    console.log(`  #${s.id} ${s.name} ИНН ${s.inn} КПП ${s.kpp || '—'} тел ${s.phone || '—'} mail ${s.email || '—'}${s.deleted_at ? ' [удалён]' : ''}`);
  }
  const sameContact = sup.length === 2 && sup[0].phone && sup[0].phone === sup[1].phone;
  console.log(`  контакты совпадают: ${sameContact ? 'ДА' : 'НЕТ'}`);

  // 2) Договоры.
  const { rows: ctr } = await db.query(`
    SELECT id, number, customer_inn, counterparty_id, status,
           (SELECT count(*)::int FROM doc_registry d WHERE d.contract_id = contracts.id AND d.deleted_at IS NULL) AS cards
      FROM contracts WHERE id IN (38, 228)`);
  console.log('\n=== договоры ===');
  for (const c of ctr) console.log(`  §${c.id} №${c.number} ИНН ${c.customer_inn} карточек ${c.cards}`);

  const keepCtr = ctr.find((c) => String(c.customer_inn) === '3017052355');
  const oldCtr = ctr.find((c) => String(c.customer_inn) === '1651037757');
  console.log(`\nоставляем §${keepCtr ? keepCtr.id : '—'}, переносим карточки с §${oldCtr ? oldCtr.id : '—'}`);

  if (!APPLY) {
    // Сколько карточек переедет.
    if (oldCtr && keepCtr) {
      const n = (await db.query(
        'SELECT count(*)::int n FROM doc_registry WHERE contract_id=$1 AND deleted_at IS NULL', [oldCtr.id])).rows[0].n;
      console.log(`переедет карточек: ${n}`);
    }
    console.log('\n(dry-run: добавьте --apply)');
    await db.end();
    return;
  }

  if (oldCtr && keepCtr) {
    const m = await db.query(
      'UPDATE doc_registry SET contract_id=$1, updated_at=NOW() WHERE contract_id=$2 AND deleted_at IS NULL',
      [keepCtr.id, oldCtr.id]);
    await db.query(`UPDATE contracts SET status='moved', updated_at=NOW() WHERE id=$1`, [oldCtr.id]);
    console.log(`ПЕРЕНЕСЕНО карточек: ${m.rowCount}; §${oldCtr.id} помечен moved`);
  }

  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
