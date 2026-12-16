'use strict';
/**
 * Дым по схеме V515 на asgard_crm_test.
 */
require('dotenv').config();
const assert = require('assert');
const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.APPLY_DB || 'asgard_crm_test',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || 'password',
});

async function main() {
  const mig = await pool.query(`SELECT 1 FROM migrations WHERE name = 'V515__viking_shift_game'`);
  assert.ok(mig.rowCount === 1, 'V515 in journal');

  const tables = await pool.query(`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema='public' AND table_name LIKE 'game_%'
    ORDER BY 1`);
  const names = tables.rows.map((r) => r.table_name);
  for (const t of [
    'game_players', 'game_sessions', 'game_days', 'game_ranks',
    'game_sites', 'game_jobs_catalog', 'game_runs_daily', 'game_shop',
  ]) {
    assert.ok(names.includes(t), `missing ${t}`);
  }

  const ranks = await pool.query('SELECT COUNT(*)::int AS n FROM game_ranks');
  assert.equal(ranks.rows[0].n, 10);
  const weld = await pool.query(`SELECT active FROM game_jobs_catalog WHERE job_key='weld'`);
  assert.equal(weld.rows[0].active, true);

  console.log('db-smoke.test.js OK', { tables: names.length });
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
