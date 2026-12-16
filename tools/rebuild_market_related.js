'use strict';
/**
 * Пересчёт market_related_pairs (complementary + similar).
 *
 *   node tools/rebuild_market_related.js --db=asgard_crm_test
 *   node tools/rebuild_market_related.js --db=asgard_crm --min-support=3
 */
require('dotenv').config();
const { Client } = require('pg');
const { rebuildMarketRelated } = require('../src/services/market-related');

const args = process.argv.slice(2);
const DB = (args.find((a) => a.startsWith('--db=')) || `--db=${process.env.DB_NAME || 'asgard_crm_test'}`).split('=')[1];
const minSupport = Number((args.find((a) => a.startsWith('--min-support=')) || '--min-support=3').split('=')[1]) || 3;

(async () => {
  const db = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: DB,
  });
  // совместимость с сервисом: db.query
  await db.connect();
  const stats = await rebuildMarketRelated(db, { minSupport });
  console.log(JSON.stringify({ db: DB, ...stats }, null, 2));
  await db.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
