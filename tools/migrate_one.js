'use strict';
/**
 * Применяет ОДНУ миграцию по имени файла и пишет запись в public.migrations.
 *
 * Почему не `npm run migrate`: журнал дырявый (325 записей нет), полный прогон
 * попытается накатить полсотни миграций и может уронить контур. Здесь — ровно
 * один файл, идемпотентно (CREATE TABLE IF NOT EXISTS внутри).
 *
 * Запуск: node tools/migrate_one.js V506__tender_doc_requests
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

const name = process.argv[2];
if (!name) {
  console.log('укажи имя миграции без .sql, например V506__tender_doc_requests');
  process.exit(1);
}

const root = path.resolve(__dirname, '..');
const file = path.join(root, 'migrations', name + '.sql');
if (!fs.existsSync(file)) {
  console.log('нет файла: ' + file);
  process.exit(1);
}

const sql = fs.readFileSync(file, 'utf8');
const { Client } = require('pg');

(async () => {
  const client = new Client({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'asgard_crm_dev'
  });
  await client.connect();
  console.log('БД: ' + (process.env.DB_NAME || 'asgard_crm_dev'));

  const already = await client.query(
    'SELECT 1 FROM public.migrations WHERE name = $1 LIMIT 1',
    [name]
  ).catch(() => ({ rows: [] }));

  try {
    await client.query('BEGIN');
    await client.query(sql);
    await client.query('COMMIT');
    console.log('применено: ' + name);
  } catch (e) {
    await client.query('ROLLBACK');
    console.log('ОШИБКА: ' + e.message);
    await client.end();
    process.exit(1);
  }

  if (!already.rows.length) {
    try {
      // Схема журнала V482: name + executed_at (+ checksum/источник опционально).
      await client.query(
        `INSERT INTO public.migrations (name, executed_at, source, note)
         VALUES ($1, NOW(), 'targeted', 'точечно через tools/migrate_one.js')
         ON CONFLICT (name) DO NOTHING`,
        [name]
      );
      console.log('запись в журнал: ' + name);
    } catch (e) {
      console.log('журнал не обновлён (' + e.message + ') — схема применена');
    }
  } else {
    console.log('в журнале уже была запись');
  }

  const check = await client.query("SELECT to_regclass('public.tender_doc_requests') AS t");
  console.log('таблица: ' + (check.rows[0].t || 'НЕТ'));
  await client.end();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
