/**
 * Database Service - PostgreSQL Connection Pool
 * ═══════════════════════════════════════════════════════════════════════════
 * SECURITY: Требуется DB_PASSWORD (CRIT-5)
 */

const { Pool, types } = require('pg');

// FIX: Prevent timezone drift for DATE columns (OID 1082).
// Problem: pg parses DATE "2026-04-30" → new Date(2026,3,30) local midnight
// → JSON.stringify → "2026-04-29T21:00:00.000Z" → frontend extracts "2026-04-29" = -1 day.
// Solution: return as ISO string anchored at NOON UTC. This way:
//   - new Date("2026-03-28T12:00:00.000Z").getDate() === 28 in any TZ UTC-11..+11
//   - toLocaleDateString() shows correct day everywhere
//   - String comparisons still work (ISO format)
//   - .slice(0,10) still extracts the literal date "2026-03-28"
//   - <input type="date"> needs .slice(0,10) to populate correctly (HTML spec)
types.setTypeParser(1082, val => val ? val + 'T12:00:00.000Z' : val); // OID 1082 = DATE

// SECURITY: Проверка обязательных переменных окружения (CRIT-5)
if (!process.env.DB_PASSWORD) {
  console.error('FATAL: DB_PASSWORD environment variable is required');
  process.exit(1);
}

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'asgard_crm',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD, // SECURITY: Без fallback (CRIT-5)
  // Прод-инцидент 14.10.2026 11:30: тяжёлые /api/data/*?limit=10000 (4-8 c)
  // выжирали пул из 20 соединений → 7 запросов подряд упали с
  // «timeout exceeded when trying to connect» / «Connection terminated» (500).
  // max_connections прода = 100, реально занято 5 — запас есть.
  max: parseInt(process.env.DB_POOL_MAX || '35', 10),
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: parseInt(process.env.DB_CONNECT_TIMEOUT_MS || '5000', 10),
  // Второй эшелон защиты: ни один одиночный запрос не держит соединение вечно.
  statement_timeout: parseInt(process.env.DB_STATEMENT_TIMEOUT_MS || '30000', 10),
  query_timeout: parseInt(process.env.DB_QUERY_TIMEOUT_MS || '32000', 10),
});

pool.on('error', (err) => {
  console.error('Unexpected database error:', err);
});

/**
 * D-541: ждать готовности БД с ретраями вместо одиночной проверки.
 *
 * После ребута хоста/гипервизора (инцидент 06.12.2026, перезагрузка 03:05 MSK)
 * PostgreSQL-кластер поднимается ПОЗЖЕ приложения. Старт делал один
 * `SELECT NOW()`; если он не укладывался в connectionTimeoutMillis (5с), start()
 * бросал исключение → `process.exit(1)` → systemd `Restart=always` + `RestartSec=10`
 * → сервис молотился в crash-loop, и на КАЖДОМ старте воркеры
 * (thing-pipeline / JobQueue / TenderOCR / EscalationChecker) писали пачку
 * `Connection terminated due to connection timeout` — ровно то, что прилетело
 * в «Воронью почту».
 *
 * Здесь не выходим из процесса, пока БД не поднялась: до 90с проб с шагом 2с.
 * По истечении — бросаем последнюю ошибку (start() сам решает, что делать).
 */
async function waitForDatabase(opts = {}) {
  const attempts = Number(opts.attempts) || 45;      // 45 × 2с = 90с
  const delayMs = Number(opts.delayMs) || 2000;
  const log = opts.log || console;
  // Инъекция для юнит-тестов: по умолчанию — реальный пул.
  const probe = typeof opts.probe === 'function' ? opts.probe : () => pool.query('SELECT 1');
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      await probe();
      if (i > 1) log.info?.(`[startup] БД готова на попытке ${i}/${attempts}`);
      return true;
    } catch (err) {
      lastErr = err;
      log.warn?.(`[startup] БД недоступна (попытка ${i}/${attempts}): ${err.message}`);
      if (i < attempts) await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr || new Error('database not ready');
}

// ─────────────────────────────────────────────────────────────────────────────
// Query Helper
// ─────────────────────────────────────────────────────────────────────────────
async function query(text, params) {
  const start = Date.now();
  const res = await pool.query(text, params);
  const duration = Date.now() - start;
  
  if (process.env.NODE_ENV !== 'production') {
    console.log('Query:', { text: text.substring(0, 100), duration: `${duration}ms`, rows: res.rowCount });
  }
  
  return res;
}

