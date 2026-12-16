#!/usr/bin/env node
'use strict';
/**
 * D-543 runtime-тест на КЛОНЕ: рипер зависших 'processing' в telephony_jobs.
 *
 * Проверяем саму SQL-логику JobQueue._reclaimStuck на клоне asgard_crm_test:
 *   1. job старше 30 мин и попытки не исчерпаны  → 'retry'
 *   2. job старше 30 мин и попытки ИСЧЕРПАНЫ     → 'failed'
 *   3. свежий 'processing' (< 30 мин)            → не трогаем
 *   4. 'pending'/'done'                          → не трогаем
 *
 * Все вставки — в транзакции с ROLLBACK. Клон не портится.
 * Запуск: DB_NAME=asgard_crm_test node tests/unit/jobqueue-reclaim.test.js
 */
const assert = require('assert');
const { Pool } = require('pg');

const pool = new Pool({
  host: process.env.DB_HOST || '127.0.0.1',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'asgard_crm_test',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
});

const JobQueue = require('../../src/services/job-queue');

(async () => {
  const c = await pool.connect();
  const q = new JobQueue({ query: (...a) => c.query(...a) }, { info() {}, error() {} });
  try {
    await c.query('BEGIN');

    // Колонки telephony_jobs — фиксируем через information_schema (клон = прод-схема)
    const cols = await c.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name='telephony_jobs'"
    );
    const names = cols.rows.map((r) => r.column_name);
    for (const need of ['job_type', 'call_id', 'status', 'attempts', 'max_attempts', 'started_at', 'scheduled_at']) {
      assert.ok(names.includes(need), `в telephony_jobs нет колонки ${need}`);
    }

    const mk = async (status, attempts, maxAttempts, startedInterval) => {
      const { rows } = await c.query(
        `INSERT INTO telephony_jobs (job_type, call_id, status, attempts, max_attempts, scheduled_at, started_at)
         VALUES ('transcribe', NULL, $1, $2, $3, NOW(), ${startedInterval})
         RETURNING id, status, attempts, max_attempts`,
        [status, attempts, maxAttempts]
      );
      return rows[0];
    };

    const stuckRetry = await mk('processing', 1, 3, "NOW() - INTERVAL '2 hours'");
    const stuckDead = await mk('processing', 3, 3, "NOW() - INTERVAL '29 days'");
    const fresh = await mk('processing', 1, 3, "NOW() - INTERVAL '5 minutes'");
    const pending = await mk('pending', 0, 3, 'NOW()');
    const done = await mk('done', 1, 3, "NOW() - INTERVAL '2 days'");

    const reclaimed = await q._reclaimStuck();
    assert.ok(reclaimed >= 2, `должно вернуться >=2 заданий, вернулось ${reclaimed}`);

    const after = async (id) => (await c.query('SELECT status FROM telephony_jobs WHERE id=$1', [id])).rows[0].status;

    assert.strictEqual(await after(stuckRetry.id), 'retry', 'stuck+attempts<max → retry');
    console.log('  OK 1: завис 2ч, попытки не исчерпаны → retry');

    assert.strictEqual(await after(stuckDead.id), 'failed', 'stuck+attempts=max → failed');
    console.log('  OK 2: завис 29 дней, попытки исчерпаны → failed (не зациклится)');

    assert.strictEqual(await after(fresh.id), 'processing', 'свежий processing НЕ трогаем');
    console.log('  OK 3: свежий processing (5 мин) → не тронут');

    assert.strictEqual(await after(pending.id), 'pending', 'pending НЕ трогаем');
    assert.strictEqual(await after(done.id), 'done', 'done НЕ трогаем');
    console.log('  OK 4: pending/done → не тронуты');

    await c.query('ROLLBACK');
    console.log('jobqueue-reclaim: 4/4 PASS (клон не изменён)');
    process.exit(0);
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    console.error('FAIL:', e.message);
    process.exit(1);
  } finally {
    c.release();
    await pool.end().catch(() => {});
  }
})();
