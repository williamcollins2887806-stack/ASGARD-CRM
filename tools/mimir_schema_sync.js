'use strict';
/**
 * Синхронизация схемы Мимира с БД.
 *
 * Зачем (этап 0п, 23.11.2026): кэш схемы живёт час. Добавили таблицу
 * миграцией — модель час видит старую схему. Хук в миграциях сбрасывает
 * кэш автоматически, но если таблицу создали вручную через psql (или
 * хук не сработал), этот скрипт — ручная кнопка.
 *
 * Использование:
 *   node tools/mimir_schema_sync.js           — показать дифф, ничего не менять
 *   node tools/mimir_schema_sync.js --apply   — сбросить кэш + обновить снимок
 *   node tools/mimir_schema_sync.js --check   — только дифф, exit 1 если есть изменения
 *
 * Изменения печатаются явно: «+3 таблицы», «+12 колонок», «-1 таблица».
 */
const path = require('path');
const APP = path.resolve(__dirname, '..');
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const { Client } = require(APP + '/node_modules/pg');

const APPLY = process.argv.includes('--apply');
const CHECK = process.argv.includes('--check');

(async () => {
  const db = new Client({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm'
  });
  await db.connect();

  const schema = require(APP + '/src/services/mimir-schema');

  console.log('=== снимок схемы ===');
  const res = await schema.snapshotSchema(db);
  console.log('   таблиц всего: ' + res.table_count);

  const ch = res.changed || {};
  const added = ch.added_tables || [];
  const removed = ch.removed_tables || [];
  const cols = ch.added_columns || [];

  if (res.is_first) {
    console.log('   первый снимок — сравнивать не с чем');
  } else if (!added.length && !removed.length && !cols.length) {
    console.log('   изменений нет');
  } else {
    console.log('');
    if (added.length) console.log('   +' + added.length + ' таблиц: ' + added.slice(0, 20).join(', '));
    if (removed.length) console.log('   -' + removed.length + ' таблиц: ' + removed.slice(0, 20).join(', '));
    if (cols.length) {
      console.log('   +' + cols.length + ' наборов колонок:');
      for (const c of cols.slice(0, 20)) console.log('      ' + c);
    }
  }

  if (APPLY) {
    schema.invalidateSchemaCache();
    console.log('');
    console.log('=== кэш схемы сброшен, снимок сохранён ===');
  } else {
    console.log('');
    console.log('(ничего не менял — для сброса кэша и сохранения снимка: --apply)');
  }

  await db.end();

  if (CHECK && (added.length || removed.length || cols.length)) {
    process.exit(1);
  }
})().catch((e) => { console.error('ОШИБКА: ' + e.message); process.exit(2); });
