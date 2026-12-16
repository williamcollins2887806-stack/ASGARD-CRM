/**
 * Привязка «бездомных» счетов к работам + создание расходов.
 *
 * ПРОБЛЕМА (найдена 22.11.2026): за неделю 13 счетов на 1 304 676 ₽ заведены
 * ВРУЧНУЮ (receive_channel пуст) и остались без work_id. У ручного ввода нет
 * автопривязки — расход в работу не падает, объект не видит своих затрат.
 *
 * ЛОГИКА (не угадываем, а опираемся на факт):
 *   1. Берём последнюю работу, куда падал счёт ЭТОГО ЖЕ контрагента (по ИНН).
 *      Это не догадка: тот же поставщик, тот же объект, история повторяется.
 *   2. Если истории нет — НЕ привязываем. Такие счета попадают в отчёт как
 *      «решение человека»: у контрагента вообще нет счетов в реестре,
 *      автоматически выбрать объект неоткуда.
 *
 * РАСХОД создаём тем же путём, что и контур (insertWorkExpense), а не сырым
 * INSERT: иначе разойдутся поля НДС/vat_basis и сверка «расход ↔ счёт».
 *
 * Режимы:
 *   --dry-run   только показать, что будет сделано (по умолчанию)
 *   --apply     выполнить
 *
 * Запуск на проде:
 *   PGPASSWORD=... node tools/link_homeless_invoices.js --dry-run
 */
const path = require('path');

const APPLY = process.argv.includes('--apply');
const DB = process.env.DB_NAME || 'asgard_crm';

const { Pool } = require(path.resolve(__dirname, '..', 'node_modules', 'pg'));
const { insertWorkExpense } = require(path.resolve(__dirname, '..', 'src/services/work-expense-writer'));

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: DB,
});

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

