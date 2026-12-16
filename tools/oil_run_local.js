/**
 * Локальный запуск приложения на клоне с секретом из .env.
 * Нужен для проверки серверной части игры (рейтинг, обменник) без прода.
 *
 *   node tools/oil_run_local.js [port]
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = process.argv[2] || '3101';

// .env → process.env (как это делает dotenv, но без зависимости от порядка)
const envText = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
for (const line of envText.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const eq = trimmed.indexOf('=');
  if (eq <= 0) continue;
  const key = trimmed.slice(0, eq).trim();
  const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
  if (!(key in process.env)) process.env[key] = value;
}

process.env.PORT = PORT;
process.env.DB_NAME = process.env.OIL_TEST_DB || 'asgard_crm_test';
process.env.NODE_ENV = 'development';

console.log(`[oil-run] PORT=${process.env.PORT} DB=${process.env.DB_NAME} JWT_SECRET len=${(process.env.JWT_SECRET || '').length}`);

require(path.join(ROOT, 'src', 'index.js'));
