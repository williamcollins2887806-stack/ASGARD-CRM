'use strict';
/**
 * 06.12.2026 (заказчик): «проверь все счета в реестре, вдруг у каких-то договор
 * не привязан, хотя он есть. система ждёт, пока пользователь зайдёт и выберет,
 * хотя это можем сделать мы».
 *
 * Ищем строки реестра, где договор МОЖНО определить автоматически, но ссылки нет.
 * Матчим по трём независимым признакам, от сильного к слабому:
 *   1) номер в основании совпал ТОЧНО + контрагент совпал (ИНН или имя);
 *   2) номер не указан вовсе, но у контрагента РОВНО ОДИН договор на эту сумму;
 *   3) номер не указан, но у контрагента ровно один действующий договор.
 *
 * Признаки 2 и 3 — «мы знаем, какой выбрать»: сумма и единственность дают
 * однозначность. Всё, где кандидатов 2+, НЕ трогаем: угадывать договор под
 * деньги нельзя (класс D-293 — привязка чужого договора по совпадению номера).
 *
 * Запуск: node /tmp/contract_sweep.js [--apply]
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');

const APPLY = process.argv.includes('--apply');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9/-]/g, '');
const digits = (s) => String(s || '').replace(/\D/g, '');
const money = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/* Служебные подписи в «основании» — это не номер договора. */
const JUNK = /^(да|нет|ещё нет|еще нет|--|-|—|оферта|счет-?оферта|счёт-?оферта|услуги гостиницы|б\/н|без договора|основной договор|счет-?договор|счёт-?договор|\.+)$/i;

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  // Все карточки, где ссылки на договор нет.
  const { rows: docs } = await db.query(`
    SELECT d.id, d.contract_label, d.contract_mode, d.counterparty_name, d.counterparty_inn,
           d.amount_gross, d.invoice_number, d.invoice_date, d.work_id, d.supplier_id,
           d.payment_invoice_id, d.created_at::date AS created
      FROM doc_registry d
     WHERE d.deleted_at IS NULL AND d.dir = 'in'
       AND d.contract_id IS NULL
     ORDER BY d.id`);

  const { rows: contracts } = await db.query(`
    SELECT id, number, counterparty_name, customer_inn, counterparty_id,
           amount, start_date, end_date, status, signed_date
      FROM contracts
     WHERE COALESCE(status, '') <> 'moved'`);

  console.log(`карточек без ссылки на договор: ${docs.length}`);
  console.log(`договоров в базе: ${contracts.length}`);

  const byNumber = new Map();
  for (const c of contracts) {
    const k = norm(c.number);
    if (!k) continue;
    if (!byNumber.has(k)) byNumber.set(k, []);
    byNumber.get(k).push(c);
  }

  // Индекс договоров по контрагенту: ИНН (оба поля) и имя.
  const byInn = new Map();
  const byName = new Map();
  const push = (m, k, c) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(c); };
  for (const c of contracts) {
    push(byInn, digits(c.customer_inn), c);
    push(byInn, digits(c.counterparty_id), c);
    push(byName, norm(c.counterparty_name), c);
  }

  const cpContracts = (d) => {
    const inn = digits(d.counterparty_inn);
    const out = new Map();
    for (const c of (inn ? (byInn.get(inn) || []) : [])) out.set(c.id, c);
    for (const c of (byName.get(norm(d.counterparty_name)) || [])) out.set(c.id, c);
    return [...out.values()];
  };

  const byLabel = [];      // номер совпал + контрагент
  const byAmount = [];     // единственный договор на эту сумму
  const bySingle = [];     // единственный действующий договор у контрагента
  const junk = [];         // служебная подпись вместо номера
  const noCandidates = []; // договоров у контрагента нет вовсе
  const ambiguous = [];    // кандидатов 2+ — не трогаем

  for (const d of docs) {
    const label = String(d.contract_label || '').trim();
    const mine = cpContracts(d);

    if (label && JUNK.test(label)) { junk.push(d); continue; }

    // 1) точный номер + контрагент
    if (label) {
      const cands = (byNumber.get(norm(label)) || []);
      if (cands.length) {
        const inn = digits(d.counterparty_inn);
        const ok = cands.filter((c) => {
          const cInn = digits(c.customer_inn) || digits(c.counterparty_id);
          if (inn && cInn) return inn === cInn;
          return norm(c.counterparty_name) === norm(d.counterparty_name);
        });
        if (ok.length === 1) { byLabel.push({ d, c: ok[0] }); continue; }
        if (ok.length > 1) { ambiguous.push({ d, cands: ok, why: 'номер+контрагент' }); continue; }
        // Номер есть в базе, но у другого контрагента — это ЧУЖОЙ договор.
        ambiguous.push({ d, cands, why: 'номер занят другим контрагентом' });
        continue;
      }
    }

    if (!mine.length) { noCandidates.push(d); continue; }

    // 2) ровно один договор контрагента на сумму счёта
    const amt = Number(d.amount_gross) || 0;
    const sameAmount = mine.filter((c) => Math.abs(Number(c.amount || 0) - amt) < 0.02);
    if (sameAmount.length === 1) { byAmount.push({ d, c: sameAmount[0] }); continue; }

    // 3) ровно один действующий договор у контрагента
    const active = mine.filter((c) => String(c.status || 'active') === 'active');
    if (mine.length === 1) { bySingle.push({ d, c: mine[0] }); continue; }
    if (active.length === 1) { bySingle.push({ d, c: active[0] }); continue; }

    ambiguous.push({ d, cands: mine, why: 'несколько договоров, признака выбора нет' });
  }

  const show = (title, arr, fmt) => {
    console.log(`\n=== ${title}: ${arr.length} ===`);
    for (const x of arr.slice(0, 40)) console.log('  ' + fmt(x));
    if (arr.length > 40) console.log(`  …и ещё ${arr.length - 40}`);
  };

  show('A. номер совпал + контрагент (уверенно)', byLabel,
    (x) => `#${x.d.id} «${x.d.contract_label}» → §${x.c.id} (${x.c.counterparty_name}) | ${money(x.d.amount_gross)} ₽`);
  show('B. единственный договор контрагента на эту сумму', byAmount,
    (x) => `#${x.d.id} ${x.d.counterparty_name} → §${x.c.id} №${x.c.number} | ${money(x.d.amount_gross)} ₽`);
  show('C. единственный действующий договор у контрагента', bySingle,
    (x) => `#${x.d.id} ${x.d.counterparty_name} → §${x.c.id} №${x.c.number} | ${money(x.d.amount_gross)} ₽`);

  console.log(`\n=== D. служебная подпись вместо номера (→ «разовый»): ${junk.length} ===`);
  show('D', junk, (d) => `#${d.id} «${d.contract_label}» (${d.counterparty_name})`);

  console.log(`\n=== E. договоров у контрагента НЕТ — заполнит человек: ${noCandidates.length} ===`);
  for (const d of noCandidates.slice(0, 15)) {
    console.log(`  #${d.id} ${d.counterparty_name} | «${d.contract_label || '—'}» | ${money(d.amount_gross)} ₽`);
  }
  if (noCandidates.length > 15) console.log(`  …и ещё ${noCandidates.length - 15}`);

  console.log(`\n=== F. НЕ трогаем (неоднозначно/чужой номер): ${ambiguous.length} ===`);
  for (const x of ambiguous.slice(0, 15)) {
    console.log(`  #${x.d.id} ${x.d.counterparty_name} «${x.d.contract_label || '—'}» — ${x.why} (${x.cands.length})`);
  }

  const total = byLabel.length + byAmount.length + bySingle.length;
  console.log(`\nИТОГО можно привязать автоматически: ${total}`);

  if (APPLY) {
    const applyOne = async (d, c, mode) => {
      await db.query(`
        UPDATE doc_registry
           SET contract_id = $2,
               contract_mode = $3,
               incomplete_reasons = ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y
                  WHERE y <> 'no_contract'),
               is_incomplete = (cardinality(ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y
                  WHERE y <> 'no_contract')) > 0),
               updated_at = NOW()
         WHERE id = $1`, [d.id, c ? c.id : null, mode]);
    };
    for (const x of byLabel) await applyOne(x.d, x.c, 'linked');
    for (const x of byAmount) await applyOne(x.d, x.c, 'linked');
    for (const x of bySingle) await applyOne(x.d, x.c, 'linked');
    for (const d of junk) await applyOne(d, null, 'once');
    console.log(`\nзаписано: привязано ${total}, в «разовый» ${junk.length}`);
  } else {
    console.log('\n(dry-run: добавьте --apply)');
  }

  await db.end();
})().catch((e) => { console.log('ERR', e.stack); process.exit(1); });
