'use strict';
/**
 * Список связей «карточка ↔ договор», где ИНН РАЗНЫЕ (оба валидны).
 * Это не наша правка — связи были до бэкфилла. Нужно решение человека:
 * снять связь, завести правильный договор или поправить ИНН в договоре.
 */
const { Client } = require('/var/www/asgard-crm/node_modules/pg');
const digits = (s) => String(s || '').replace(/\D/g, '');
const validInn = (v) => v.length === 10 || v.length === 12;

(async () => {
  const db = new Client({ host: 'localhost', database: 'asgard_crm', user: 'asgard', password: '123456789' });
  await db.connect();

  const { rows } = await db.query(`
    SELECT d.id AS card_id, d.counterparty_name AS card_cp, d.counterparty_inn AS card_inn,
           d.amount_gross, d.invoice_number, d.invoice_date, d.contract_label,
           d.work_id, d.payment_invoice_id,
           c.id AS ctr, c.number AS ctr_no, c.counterparty_name AS ctr_cp,
           c.customer_inn, c.counterparty_id, c.subject, c.amount AS ctr_amount,
           c.start_date, c.end_date, c.status
      FROM doc_registry d
      JOIN contracts c ON c.id = d.contract_id
     WHERE d.deleted_at IS NULL
     ORDER BY d.id`);

  const bad = [];
  for (const r of rows) {
    const cardInn = digits(r.card_inn);
    const c1 = digits(r.customer_inn);
    const c2 = digits(r.counterparty_id);
    if (!validInn(cardInn)) continue;
    const cInn = validInn(c1) ? c1 : (validInn(c2) ? c2 : '');
    if (!cInn) continue;
    if (cardInn === c1 || cardInn === c2) continue;
    bad.push({ ...r, cardInn, cInn });
  }

  console.log(`НАЙДЕНО СВЯЗЕЙ С РАЗНЫМ ИНН: ${bad.length}`);

  // Группируем по паре (карточка-ИНН → договор) — так видно масштаб одной ошибки.
  const groups = new Map();
  for (const r of bad) {
    const k = `${r.card_cp} [${r.cardInn}] → §${r.ctr} ${r.ctr_cp} [${r.cInn}]`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }

  console.log(`\nРАЗНЫХ ПАР: ${groups.size}\n`);
  for (const [k, arr] of groups) {
    const sum = arr.reduce((s, x) => s + Number(x.amount_gross || 0), 0);
    console.log(`=== ${k}`);
    console.log(`    договор: №${arr[0].ctr_no} | ${arr[0].subject || 'без предмета'} | ${arr[0].ctr_amount || '—'} ₽ | ${arr[0].status || '—'}`);
    console.log(`    счетов: ${arr.length} на ${sum.toLocaleString('ru-RU', { minimumFractionDigits: 2 })} ₽`);
    console.log(`    карточки: ${arr.map((x) => '#' + x.card_id).join(', ')}`);
    console.log('');
  }

  // Детально по каждой карточке — для протокола.
  console.log('=== ДЕТАЛЬНО ===');
  console.log('карточка | счёт № | дата | сумма | контрагент (ИНН) | договор | договор-контрагент (ИНН)');
  for (const r of bad) {
    console.log([
      '#' + r.card_id,
      r.invoice_number || '—',
      String(r.invoice_date || '').slice(0, 10) || '—',
      Number(r.amount_gross || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2 }),
      `${r.card_cp} (${r.cardInn})`,
      `§${r.ctr} №${r.ctr_no}`,
      `${r.ctr_cp} (${r.cInn})`,
    ].join(' | '));
  }

  // Сколько из них с оплаченными заявками — это уже деньги.
  const paid = bad.filter((r) => r.payment_invoice_id);
  console.log(`\nиз них связаны с заявкой на оплату: ${paid.length}`);
  if (paid.length) {
    const ids = paid.map((r) => r.payment_invoice_id);
    const { rows: pis } = await db.query(
      'SELECT id, status, payment_status, amount FROM payment_invoices WHERE id = ANY($1::int[])', [ids]);
    const byStatus = {};
    for (const p of pis) {
      const k = `${p.status}/${p.payment_status || '—'}`;
      byStatus[k] = (byStatus[k] || 0) + 1;
    }
    console.log('  статусы заявок:', JSON.stringify(byStatus));
  }
  // Сколько карточек имеет объект (расход уже упал в проект).
  const withWork = bad.filter((r) => r.work_id);
  console.log(`из них привязаны к объекту (расход уже в проекте): ${withWork.length}`);

  await db.end();
})().catch((e) => { console.log('ERR', e.stack); process.exit(1); });
