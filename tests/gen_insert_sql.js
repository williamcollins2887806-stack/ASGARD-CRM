/**
 * Сгенерировать SQL INSERT для 97 новых строк, чтобы залить через psql на прод.
 * Источник: /tmp/new_inserts.json (получено dedupe_kao_azot.js).
 */
const fs = require('fs');
const path = require('path');

const NEW = JSON.parse(fs.readFileSync('C:/Users/Nikita-ASGARD/Downloads/new_inserts.json', 'utf8'));
const OUT = 'C:/Users/Nikita-ASGARD/Downloads/insert_kao_azot.sql';

const WORK_ID = 11;
const SOURCE_TABLE = 'manual_journal_import';

function mapCategory(journalCat, recipient, description) {
  const c = String(journalCat || '').trim();
  const r = String(recipient || '').toLowerCase();
  const d = String(description || '').toLowerCase();
  switch (c) {
    case 'ГСМ':                  return ['cash', 'gsm'];
    case 'Аренда жилья':         return ['cash', 'accommodation'];
    case 'Аренда авто':          return ['cash', 'transport'];
    case 'Расходные материалы':  return ['cash', 'supplies'];
    case 'Питание бригады':      return ['cash', 'food'];
    case 'Представительские':    return ['cash', 'representational'];
    case 'Услуги':               return ['cash', 'services'];
    case 'Услуги/Подрядчик': {
      let sub = 'other_contractor';
      if (r.includes('токар') || d.includes('токар')) sub = 'lathe';
      else if (r.includes('сварщ') || d.includes('сварн')) sub = 'welder';
      return ['subcontract', sub];
    }
    case 'Токарные работы':      return ['subcontract', 'lathe'];
    case 'Транспорт':            return ['cash', 'transport'];
    case 'СИЗ и спецодежда':     return ['cash', 'supplies'];
    case 'Связь и IT':           return ['cash', 'services'];
    case 'Канцтовары':
    case 'Продукты и хозтовары':
    case 'Оборудование для быта':
    case 'Приборы и оборудование':
    case 'Инструмент и оснастка':
    case 'Стройматериалы':
    case 'Запчасти и ремонт':
    case 'Сантехника и фитинги': return ['cash', 'supplies'];
    case 'Печать и документы':
    case 'Страхование':          return ['cash', 'services'];
    case 'Прочее':               return ['cash', 'other'];
    default:                     return ['other', null];
  }
}

function esc(s) {
  if (s == null) return 'NULL';
  return `'${String(s).replace(/'/g, "''").substring(0, 500)}'`;
}

const lines = [
  '-- 97 новых расходов КАО Азот (work_id=11) — после dedup с уже имеющимися в CRM',
  '-- source_table=manual_journal_import (защита от повторного запуска через ON CONFLICT-like логику)',
  'BEGIN;',
  '',
];

for (const n of NEW) {
  const [cat, sub] = mapCategory(n.category, n.recipient, n.description);
  lines.push(
    `INSERT INTO work_expenses (work_id, category, subcategory, amount, date, supplier, description, notes, payment_method, source_table, source_key, status, created_at, updated_at)`,
    ` VALUES (${WORK_ID}, ${esc(cat)}, ${sub ? esc(sub) : 'NULL'}, ${n.amount.toFixed(2)}, ${esc(n.date)}, ${esc(n.recipient)}, ${esc(n.description)}, ${esc('Журнал #' + n.num)}, 'cash', '${SOURCE_TABLE}', ${esc('journal:' + n.num)}, 'confirmed', NOW(), NOW())`,
    ` ON CONFLICT DO NOTHING;`,
    ''
  );
}

lines.push('COMMIT;');
lines.push('');
lines.push(`-- Проверка:`);
lines.push(`-- SELECT source_table, category, COUNT(*), SUM(amount)::numeric FROM work_expenses WHERE work_id=${WORK_ID} GROUP BY source_table, category ORDER BY 4 DESC NULLS LAST;`);

fs.writeFileSync(OUT, lines.join('\n'), 'utf8');
console.log(`Записано ${NEW.length} INSERT'ов в ${OUT}`);
console.log(`Размер: ${(fs.statSync(OUT).size / 1024).toFixed(1)} KB`);
