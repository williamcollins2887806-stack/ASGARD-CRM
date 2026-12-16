'use strict';
/**
 * D-541 — старт не должен падать, пока БД ещё поднимается.
 *
 * Класс дефекта: ребут хоста/гипервизора (06.12.2026, 03:05 MSK) → PG-кластер
 * стартует позже приложения. Старый старт делал ОДИН `SELECT NOW()`; запрос не
 * укладывался в connectionTimeoutMillis (5с) → process.exit(1) → systemd
 * Restart=always → crash-loop, и на каждом старте воркеры сыпали
 * `Connection terminated` в «Воронью почту».
 *
 * Здесь проверяем именно поведение waitForDatabase: он ДОЛЖЕН переживать
 * недоступную БД и возвращаться, как только соединение появилось.
 */
const assert = require('assert');

// env-setup ставит DB_PASSWORD/JWT_SECRET до импорта db.js (иначе модуль выходит).
require('../helpers/env-setup');

// db.js на импорте требует DB_PASSWORD и создаёт Pool — переменные ставит env-setup.
const db = require('../../src/services/db');

// Тихо, чтобы негативный контроль не засорял вывод.
const silent = { info() {}, warn() {}, error() {} };

async function testRecoversAfterFailures() {
  let calls = 0;
  // Первые три попытки — «БД ещё не поднялась», затем успех.
  const probe = async () => {
    calls++;
    if (calls < 4) throw new Error('Connection terminated due to connection timeout');
  };
  const t0 = Date.now();
  const ok = await db.waitForDatabase({ attempts: 10, delayMs: 20, log: silent, probe });
  const elapsed = Date.now() - t0;

  assert.strictEqual(ok, true, 'должен дождаться готовности БД');
  assert.strictEqual(calls, 4, `ожидали 4 попытки, было ${calls}`);
  assert.ok(elapsed >= 60, 'должен выждать задержку между попытками (3 × 20мс)');
  console.log(`  OK recover: готовность на попытке ${calls} за ${elapsed}мс`);
}

async function testThrowsWhenNeverReady() {
  let calls = 0;
  const probe = async () => { calls++; throw new Error('ECONNREFUSED'); };
  await assert.rejects(
    () => db.waitForDatabase({ attempts: 3, delayMs: 5, log: silent, probe }),
    /ECONNREFUSED/,
    'по исчерпании попыток обязан бросить последнюю ошибку'
  );
  assert.strictEqual(calls, 3, `ожидали ровно 3 попытки, было ${calls}`);
  console.log(`  OK fail-fast: ${calls} попытки и ошибка наружу (не вечная петля)`);
}

async function testImmediateSuccessDoesNotDelay() {
  let calls = 0;
  const probe = async () => { calls++; };
  const t0 = Date.now();
  const ok = await db.waitForDatabase({ attempts: 5, delayMs: 50, log: silent, probe });
  const elapsed = Date.now() - t0;

  assert.strictEqual(ok, true);
  assert.strictEqual(calls, 1, 'при живой БД — ровно один запрос, без ожиданий');
  assert.ok(elapsed < 40, `не должен вводить задержку на успехе (было ${elapsed}мс)`);
  console.log(`  OK fast-path: 1 проба за ${elapsed}мс, задержки нет`);
}

(async () => {
  console.log('D-541 waitForDatabase:');
  await testRecoversAfterFailures();
  await testThrowsWhenNeverReady();
  await testImmediateSuccessDoesNotDelay();
  console.log('db-wait-readiness: 3/3 PASS');
  process.exit(0);
})().catch((e) => {
  console.error('FAIL:', e.message);
  process.exit(1);
});
