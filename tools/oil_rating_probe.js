/**
 * Проверка серверной части игры на локальном стенде: рейтинг и игроки.
 *   node tools/oil_rating_probe.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const ROOT = path.resolve(__dirname, '..');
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

(async () => {
  const env = loadEnv();
  const pool = new Pool({
    host: env.DB_HOST || 'localhost',
    port: Number(env.DB_PORT) || 5432,
    database: process.env.OIL_TEST_DB || 'asgard_crm_test',
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD || '123456789',
  });

  const tables = await pool.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema='public' AND table_name LIKE 'oil_game%' ORDER BY 1`,
  );
  console.log('таблиц oil_game:', tables.rows.length);
  for (const t of tables.rows) console.log('  -', t.table_name);

  try {
    const players = await pool.query('SELECT count(*)::int AS n FROM oil_game_players');
    console.log('игроков в таблице:', players.rows[0].n);
    const lb = await pool.query('SELECT count(*)::int AS n FROM oil_game_leaderboard');
    console.log('строк в рейтинге (view):', lb.rows[0].n);
    const shown = await pool.query('SELECT count(*)::int AS n FROM oil_game_leaderboard WHERE hidden = false');
    console.log('видимых в рейтинге:', shown.rows[0].n);
  } catch (e) {
    console.log('рейтинг недоступен:', e.message);
  }

  await pool.end();
})();
