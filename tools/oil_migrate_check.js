/**
 * Применение миграции ASGARD OIL на клоне БД и проверка схемы.
 *   node tools/oil_migrate_check.js           — применить V532
 *   node tools/oil_migrate_check.js --down    — откатить
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
const DB = process.env.OIL_TEST_DB || 'asgard_crm_test';

function loadEnv() {
  try {
    return Object.fromEntries(
      fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)
        .filter((l) => l && !l.trim().startsWith('#') && l.includes('='))
        .map((l) => {
          const i = l.indexOf('=');
          return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
        }),
    );
  } catch { return {}; }
}

async function main() {
  const down = process.argv.includes('--down');
  const env = loadEnv();
  const pool = new Pool({
    host: env.DB_HOST || 'localhost',
    port: Number(env.DB_PORT) || 5432,
    database: DB,
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD || '123456789',
  });

  const file = down ? 'V532__oil_game_down.sql' : 'V532__oil_game.sql';
  const sql = fs.readFileSync(path.join(ROOT, 'migrations', file), 'utf8');

  try {
    await pool.query(sql);
    console.log(`OK applied ${file}`);

    const t = await pool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'oil_game%' ORDER BY 1`,
    );
    console.log('tables:', t.rows.map((r) => r.table_name).join(', ') || '(none)');

    const views = await pool.query(
      `SELECT table_name FROM information_schema.views
        WHERE table_schema = 'public' AND table_name LIKE 'oil_game%'`,
    );
    console.log('views:', views.rows.map((r) => r.table_name).join(', ') || '(none)');

    if (!down) {
      const v = await pool.query('SELECT * FROM oil_game_leaderboard LIMIT 0');
      console.log('leaderboard columns:', v.fields.length);
      const rates = await pool.query(
        'SELECT in_per_field, out_per_field, daily_in_cap, daily_out_cap, min_tenure_days FROM oil_game_exchange_rates',
      );
      console.log('rates:', JSON.stringify(rates.rows[0]));
      const cols = await pool.query(
        `SELECT column_name, data_type FROM information_schema.columns
          WHERE table_name = 'oil_game_players' ORDER BY ordinal_position`,
      );
      console.log('players columns:', cols.rows.map((r) => r.column_name).join(', '));
    }
  } catch (e) {
    console.error('FAIL', e.message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

main();
