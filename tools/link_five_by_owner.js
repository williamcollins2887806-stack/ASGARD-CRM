/**
 * Привязка 4 счетов к работам по ЯВНОМУ указанию заказчика (22.11.2026).
 *
 * Мапинг задан человеком, не угадан:
 *   #2280 «22» ЭЛХИМТЕХ            → работа 424 «Промывка — АО НЗНП (Новошахтинск)»
 *   #2274 «2645881» Росморрегистр  → работа 354 «Восстановительный ремонт огневых подогревателей МЛСП»
 *   #2279 «Ц0000013372» Восток-Сервис → работа 417 «АГПЗ (Астрахань)»
 *   #2273 «ДС-00017397» Электротех → работа 417 «АГПЗ (Астрахань)»
 *
 * НЕ трогаем #2263 «169000-076360/2035» ЛЕ МОНЛИД — заказчик просил напомнить
 * Морозову Ивану заполнить работу в реестре.
 *
 * Режимы: --dry-run (по умолчанию), --apply
 */
const path = require('path');
const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));
const { insertWorkExpense } = require(path.resolve(__dirname, '..', 'src/services/work-expense-writer'));

const APPLY = process.argv.includes('--apply');

const MAP = {
  2280: 424,
  2274: 354,
  2279: 417,
  2273: 417,
};

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
});

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY' : 'DRY-RUN'}\n`);

  const ids = Object.keys(MAP).map(Number);
  const { rows: docs } = await pool.query(
    `SELECT id, invoice_number, counterparty_name, counterparty_inn,
            amount_gross, amount_net, vat_amount, invoice_date, work_id, work_expense_id
       FROM doc_registry
      WHERE id = ANY($1::int[]) AND deleted_at IS NULL
      ORDER BY id`, [ids]);

  if (docs.length !== ids.length) {
    console.log(`ВНИМАНИЕ: найдено ${docs.length} из ${ids.length}`);
  }

  // Проверяем, что работы существуют и не завершены
  const { rows: works } = await pool.query(
    `SELECT id, work_number, work_title, work_status FROM works WHERE id = ANY($1::int[])`,
    [[...new Set(Object.values(MAP))]]);
  const workById = new Map(works.map((w) => [w.id, w]));

  console.log('=== ПЛАН ПРИВЯЗКИ ===');
  let bad = 0;
  for (const d of docs) {
    const wid = MAP[d.id];
    const w = workById.get(wid);
    console.log(`\n  #${d.id} ${String(d.invoice_number).padEnd(20)} ${String(d.counterparty_name).slice(0, 36)}`);
    console.log(`      ${num(d.amount_gross).toLocaleString('ru-RU').padStart(12)} ₽`
      + `  work_id сейчас: ${d.work_id || '—'}  расход: ${d.work_expense_id || '—'}`);

    if (!w) { console.log(`      FAIL: работы ${wid} не существует`); bad++; continue; }
    if (/завершен|сдан/i.test(String(w.work_status || ''))) {
      console.log(`      FAIL: работа ${wid} в статусе «${w.work_status}» — расход туда не падает`);
      bad++;
      continue;
    }
    console.log(`      → работа ${wid} «${String(w.work_title).slice(0, 62)}» [${w.work_status}]`);
    if (d.work_id && d.work_id !== wid) {
      console.log(`      ВНИМАНИЕ: у счёта уже другая работа ${d.work_id} — перезапишем`);
    }
  }

  if (bad) { console.log(`\nПРОВАЛОВ: ${bad} — не применяю`); await pool.end(); process.exit(1); }

  if (!APPLY) {
    console.log('\nDRY-RUN: ничего не изменено. Для записи — --apply');
    await pool.end();
    return;
  }

  console.log('\n=== ЗАПИСЬ ===');
  let okCount = 0, errCount = 0;
  for (const d of docs) {
    const wid = MAP[d.id];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // если работа ещё не стоит — ставим
      await client.query(
        `UPDATE doc_registry SET work_id = $2, updated_at = NOW() WHERE id = $1`,
        [d.id, wid]);

      // расход создаём, только если его ещё нет
      let expId = d.work_expense_id;
      if (!expId) {
        const hasVat = num(d.vat_amount) > 0;
        const expense = await insertWorkExpense(client, {
          work_id: wid,
          category: 'materials',
          subcategory: 'other',
          amount: num(d.amount_gross),
          date: d.invoice_date,
          description: `Doc Hub #${d.id} ${d.invoice_number || ''}`.trim(),
          supplier: d.counterparty_name || null,
          doc_number: d.invoice_number || null,
          vat_rate: hasVat ? num(d.vat_amount) / Math.max(num(d.amount_net), 1) * 100 : 0,
          vat_amount: num(d.vat_amount),
          amount_ex_vat: num(d.amount_net),
          vat_basis: hasVat ? 'gross' : 'net',
          payment_method: 'bank',
          source_table: 'doc_registry',
          source_id: d.id,
          source_key: `doc_registry:${d.id}`,
          status: 'pending',
          created_by: null,
        });
        expId = expense.id;
        await client.query(
          `UPDATE doc_registry SET work_expense_id = $2, updated_at = NOW() WHERE id = $1`,
          [d.id, expId]);
      }

      await client.query('COMMIT');

      // ПРОВЕРКА ПОСЛЕ КОММИТА: aborted-транзакция откатывается молча
      const chk = await pool.query(
        `SELECT d.work_id, d.work_expense_id, we.amount
           FROM doc_registry d LEFT JOIN work_expenses we ON we.id = d.work_expense_id
          WHERE d.id = $1`, [d.id]);
      const r = chk.rows[0];
      if (!r || r.work_id !== wid || !r.work_expense_id) {
        throw new Error(`не сохранилось: ${JSON.stringify(r)}`);
      }
      okCount++;
      console.log(`  OK  #${d.id} → работа ${wid}, расход ${r.work_expense_id} (${r.amount} ₽)`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      errCount++;
      console.log(`  FAIL #${d.id}: ${e.message.slice(0, 140)}`);
    } finally {
      client.release();
    }
  }

  console.log(`\nИТОГ: привязано ${okCount}, ошибок ${errCount}`);
  await pool.end();
  process.exit(errCount ? 1 : 0);
})();
