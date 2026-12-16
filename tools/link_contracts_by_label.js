'use strict';
/**
 * 06.12.2026: привязать существующие договоры к карточкам, где основание
 * указано текстом, но ссылки нет.
 *
 * Заказчик: «утилизация отходов должна быть договор и уверен что в СРМ он есть».
 * Проверено: оба договора в CRM есть (#190 «84А/П-ХВ» ООО «Атом»,
 * #191 «1302АСГ-УО/ХВ» ООО «УТИЛИЗАЦИЯ ОТХОДОВ»). Не хватало только связи:
 * при согласовании contract_id не вычислялся, а брался из заявки, где его не было.
 *
 * Сверяем СТРОГО: номер совпадает + контрагент совпадает (по ИНН, иначе по имени).
 * Если номер совпал, но контрагент другой — НЕ привязываем (класс D-293).
 *
 * Запуск: node /tmp/link_contracts.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');

const APPLY = process.argv.includes('--apply');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9/-]/g, '');
const digits = (s) => String(s || '').replace(/\D/g, '');

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id, d.contract_label, d.counterparty_name, d.counterparty_inn, d.amount_gross
      FROM doc_registry d
     WHERE d.deleted_at IS NULL AND d.dir='in'
       AND COALESCE(d.contract_label,'') <> ''
       AND d.contract_id IS NULL
     ORDER BY d.id`);

  console.log(`карточек с основанием-текстом без ссылки: ${rows.length}`);

  const all = (await db.query(`SELECT id, number, counterparty_name, customer_inn, counterparty_id, status
       FROM contracts WHERE COALESCE(status,'') <> 'moved'`)).rows;

  const linked = [];
  const ambiguous = [];
  const mismatched = [];
  const junkLabels = [];

  /* 06.12.2026: служебные подписи в поле «основание» — это НЕ номер договора:
     «да», «ещё нет», «--», «оферта», «счет-оферта», «услуги гостиницы».
     Привязывать по ним договор нельзя: совпадение с таким же мусорным номером
     в contracts случайно (два разных контрагента, оба «оферта»). Такие карточки
     переводим в режим «разовый», а не «по договору» — иначе флаг «linked»
     врёт, что основание есть. */
  const JUNK = /^(да|нет|ещё нет|еще нет|--|-|—|оферта|счет-?оферта|счёт-?оферта|услуги гостиницы|б\/н|без договора|основной договор|счет-?договор|счёт-?договор)$/i;

  for (const d of rows) {
    const n = norm(d.contract_label);
    if (!n) continue;
    if (JUNK.test(String(d.contract_label).trim())) { junkLabels.push(d); continue; }
    const cands = all.filter((c) => norm(c.number) === n);
    if (!cands.length) continue;

    if (cands.length > 1) {
      // Несколько договоров с тем же номером — выбираем только при однозначном
      // совпадении контрагента, иначе не трогаем (лучше без ссылки, чем чужая).
      const inn = digits(d.counterparty_inn);
      const byInn = inn ? cands.filter((c) => digits(c.customer_inn) === inn || digits(c.counterparty_id) === inn) : [];
      const byName = cands.filter((c) => norm(c.counterparty_name) === norm(d.counterparty_name));
      const uniq = [...new Map([...byInn, ...byName].map((c) => [c.id, c])).values()];
      if (uniq.length === 1) linked.push({ doc: d, c: uniq[0] });
      else ambiguous.push({ doc: d, n: cands.length });
      continue;
    }

    const c = cands[0];
    const inn = digits(d.counterparty_inn);
    const cInn = digits(c.customer_inn) || digits(c.counterparty_id);
    const nameOk = norm(c.counterparty_name) === norm(d.counterparty_name);
    // Контрагент обязан совпасть: ИНН (если оба есть) ИЛИ имя.
    const okCp = (inn && cInn) ? (inn === cInn) : nameOk;
    if (!okCp) { mismatched.push({ doc: d, c }); continue; }
    linked.push({ doc: d, c });
  }

  console.log(`можно привязать: ${linked.length}`);
  for (const x of linked) {
    console.log(`  #${x.doc.id} «${x.doc.contract_label}» → договор #${x.c.id} (${x.c.counterparty_name}) | ${x.doc.amount_gross} ₽`);
  }
  if (ambiguous.length) {
    console.log(`\nнеоднозначные (несколько договоров с тем же номером) — НЕ трогаем: ${ambiguous.length}`);
    for (const x of ambiguous.slice(0, 10)) console.log(`  #${x.doc.id} «${x.doc.contract_label}» — ${x.n} кандидатов`);
  }
  if (mismatched.length) {
    console.log(`\nномер совпал, но контрагент другой — НЕ трогаем: ${mismatched.length}`);
    for (const x of mismatched.slice(0, 10)) {
      console.log(`  #${x.doc.id} «${x.doc.contract_label}» ${x.doc.counterparty_name} ≠ ${x.c.counterparty_name}`);
    }
  }
  if (junkLabels.length) {
    console.log(`\nслужебные подписи вместо номера — переводим в «разовый»: ${junkLabels.length}`);
    for (const x of junkLabels.slice(0, 12)) console.log(`  #${x.id} «${x.contract_label}» (${x.counterparty_name})`);
  }

  if (APPLY) {
    for (const x of linked) {
      await db.query(`
        UPDATE doc_registry
           SET contract_id = $2,
               contract_mode = 'linked',
               incomplete_reasons = ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y
                  WHERE y <> 'no_contract'),
               is_incomplete = (cardinality(ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y
                  WHERE y <> 'no_contract')) > 0),
               updated_at = NOW()
         WHERE id = $1`, [x.doc.id, x.c.id]);
    }
    // Служебные подписи → «разовый»: основание есть, но договора нет.
    for (const x of junkLabels) {
      await db.query(`
        UPDATE doc_registry
           SET contract_mode = 'once',
               contract_id = NULL,
               incomplete_reasons = ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y
                  WHERE y <> 'no_contract'),
               is_incomplete = (cardinality(ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y
                  WHERE y <> 'no_contract')) > 0),
               updated_at = NOW()
         WHERE id = $1`, [x.id]);
    }
    console.log(`\nпривязано: ${linked.length}, переведено в «разовый»: ${junkLabels.length}`);
  } else {
    console.log('\n(dry-run: добавьте --apply)');
  }

  await db.end();
})().catch((e) => { console.log('ERR', e.stack); process.exit(1); });
