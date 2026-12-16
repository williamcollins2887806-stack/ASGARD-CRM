'use strict';
/**
 * Откат ОШИБОЧНЫХ привязок, которые сделал бэкфилл.
 *
 * Правило снятия (узкое, чтобы не сломать ручную работу):
 *   1. связь поставлена недавно (последние 60 минут) — то есть нашим бэкфиллом;
 *   2. ИНН карточки ВАЛИДНЫЙ (10 или 12 цифр);
 *   3. ИНН договора ВАЛИДНЫЙ и НЕ совпадает — значит это другое юрлицо.
 *
 * Битые ИНН (например «548» у договора Гужвы) НЕ считаем расхождением: это
 * дефект данных договора, а контрагент тот же самый.
 *
 * Чужие/старые связи не трогаем — их разбирает человек, это не наша правка.
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const digits = (s) => String(s || '').replace(/\D/g, '');
const validInn = (v) => v.length === 10 || v.length === 12;
const APPLY = process.argv.includes('--apply');

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id, d.counterparty_name AS card_cp, d.counterparty_inn AS card_inn,
           c.id AS ctr_id, c.number, c.counterparty_name AS ctr_cp,
           c.customer_inn, c.counterparty_id, d.updated_at
      FROM doc_registry d JOIN contracts c ON c.id = d.contract_id
     WHERE d.deleted_at IS NULL
       AND d.updated_at > NOW() - INTERVAL '60 minutes'`);

  const bad = [];
  const oldBad = [];
  for (const r of rows) {
    const cardInn = digits(r.card_inn);
    const c1 = digits(r.customer_inn);
    const c2 = digits(r.counterparty_id);
    if (!validInn(cardInn)) continue;
    const cInn = validInn(c1) ? c1 : (validInn(c2) ? c2 : '');
    if (!cInn) continue;                       // у договора ИНН нет/битый — не судим
    if (cardInn === c1 || cardInn === c2) continue; // совпало — всё верно
    bad.push(r);
  }

  console.log(`ошибочных привязок нашего бэкфилла (разный ИНН): ${bad.length}`);
  for (const r of bad) {
    const cInn = digits(r.customer_inn) || digits(r.counterparty_id);
    console.log(`  #${r.id} ${r.card_cp} (ИНН ${digits(r.card_inn)}) → §${r.ctr_id} ${r.ctr_cp} (ИНН ${cInn})`);
  }

  // Для информации: старые связи с разным ИНН — не наша правка, но показать надо.
  const { rows: oldRows } = await db.query(`
    SELECT d.id, d.counterparty_name AS card_cp, d.counterparty_inn AS card_inn,
           c.id AS ctr_id, c.counterparty_name AS ctr_cp, c.customer_inn, c.counterparty_id
      FROM doc_registry d JOIN contracts c ON c.id = d.contract_id
     WHERE d.deleted_at IS NULL AND d.updated_at <= NOW() - INTERVAL '60 minutes'`);
  for (const r of oldRows) {
    const cardInn = digits(r.card_inn);
    const c1 = digits(r.customer_inn); const c2 = digits(r.counterparty_id);
    if (!validInn(cardInn)) continue;
    const cInn = validInn(c1) ? c1 : (validInn(c2) ? c2 : '');
    if (!cInn || cardInn === c1 || cardInn === c2) continue;
    oldBad.push({ ...r, cInn });
  }
  if (oldBad.length) {
    console.log(`\nСТАРЫЕ связи с разным ИНН (не наша правка, ${oldBad.length}) — сообщить человеку:`);
    for (const r of oldBad.slice(0, 20)) {
      console.log(`  #${r.id} ${r.card_cp} (${digits(r.card_inn)}) → §${r.ctr_id} ${r.ctr_cp} (${r.cInn})`);
    }
  }

  if (APPLY && bad.length) {
    for (const r of bad) {
      await db.query(`
        UPDATE doc_registry SET contract_id = NULL,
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
