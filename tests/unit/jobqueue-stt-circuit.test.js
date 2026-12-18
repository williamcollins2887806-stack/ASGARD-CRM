#!/usr/bin/env node
'use strict';
/**
 * D-578: классификация STT/402 и circuit breaker в JobQueue (без БД).
 * Запуск: node tests/unit/jobqueue-stt-circuit.test.js
 */
const assert = require('assert');
const JobQueue = require('../../src/services/job-queue');

const q = new JobQueue({ query: async () => ({ rows: [] }) }, {
  info() {},
  warn() {},
  error() {},
});

let pass = 0;
function ok(cond, msg) {
  assert.ok(cond, msg);
  pass += 1;
  console.log('  OK', pass + ':', msg);
}

// 1) 402 / funds — infra (не считаем), длинный delay
{
  const err = { code: 'insufficient_funds', message: '402 Payment Required', status: 402 };
  ok(q._isFundsError(err) === true, '402 → funds');
  ok(q._isSttDeadError(err) === true, '402 → stt dead');
  ok(q._shouldCountAttempt(err) === false, 'funds не жжёт attempts');
  const d = q._retryDelaySeconds({ attempts: 0 }, err);
  ok(d >= 900, `funds delay >=900с, got ${d}`);
}

// 2) whisper failed — считаем попытку + circuit
{
  const err = new Error('whisper failed: command not found');
  ok(q._isSttDeadError(err) === true, 'whisper failed → stt dead');
  ok(q._shouldCountAttempt(err) === true, 'whisper failed жжёт attempts');
  q._openSttCircuit(err, 60_000);
  ok(q._sttCircuitUntil > Date.now(), 'circuit open');
}

// 3) provider_error больше НЕ infra (баг шторма 12.12)
{
  const err = { code: 'provider_error', message: 'upstream blew up' };
  ok(q._shouldCountAttempt(err) === true, 'provider_error считается');
}

// 4) сеть — infra
{
  const err = new Error('Connection terminated due to connection timeout');
  ok(q._shouldCountAttempt(err) === false, 'connection timeout — infra');
}

// 5) потолок возраста
{
  ok(q._infraMaxAgeHours({ code: 'insufficient_funds' }) === 6, 'funds max age 6h');
  ok(q._infraMaxAgeHours({ message: 'ECONNRESET' }) === 24, 'network max age 24h');
}

console.log(`jobqueue-stt-circuit: ${pass}/${pass} PASS`);
process.exit(0);
