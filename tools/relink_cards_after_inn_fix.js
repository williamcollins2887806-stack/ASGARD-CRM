'use strict';
/**
 * 06.12.2026: перепривязка карточек после правки ИНН договоров.
 *
 * Что делаем:
 *  1. ОФИСМАГ + ППР: карточки офисных расходов остаются на своих договорах
 *     (§31, §37) — ИНН договора теперь совпадает. Дополнительно снимаем
 *     ошибочный work_id у офисных (офисные расходы в проект не падают).
 *  2. БЕЗОПАСНОСТЬ ТРУДА: карточки #2129 и #2337 ошибочно висят на §192
 *     «ГСП Ремонт» (это ЗАКАЗЧИК, не поставщик). Переводим на §228 —
 *     правильный договор с БТ для АГПЗ.
 *  3. Одиночные #176, #436, #2239, #2277: договор явно чужой — снимаем связь
 *     (договора этого контрагента в CRM нет), карточку оставляем.
 *
 * Запуск: node /tmp/relink.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const APPLY = process.argv.includes('--apply');

/* Карточка → новый договор (или null = снять связь) + режим. */
const RELINK = [
  // БТ на АГПЗ: чужой договор «ГСП Ремонт» → правильный договор БТ (§228).
  { card: 2129, ctr: 228, why: 'БТ на АГПЗ: было §192 «ГСП Ремонт» (заказчик)' },
  { card: 2337, ctr: 228, why: 'БТ на АГПЗ: было §192 «ГСП Ремонт» (заказчик)' },
  // Одиночные: договора этого контрагента в CRM нет — снимаем, чтобы не врать.
  { card: 176, ctr: null, why: '#176 АО «УЗГВ»: §191 принадлежит «Утилизации отходов»' },
  { card: 436, ctr: null, why: '#436 ООО «ДОКТОР +»: §221 принадлежит ИП Лосеву' },
  { card: 2239, ctr: null, why: '#2239 ИП Ларина: §192 принадлежит «ГСП Ремонт»' },
  { card: 2277, ctr: null, why: '#2277 ООО «ТК РИМ»: §192 принадлежит «ГСП Ремонт»' },
];

/* Офисные/складские расходы не должны падать в проект: снять work_id. */
const STRIP_WORK = [
  { card: 2123, why: 'Офисмаг — офисный расход, а стоял work_id=418' },
];

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  console.log('══════ ПЕРЕПРИВЯЗКА ДОГОВОРОВ ══════');
  for (const r of RELINK) {
    const d = (await db.query(
      'SELECT id, counterparty_name, amount_gross, contract_id, contract_mode, work_id FROM doc_registry WHERE id=$1', [r.card])).rows[0];
    if (!d) { console.log(`#${r.card}: НЕ НАЙДЕНА`); continue; }
    console.log(`\n#${d.id} «${d.counterparty_name}» ${d.amount_gross} ₽ | договор: ${d.contract_id || '—'}`);
    console.log(`  ${r.why}`);
    console.log(`  → ${r.ctr ? 'договор §' + r.ctr : 'снять связь'}`);
    if (APPLY) {
      await db.query(`UPDATE doc_registry SET contract_id=$2,
             contract_mode = $3,
             updated_at = NOW() WHERE id=$1`,
        [r.card, r.ctr, r.ctr ? 'linked' : 'once']);
      console.log('  ПРИМЕНЕНО');
    }
  }

  console.log('\n══════ СНЯТЬ work_id У ОФИСНЫХ ══════');
  for (const s of STRIP_WORK) {
    const d = (await db.query(
      'SELECT id, counterparty_name, spend_kind, work_id FROM doc_registry WHERE id=$1', [s.card])).rows[0];
    if (!d) { console.log(`#${s.card}: НЕ НАЙДЕНА`); continue; }
    console.log(`\n#${d.id} «${d.counterparty_name}» вид=${d.spend_kind} work_id=${d.work_id || '—'}`);
    console.log(`  ${s.why}`);
    if (APPLY) {
      await db.query('UPDATE doc_registry SET work_id=NULL, updated_at=NOW() WHERE id=$1', [s.card]);
      // Расход, созданный по этой карточке, тоже не должен висеть на объекте.
      await db.query(`UPDATE work_expenses SET work_id=NULL, updated_at=NOW()
                       WHERE source_table='doc_registry' AND source_key=$1`, ['doc_registry:' + s.card]);
      console.log('  ПРИМЕНЕНО (work_id снят и с карточки, и с расхода)');
    }
  }

  if (!APPLY) console.log('\n(dry-run: добавьте --apply)');
  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
