/**
 * Вставка расходов по КАО Азот (work_id=11) из финансового журнала.
 *
 * Источник: C:\Users\Nikita-ASGARD\Downloads\КАО Азот Финотчёт СВОДНЫЙ на 04.06.2026.xlsx
 *
 * Правила:
 *   - SKIP: Выплаты бригаде (уже в worker_payments) — ЗП/премии/суточные/аванс
 *   - SKIP: ПРИХОД (всё «Получено от самозанятого», ReStaff, ЗП Андросова, и т.п.)
 *   - SKIP: Возврат/Взнос личных средств — внутренние перемещения
 *
 * MAP остальных категорий в canonical work_expenses (cash + subcategory):
 *   ГСМ                    → cash/gsm
 *   Аренда жилья           → cash/accommodation
 *   Аренда авто            → cash/transport
 *   Расходные материалы    → cash/supplies
 *   Питание бригады        → cash/food
 *   Представительские      → cash/representational
 *   Услуги                 → cash/services
 *   Услуги/Подрядчик       → subcontract/(lathe|welder|other_contractor)
 *   Транспорт              → cash/transport (если такси-компенсация)
 *   Прочее                 → cash/other
 *   СИЗ и спецодежда       → cash/supplies
 *
 * Запуск:
 *   DB_PASSWORD=… DB_NAME=asgard_crm_test node tests/insert_kao_azot_expenses.js [--apply]
 *   Без --apply: dry-run (только показывает что вставит, без записи).
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';

const { Pool } = require('pg');
const ExcelJS = require('exceljs');
const path = require('path');

const APPLY = process.argv.includes('--apply');
const WORK_ID = 11;
const SOURCE_TABLE = 'manual_journal_import';

const JOURNAL_XLSX = String.raw`C:\Users\Nikita-ASGARD\Downloads\КАО Азот Финотчёт СВОДНЫЙ на 04.06.2026.xlsx`;

const db = new Pool({
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});

const { insertWorkExpense } = require('../src/services/work-expense-writer');

/* ────────── Маппинг категорий журнала → canonical work_expenses ────────── */
const SKIP_CATEGORIES = new Set([
  'Выплаты бригаде',
  'Получено от самозанятого',
  'Пополнение через ReStaff',
  'Взнос личных средств',
  'Возврат личных средств',
]);

function mapCategory(journalCat, recipient, description) {
  const c = String(journalCat || '').trim();
  const r = String(recipient || '').toLowerCase();
  const d = String(description || '').toLowerCase();

  switch (c) {
    case 'ГСМ':
      return { category: 'cash', subcategory: 'gsm', payment_method: 'cash' };
    case 'Аренда жилья':
      return { category: 'cash', subcategory: 'accommodation', payment_method: 'cash' };
    case 'Аренда авто':
      return { category: 'cash', subcategory: 'transport', payment_method: 'cash' };
    case 'Расходные материалы':
      return { category: 'cash', subcategory: 'supplies', payment_method: 'cash' };
    case 'Питание бригады':
      return { category: 'cash', subcategory: 'food', payment_method: 'cash' };
    case 'Представительские':
      return { category: 'cash', subcategory: 'representational', payment_method: 'cash' };
    case 'Услуги':
      return { category: 'cash', subcategory: 'services', payment_method: 'cash' };
    case 'Услуги/Подрядчик': {
      let sub = 'other_contractor';
      if (r.includes('токар') || d.includes('токар')) sub = 'lathe';
      else if (r.includes('сварщ') || d.includes('сварн')) sub = 'welder';
      return { category: 'subcontract', subcategory: sub, payment_method: 'cash' };
    }
    case 'Токарные работы':
      return { category: 'subcontract', subcategory: 'lathe', payment_method: 'cash' };
    case 'Транспорт':
      return { category: 'cash', subcategory: 'transport', payment_method: 'cash' };
    case 'СИЗ и спецодежда':
      return { category: 'cash', subcategory: 'supplies', payment_method: 'cash' };
    case 'Связь и IT':
      return { category: 'cash', subcategory: 'services', payment_method: 'cash' };
    case 'Канцтовары':
    case 'Продукты и хозтовары':
    case 'Оборудование для быта':
    case 'Приборы и оборудование':
    case 'Инструмент и оснастка':
    case 'Стройматериалы':
    case 'Запчасти и ремонт':
    case 'Сантехника и фитинги':
      return { category: 'cash', subcategory: 'supplies', payment_method: 'cash' };
    case 'Печать и документы':
    case 'Страхование':
      return { category: 'cash', subcategory: 'services', payment_method: 'cash' };
    case 'Прочее':
      return { category: 'cash', subcategory: 'other', payment_method: 'cash' };
    default:
      return { category: 'other', subcategory: null, payment_method: 'cash' };
  }
}

