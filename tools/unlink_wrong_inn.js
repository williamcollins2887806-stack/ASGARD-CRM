'use strict';
/**
 * Откат ошибочных привязок: имя контрагента совпало, но ИНН РАЗНЫЙ.
 *
 * Пример: карточка «ООО ППР» ИНН 7743036465, договор §37 «ООО "ППР"» с ИНН
 * 7840117279 — это РАЗНЫЕ юрлица с одинаковым названием. Привязка по имени
 * тут врёт: основание платежа уйдёт не тому контрагенту (класс D-293).
 *
 * Правило: если у ОБОИХ известны ИНН и они не совпадают — связь снимаем.
 * Совпадение имени без ИНН оставляем (у старых договоров ИНН не заполнен).
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const digits = (s) => String(s || '').replace(/\D/g, '');
const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id, d.counterparty_name AS card_cp, d.counterparty_inn AS card_inn,
           c.id AS ctr_id, c.number, c.counterparty_name AS ctr_cp,
           c.customer_inn, c.counterparty_id
      FROM doc_registry d JOIN contracts c ON c.id = d.contract_id
     WHERE d.deleted_at IS NULL
       AND digits_ok(d.counterparty_inn) AND digits_ok(c.customer_inn)
    `.replace(/digits_ok\((\w+\.\w+)\)/g, "regexp_replace(COALESCE($1,''), '\\\\D', '', 'g') <> ''")
    .replace(/digits_ok\((\w+\.\w+)\)/g, "regexp_replace(COALESCE($1,''), '\\\\D', '', 'g') <> ''")
  ).catch(() => ({ rows: [] }));

  // Проще и надёжнее: забрать всё и отфильтровать в JS.
  const all = (await db.query(`
    SELECT d.id, d.counterparty_name AS card_cp, d.counterparty_inn AS card_inn,
           c.id AS ctr_id, c.number, c.counterparty_name AS ctr_cp,
           c.customer_inn, c.counterparty_id
      FROM doc_registry d JOIN contracts c ON c.id = d.contract_id
     WHERE d.deleted_at IS NULL`)).rows;

  const bad = [];
  for (const r of all) {
    const cardInn = digits(r.card_inn);
    const cInn1 = digits(r.customer_inn);
    const cInn2 = digits(r.counterparty_id);
    const cInn = cInn1 || cInn2;
    // ИНН обоих известны и НЕ совпадают ни в одном поле договора — чужая связь.
    if (!cardInn || !cInn) continue;
    if (cardInn === cInn1 || cardInn === cInn2) continue;
    bad.push(r);
  }

  console.log(`связей с РАЗНЫМ ИНН (нужно снять): ${bad.length}`);
  for (const r of bad) {
    console.log(`  #${r.id} ${r.card_cp} (ИНН ${digits(r.card_inn)}) → §${r.ctr_id} №${r.number} ${r.ctr_cp} (ИНН ${digits(r.customer_inn) || digits(r.counterparty_id)})`);
  }

  if (APPLY && bad.length) {
    for (const r of bad) {
      await db.query(`
        UPDATE doc_registry
           SET contract_id = NULL,
               contract_mode = CASE WHEN contract_mode = 'linked' THEN 'once' ELSE contract_mode END,
               updated_at = NOW()
         WHERE id = $1`, [r.id]);
    }
    console.log(`\nснято: ${bad.length}`);
  } else if (!APPLY) {
    console.log('\n(dry-run: добавьте --apply)');
  }

  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
