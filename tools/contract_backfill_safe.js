'use strict';
/**
 * Финальный отбор с защитой от «мёртвых» договоров.
 *
 * Признаки «мы точно знаем, какой договор»:
 *   • у контрагента ровно один договор (или ровно один действующий);
 *   • номер договора содержит цифры (не «да»/«+»/«оферта»);
 *   • договор не истёк до даты счёта (если срок указан);
 *   • контрагент совпал по ИНН (приоритет) или по нормализованному имени.
 *
 * Отдельно считаем «рискованные» — где договор истёк или истёк почти: их НЕ трогаем.
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-zа-яё0-9/-]/g, '');
const digits = (s) => String(s || '').replace(/\D/g, '');
const money = (n) => Number(n || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const JUNK = /^(да|нет|ещё нет|еще нет|--|-|—|\+|оферта|счет-?оферта|счёт-?оферта|услуги гостиницы|б\/н|без договора|основной договор|счет-?договор|счёт-?договор|\.+)$/i;
const hasDigits = (s) => /[0-9]/.test(String(s || ''));
const day = (v) => (v ? String(v).slice(0, 10) : null);

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows: docs } = await db.query(`
    SELECT d.id, d.contract_label, d.counterparty_name, d.counterparty_inn,
           d.amount_gross, d.invoice_date
      FROM doc_registry d
     WHERE d.deleted_at IS NULL AND d.dir='in' AND d.contract_id IS NULL
     ORDER BY d.id`);
  const { rows: contracts } = await db.query(`
    SELECT id, number, counterparty_name, customer_inn, counterparty_id,
           amount, status, start_date, end_date
      FROM contracts WHERE COALESCE(status,'') <> 'moved'`);

  const byInn = new Map(), byName = new Map();
  const add = (m, k, c) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(c); };
  for (const c of contracts) {
    add(byInn, digits(c.customer_inn), c);
    add(byInn, digits(c.counterparty_id), c);
    add(byName, norm(c.counterparty_name), c);
  }

  const safe = [];
  const expired = [];
  const junkOnly = [];

  for (const d of docs) {
    const list = [...new Map([
      ...(byInn.get(digits(d.counterparty_inn)) || []),
      ...(byName.get(norm(d.counterparty_name)) || []),
    ].map((c) => [c.id, c])).values()];
    if (!list.length) continue;

    const amt = Number(d.amount_gross) || 0;
    const sameAmount = list.filter((c) => Math.abs(Number(c.amount || 0) - amt) < 0.02);
    let pick = null; let how = '';
    if (sameAmount.length === 1) { pick = sameAmount[0]; how = 'сумма'; }
    else if (list.length === 1) { pick = list[0]; how = 'единственный'; }
    else {
      const act = list.filter((c) => String(c.status || 'active') === 'active');
      if (act.length === 1) { pick = act[0]; how = 'единственный действующий'; }
    }
    if (!pick) continue;

    if (!hasDigits(pick.number)) { junkOnly.push({ d, c: pick }); continue; }

    // Срок действия: если договор кончился ДО счёта — он не может быть основанием.
    const invDate = day(d.invoice_date) || day(d.created_at) || new Date().toISOString().slice(0, 10);
    const endDate = day(pick.end_date);
    if (endDate && endDate < invDate) { expired.push({ d, c: pick, endDate, invDate }); continue; }

    safe.push({ d, c: pick, how });
  }

  const totalSum = safe.reduce((s, x) => s + Number(x.d.amount_gross || 0), 0);
  const byHow = {};
  for (const x of safe) byHow[x.how] = (byHow[x.how] || 0) + 1;

  console.log(`ПРИВЯЗАТЬ: ${safe.length} счетов на ${money(totalSum)} ₽`);
  console.log('  признаки:', JSON.stringify(byHow));
  console.log('\n  примеры:');
  for (const x of safe.slice(0, 20)) {
    console.log(`    #${x.d.id} ${String(x.d.counterparty_name).slice(0, 34)} → §${x.c.id} №${x.c.number} (${x.how})`);
  }
  if (safe.length > 20) console.log(`    …и ещё ${safe.length - 20}`);

  console.log(`\nНЕ трогаем — у контрагента только «мусорный» договор: ${junkOnly.length}`);
  for (const x of junkOnly.slice(0, 8)) console.log(`  #${x.d.id} ${x.d.counterparty_name} → §${x.c.id} «${x.c.number}»`);

  console.log(`\nНЕ трогаем — договор истёк до даты счёта: ${expired.length}`);
  for (const x of expired.slice(0, 8)) {
    console.log(`  #${x.d.id} ${x.d.counterparty_name} → §${x.c.id} №${x.c.number} (до ${x.endDate}, счёт ${x.invDate})`);
  }

  const out = process.argv.includes('--json');
  if (out) {
    console.log('\nJSON=' + JSON.stringify(safe.map((x) => ({ d: x.d.id, c: x.c.id }))));
  }

  // Применение
  if (process.argv.includes('--apply')) {
    for (const x of safe) {
      await db.query(`
        UPDATE doc_registry
           SET contract_id = $2, contract_mode = 'linked',
               incomplete_reasons = ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y WHERE y <> 'no_contract'),
               is_incomplete = (cardinality(ARRAY(
                 SELECT y FROM unnest(COALESCE(incomplete_reasons,'{}'::text[])) y WHERE y <> 'no_contract')) > 0),
               updated_at = NOW()
         WHERE id = $1`, [x.d.id, x.c.id]);
    }
    console.log(`\nЗАПИСАНО: ${safe.length}`);
  }

  await db.end();
})().catch(e => { console.log('ERR', e.stack); process.exit(1); });