function parseRussianDate(s) {
  if (!s) return null;
  if (s instanceof Date) return s.toISOString().slice(0, 10);
  // "DD.MM.YYYY"
  const m = String(s).match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return null;
}

async function main() {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(JOURNAL_XLSX);
  const ws = wb.getWorksheet('Журнал');
  if (!ws) { console.error('Нет листа «Журнал»'); process.exit(1); }
  // Конвертируем worksheet → массив массивов (как в XLSX.utils.sheet_to_json header:1)
  const rows = [];
  ws.eachRow({ includeEmpty: true }, (row) => {
    const arr = [];
    row.eachCell({ includeEmpty: true }, (cell) => {
      let v = cell.value;
      if (v && typeof v === 'object' && 'text' in v) v = v.text;
      if (v && typeof v === 'object' && 'result' in v) v = v.result;
      arr.push(v == null ? null : v);
    });
    rows.push(arr);
  });

  // Найти строку шапки — она содержит '№' и 'Категория'
  let hdrIdx = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] && rows[i][0] === '№') { hdrIdx = i; break; }
  }
  if (hdrIdx < 0) { console.error('Не нашёл шапку журнала'); process.exit(1); }
  const H = rows[hdrIdx];
  const col = (name) => H.indexOf(name);

  const I_NUM = col('№'), I_DATE = col('Дата'), I_TYPE = col('Тип'),
        I_AMOUNT = col('Сумма, ₽'), I_CAT = col('Категория'),
        I_RECIP = col('Получатель / Источник'), I_DESC = col('Описание'),
        I_METHOD = col('Способ оплаты'), I_CONF = col('Подтверждение');

  const data = rows.slice(hdrIdx + 1);
  const candidates = [];
  let total_journal = 0, skipped_brigade = 0, skipped_income = 0, skipped_internal = 0;

  for (const row of data) {
    if (!row || !row[I_NUM]) continue; // пропускаем пустые / заголовки дня
    const num = row[I_NUM];
    const type = row[I_TYPE];
    if (!type || type.includes('ПРИХОД')) { skipped_income++; continue; }

    const journalCat = row[I_CAT];
    if (!journalCat) continue;
    if (journalCat === 'Выплаты бригаде') { skipped_brigade++; continue; }
    if (journalCat === 'Возврат личных средств' || journalCat === 'Взнос личных средств') {
      skipped_internal++; continue;
    }
    if (SKIP_CATEGORIES.has(journalCat)) { skipped_internal++; continue; }

    // Внутренние «себе на CRM» / «возврат вложенных» не вносим как проектные расходы
    const recipText = String(row[I_RECIP] || '').toLowerCase();
    const descText  = String(row[I_DESC]  || '').toLowerCase();
    if (recipText.includes('андросов') &&
        (descText.includes('crm') || descText.includes('возврат') || descText.includes('вложен'))) {
      skipped_internal++; continue;
    }

    const amount = Math.abs(Number(row[I_AMOUNT]) || 0);
    if (amount <= 0) continue;

    const date = parseRussianDate(row[I_DATE]);
    const recipient = row[I_RECIP];
    const description = row[I_DESC];
    const method = row[I_METHOD];

    const mapped = mapCategory(journalCat, recipient, description);
    candidates.push({
      journal_num: num,
      journal_category: journalCat,
      date,
      amount,
      ...mapped,
      supplier: recipient || null,
      description: description || null,
      notes: method ? `Журнал #${num} · способ: ${method}` : `Журнал #${num}`,
      source_table: SOURCE_TABLE,
      source_key: `journal:${num}`,
    });
    total_journal += amount;
  }

  // Группировка для отчёта
  const groups = {};
  for (const c of candidates) {
    const key = `${c.category}/${c.subcategory || '-'}`;
    if (!groups[key]) groups[key] = { count: 0, total: 0 };
    groups[key].count++;
    groups[key].total += c.amount;
  }

  console.log(`\n=== Маппинг для work_id=${WORK_ID} (источник: журнал) ===`);
  console.log(`Кандидатов на вставку: ${candidates.length}, сумма: ${total_journal.toLocaleString('ru-RU')} ₽`);
  console.log(`SKIP: Выплаты бригаде — ${skipped_brigade}`);
  console.log(`SKIP: Приходы — ${skipped_income}`);
  console.log(`SKIP: Внутренние перемещения — ${skipped_internal}`);
  console.log();
  console.log('Разбивка по category/subcategory:');
  for (const k of Object.keys(groups).sort()) {
    const g = groups[k];
    console.log(`  ${k.padEnd(35)} ${String(g.count).padStart(4)}  ${g.total.toLocaleString('ru-RU').padStart(12)} ₽`);
  }

  // Существующие записи?
  const { rows: existing } = await db.query(
    `SELECT COUNT(*)::int c, COALESCE(SUM(amount),0)::numeric total
       FROM work_expenses
      WHERE work_id = $1 AND source_table = $2`,
    [WORK_ID, SOURCE_TABLE]
  );
  console.log(`\nУже импортировано ранее под source_table='${SOURCE_TABLE}': ${existing[0].c} записей, ${existing[0].total} ₽`);

  if (!APPLY) {
    console.log('\nDRY RUN — флаг --apply не указан. Записи в БД не вставлены.');
    await db.end();
    return;
  }

  // Вставка
  console.log('\n=== Применяю вставку через insertWorkExpense (upsert по source_key) ===');
  let okCount = 0, errCount = 0;
  for (const c of candidates) {
    try {
      await insertWorkExpense(db, {
        work_id: WORK_ID,
        category: c.category,
        subcategory: c.subcategory,
        amount: c.amount,
        date: c.date,
        supplier: c.supplier,
        description: c.description,
        notes: c.notes,
        payment_method: c.payment_method,
        source_table: c.source_table,
        source_key: c.source_key,
        status: 'confirmed',
      });
      okCount++;
    } catch (e) {
      errCount++;
      console.error(`  ✗ #${c.journal_num} ${c.journal_category}: ${e.message}`);
    }
  }
  console.log(`\nВставлено / обновлено: ${okCount}, ошибок: ${errCount}`);

  // Итог
  const { rows: after } = await db.query(
    `SELECT COUNT(*)::int c, COALESCE(SUM(amount),0)::numeric total
       FROM work_expenses
      WHERE work_id = $1 AND source_table = $2`,
    [WORK_ID, SOURCE_TABLE]
  );
  console.log(`После вставки: ${after[0].c} записей под source_table='${SOURCE_TABLE}', сумма ${after[0].total} ₽`);

  // Проверка 55% / НДС агрегата
  const { rows: agg } = await db.query(
    `SELECT category, COUNT(*)::int c, SUM(amount)::numeric total
       FROM work_expenses
      WHERE work_id = $1
      GROUP BY category
      ORDER BY total DESC`,
    [WORK_ID]
  );
  console.log('\nИтоговая разбивка work_expenses по category для work_id=11:');
  for (const a of agg) {
    console.log(`  ${a.category.padEnd(20)} ${String(a.c).padStart(4)}  ${a.total}`);
  }

  await db.end();
}

main().catch((e) => { console.error('FATAL:', e); process.exit(1); });
