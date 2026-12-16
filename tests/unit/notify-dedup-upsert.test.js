'use strict';
/**
 * D-544 — OverdueCron: ON CONFLICT должен матчить ЧАСТИЧНЫЙ уникальный индекс.
 *
 * Класс дефекта: индекс `notifications_dedup_key_uniq` создан с предикатом
 *   WHERE dedup_key IS NOT NULL AND dedup_key <> ''
 * Postgres матчит такой индекс при ON CONFLICT только если в самом ON CONFLICT
 * указан тот же предикат. Без предиката — ошибка 42P10
 * «there is no unique or exclusion constraint matching the ON CONFLICT specification»,
 * уведомление не создаётся (на проде: notified=0 за 48ч, 12.12.2026).
 *
 * Тест — рантайм на КЛОНЕ: проверяем, что вставка с новым ON CONFLICT проходит
 * и дедуплицирует, а со старым синтаксисом падает. Транзакция + ROLLBACK.
 *
 * Запуск: DB_NAME=asgard_crm_test node tests/unit/notify-dedup-upsert.test.js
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

const INS_NEW = `INSERT INTO notifications (user_id, type, title, message, link, is_read, created_at, dedup_key)
  VALUES ($1, 'payment', $2, $3, $4, false, NOW(), $5)
  ON CONFLICT (dedup_key) WHERE (dedup_key IS NOT NULL AND dedup_key <> '') DO NOTHING
  RETURNING id`;
const INS_OLD = `INSERT INTO notifications (user_id, type, title, message, link, is_read, created_at, dedup_key)
  VALUES ($1, 'payment', $2, $3, $4, false, NOW(), $5)
  ON CONFLICT (dedup_key) DO NOTHING
  RETURNING id`;

(async () => {
  const c = await pool.connect();
  const key = `d544-test:${Date.now()}`;
  try {
    await c.query('BEGIN');
    const { rows: u } = await c.query('SELECT id FROM users ORDER BY id LIMIT 1');
    assert.ok(u.length, 'нужен хотя бы один пользователь в клоне');
    const uid = u[0].id;

    // 1) Старый синтаксис (как было) — обязан УПАСТЬ с 42P10.
    // SAVEPOINT обязателен: ошибка 42P10 аборчивает транзакцию, и без отката
    // к точке сохранения следующие запросы падают с «current transaction is
    // aborted» (проверено).
    let oldErr = null;
    await c.query('SAVEPOINT sp_old');
    try {
      await c.query(INS_OLD, [uid, 't', 'm', '/#/x', key + ':old']);
    } catch (e) { oldErr = e; }
    await c.query('ROLLBACK TO SAVEPOINT sp_old');
    assert.ok(oldErr, 'старый ON CONFLICT должен падать — иначе дефект не воспроизводится');
    assert.strictEqual(oldErr.code, '42P10', `ожидали 42P10, было ${oldErr.code}: ${oldErr.message}`);
    console.log('  OK 1: старый ON CONFLICT → 42P10 (дефект воспроизведён)');

    // 2) Новый синтаксис — проходит и создаёт уведомление.
    const a = await c.query(INS_NEW, [uid, 't', 'm', '/#/x', key]);
    assert.strictEqual(a.rowCount, 1, 'первая вставка должна создать уведомление');
    console.log('  OK 2: новый ON CONFLICT → уведомление создано (rowCount=1)');

    // 3) Повтор с тем же dedup_key — дедуплицирует (rowCount=0), дубля нет.
    const b = await c.query(INS_NEW, [uid, 't', 'm', '/#/x', key]);
    assert.strictEqual(b.rowCount, 0, 'повтор должен дедуплицироваться');
    const { rows: cnt } = await c.query('SELECT COUNT(*)::int n FROM notifications WHERE dedup_key = $1', [key]);
    assert.strictEqual(cnt[0].n, 1, 'в БД должна быть ровно 1 запись');
    console.log('  OK 3: повтор → дедуп (0 вставок, 1 запись в БД)');

    await c.query('ROLLBACK');
    console.log('overdue-notify-upsert: 3/3 PASS (клон не изменён)');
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