(async () => {
  console.log(`режим: ${APPLY ? 'APPLY (пишем)' : 'DRY-RUN (только показываем)'} | БД: ${DB}\n`);

  // 1. Счета-сироты за 7 дней
  const { rows: homeless } = await pool.query(`
    SELECT d.id, d.invoice_number, d.counterparty_name, d.counterparty_inn,
           d.amount_gross, d.amount_net, d.vat_amount, d.invoice_date,
           d.work_id, d.work_expense_id
      FROM doc_registry d
     WHERE d.deleted_at IS NULL
       AND d.work_id IS NULL
       AND d.created_at >= NOW() - INTERVAL '7 days'
       AND COALESCE(d.package_type,'invoice') = 'invoice'
     ORDER BY d.amount_gross DESC
  `);

  console.log(`«Бездомных» счетов: ${homeless.length}, на ${homeless.reduce((s, r) => s + num(r.amount_gross), 0).toLocaleString('ru-RU')} ₽\n`);

  const toLink = [];
  const skipped = [];

  // Маркеры объектов: если work_hint счёта и работа говорят об одном объекте —
  // это однозначное совпадение. Если расходятся — не угадываем.
  const OBJECT_MARKERS = [
    { re: /АГПЗ|Астрахан/i, work: /АГПЗ|Астрахан/i },
    { re: /НЗНП|Новошахтин/i, work: /НЗНП|Новошахтин/i },
    { re: /МЛСП|Приразломн/i, work: /МЛСП|Приразломн/i },
    { re: /АГХК|Амурск/i, work: /АГХК|Амурск/i },
  ];
  const hintsOf = (a, b) => OBJECT_MARKERS.filter((m) => m.re.test(a) || m.re.test(b));

  for (const d of homeless) {
    // Подсказка объекта из письма (может отсутствовать при ручном вводе)
    const hr = await pool.query(
      `SELECT parse_raw->>'work_hint' AS hint FROM doc_email_intake WHERE doc_id = $1 LIMIT 1`, [d.id]);
    const hint = (hr.rows[0] && hr.rows[0].hint) || '';

    // История: последняя работа этого же ИНН
    let hist = null;
    if (d.counterparty_inn) {
      const r = await pool.query(`
        SELECT d2.work_id, w.work_number, w.work_title, w.object_name, w.work_status
          FROM doc_registry d2
          JOIN works w ON w.id = d2.work_id
         WHERE d2.deleted_at IS NULL
           AND d2.work_id IS NOT NULL
           AND d2.counterparty_inn = $1
         ORDER BY d2.created_at DESC
         LIMIT 1`, [d.counterparty_inn]);
      hist = r.rows[0] || null;
    }

    if (!hist) {
      skipped.push({ ...d, why: 'у контрагента нет истории — выбирать не из чего' });
      continue;
    }

    // Работа завершена — расход туда не падает
    if (/завершен|сдан/i.test(String(hist.work_status || ''))) {
      skipped.push({ ...d, why: `история ведёт в ЗАВЕРШЁННУЮ работу ${hist.work_id}` });
      continue;
    }

    // Сверка объекта: hint против названия работы
    const hintMarks = hintsOf(hint, '');
    const workMarks = hintsOf(String(hist.work_title || ''), String(hist.object_name || ''));
    if (hintMarks.length && workMarks.length
        && !hintMarks.some((h) => workMarks.some((w) => w === h))) {
      skipped.push({
        ...d,
        why: `hint «${String(hint).slice(0, 40)}» ≠ работа «${String(hist.work_title).slice(0, 40)}»`,
      });
      continue;
    }

    toLink.push({ ...d, work_id: hist.work_id, work_number: hist.work_number, work_title: hist.work_title });
  }

  console.log(`=== ПРИВЯЖЕМ (есть история по контрагенту): ${toLink.length} ===`);
  for (const d of toLink) {
    console.log(`  #${d.id} ${String(d.invoice_number).padEnd(20)} ${String(d.counterparty_name).slice(0, 34).padEnd(36)}`
      + ` ${num(d.amount_gross).toLocaleString('ru-RU').padStart(12)} ₽`);
    console.log(`      → работа ${d.work_id} «${String(d.work_number || '').trim()} ${String(d.work_title).slice(0, 60)}»`);
  }

  console.log(`\n=== НЕ ТРОГАЕМ (нужно решение человека): ${skipped.length} ===`);
  for (const d of skipped) {
    console.log(`  #${d.id} ${String(d.invoice_number).padEnd(20)} ${String(d.counterparty_name).slice(0, 36).padEnd(38)}`
      + ` ${num(d.amount_gross).toLocaleString('ru-RU').padStart(12)} ₽`);
    console.log(`      причина: ${d.why}`);
  }

  if (!APPLY) {
    console.log(`\nDRY-RUN: ничего не изменено. Для записи запустите с --apply`);
    await pool.end();
    return;
  }

  // 3. Запись
  console.log('\n=== ЗАПИСЬ ===');
  let linked = 0, expenses = 0, errors = 0;

  for (const d of toLink) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // проставляем работу
      await client.query(
        `UPDATE doc_registry SET work_id = $2, updated_at = NOW() WHERE id = $1 AND work_id IS NULL`,
        [d.id, d.work_id]);

      // создаём расход тем же путём, что контур
      const hasVat = num(d.vat_amount) > 0;
      const expense = await insertWorkExpense(client, {
        work_id: d.work_id,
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

      await client.query(
        `UPDATE doc_registry SET work_expense_id = $2, updated_at = NOW() WHERE id = $1`,
        [d.id, expense.id]);

      await client.query('COMMIT');

      // ПРОВЕРКА ПОСЛЕ КОММИТА — не верим себе на слово.
      // Здесь была ловушка: строка с невалидным SQL переводила транзакцию в
      // aborted, а PostgreSQL выполняет COMMIT в таком состоянии как ROLLBACK
      // БЕЗ ошибки. Скрипт печатал «OK», данные откатывались (поймано 22.11.2026).
      const chk = await pool.query(
        `SELECT d.work_id, d.work_expense_id, we.amount
           FROM doc_registry d LEFT JOIN work_expenses we ON we.id = d.work_expense_id
          WHERE d.id = $1`, [d.id]);

      const row = chk.rows[0];
      if (!row || row.work_id !== d.work_id || !row.work_expense_id) {
        throw new Error(`запись не сохранилась после COMMIT: ${JSON.stringify(row)}`);
      }

      linked++;
      expenses++;
      console.log(`  OK  #${d.id} → работа ${d.work_id}, расход ${row.work_expense_id}`
        + ` (проверено в БД: ${row.amount} ₽)`);
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      errors++;
      console.log(`  FAIL #${d.id}: ${e.message.slice(0, 120)}`);
    } finally {
      client.release();
    }
  }

  console.log(`\nИТОГ: работ проставлено ${linked}, расходов создано ${expenses}, ошибок ${errors}`);
  await pool.end();
  process.exit(errors ? 1 : 0);
})();