// ─────────────────────────────────────────────────────────────────────────────
// Transaction Helper
// ─────────────────────────────────────────────────────────────────────────────
async function transaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CRUD Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Find one record by ID
 */
async function findById(table, id) {
  const res = await query(`SELECT * FROM ${table} WHERE id = $1`, [id]);
  return res.rows[0] || null;
}

// SECURITY B5: Validate column names to prevent SQL injection
const VALID_COLUMN = /^[a-z_][a-z0-9_]*$/i;
function validateColumn(key) {
  if (!VALID_COLUMN.test(key) || key.length > 64) {
    throw new Error(`Invalid column name: ${key}`);
  }
}

/**
 * Find all records with optional filters
 */
async function findAll(table, { where = {}, orderBy = 'id DESC', limit, offset } = {}) {
  const conditions = [];
  const values = [];
  let idx = 1;

  for (const [key, value] of Object.entries(where)) {
    if (value !== undefined && value !== null) {
      validateColumn(key);
      conditions.push(`${key} = $${idx}`);
      values.push(value);
      idx++;
    }
  }

  let sql = `SELECT * FROM ${table}`;
  if (conditions.length) {
    sql += ` WHERE ${conditions.join(' AND ')}`;
  }
  sql += ` ORDER BY ${orderBy}`;
  
  if (limit) {
    sql += ` LIMIT $${idx}`;
    values.push(limit);
    idx++;
  }
  if (offset) {
    sql += ` OFFSET $${idx}`;
    values.push(offset);
  }

  const res = await query(sql, values);
  return res.rows;
}

/**
 * Insert a new record
 */
async function insert(table, data) {
  const keys = Object.keys(data);
  keys.forEach(validateColumn);
  const values = Object.values(data);
  const placeholders = keys.map((_, i) => `$${i + 1}`);

  const sql = `
    INSERT INTO ${table} (${keys.join(', ')})
    VALUES (${placeholders.join(', ')})
    RETURNING *
  `;

  const res = await query(sql, values);
  return res.rows[0];
}

/**
 * Update a record by ID
 */
async function update(table, id, data) {
  const keys = Object.keys(data);
  keys.forEach(validateColumn);
  const values = Object.values(data);
  const setClause = keys.map((key, i) => `${key} = $${i + 1}`).join(', ');

  const sql = `
    UPDATE ${table}
    SET ${setClause}, updated_at = NOW()
    WHERE id = $${keys.length + 1}
    RETURNING *
  `;

  const res = await query(sql, [...values, id]);
  return res.rows[0];
}

/**
 * Delete a record by ID
 */
async function remove(table, id) {
  const res = await query(`DELETE FROM ${table} WHERE id = $1 RETURNING *`, [id]);
  return res.rows[0];
}

/**
 * Count records
 */
async function count(table, where = {}) {
  const conditions = [];
  const values = [];
  let idx = 1;

  for (const [key, value] of Object.entries(where)) {
    if (value !== undefined && value !== null) {
      conditions.push(`${key} = $${idx}`);
      values.push(value);
      idx++;
    }
  }

  let sql = `SELECT COUNT(*) FROM ${table}`;
  if (conditions.length) {
    sql += ` WHERE ${conditions.join(' AND ')}`;
  }

  const res = await query(sql, values);
  return parseInt(res.rows[0].count, 10);
}

// ─────────────────────────────────────────────────────────────────────────────
// Export
// ─────────────────────────────────────────────────────────────────────────────
module.exports = {
  pool,
  query,
  transaction,
  findById,
  findAll,
  insert,
  update,
  remove,
  count,
  // 26.11.2026: `db.connect()` вызывался в 9 местах (удаление письма ОБС,
  // партии счетов, пропуска МЛСП, сделки field, авто-договоры), но метода в
  // модуле НЕ было — прод отвечал 500 «db.connect is not a function».
  //
  // Так выглядела жалоба «не могу удалить приложенное письмо»: DELETE
  // /doc-registry/:id/obs-letter падал на первой строке транзакции.
  // Возвращаем клиента пула — вызывающий код сам делает BEGIN/COMMIT и
  // обязан вернуть его через `client.release()` (это уже написано в finally).
  connect: () => pool.connect(),
  // D-541: ожидание готовности БД на старте (ребут хоста → PG поднимается позже).
  waitForDatabase,
  end: () => pool.end()
};
