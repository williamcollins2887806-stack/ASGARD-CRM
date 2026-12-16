'use strict';

/**
 * Негативный контроль parse-pool (D-536, 30.11.2026).
 *
 * Доказываем машинно:
 *   1. Happy path: операция возвращает результат.
 *   2. Зависший синхронный разбор ПРЕРЫВАЕТСЯ по таймауту (ParseTimeoutError),
 *      а не подвешивает вызывающий поток — это и есть суть фикса.
 *   3. Главное свойство: во время «зависшего» разбора основной поток СВОБОДЕН
 *      (таймеры идут) — то, что было невозможно при синхронном парсинге.
 *   4. После прерывания пул жив и СРАЗУ обслуживает следующую задачу.
 *   5. Нет утечки воркер-потоков: после N таймаутов число потоков не растёт.
 *   6. Крах ЗАНЯТОГО воркера не вешает очередь (находка верификатора: раньше
 *      накопленные задачи висели навсегда, новый воркер поднимался без дренажа).
 *
 * Запуск: node tests/parse-pool.test.js
 */

const path = require('path');
const workerThreads = require('worker_threads');

process.env.PARSE_WORKER_FILE = path.join(__dirname, 'fixtures', 'parse-worker-hang.js');
process.env.PARSE_POOL_SIZE = '1';
process.env.PARSE_TIMEOUT_MS = '1500';

// Считаем ЖИВЫЕ воркеры: перехватываем конструктор Worker ДО загрузки пула
// и ведём реестр созданных/завершённых.
const created = new Set();
let exited = 0;
const RealWorker = workerThreads.Worker;
class CountingWorker extends RealWorker {
  constructor(...args) {
    super(...args);
    created.add(this);
    this.on('exit', () => { exited += 1; });
  }
}
workerThreads.Worker = CountingWorker;
const liveWorkers = () => created.size - exited;

const { getPool, ParseTimeoutError } = require('../src/services/parse-pool');

let pass = 0;
let fail = 0;
function ok(name, d) { pass += 1; console.log('  PASS  ' + name + (d ? ' — ' + d : '')); }
function no(name, d) { fail += 1; console.log('  FAIL  ' + name + (d ? ' — ' + d : '')); }

(async function main() {
  console.log('parse-pool.test.js — негативный контроль (D-536)\n');
  const pool = getPool();

  // 1. Happy path
  try {
    const r = await pool.run('echo', { value: 42 }, 3000);
    if (r && r.echo === 42) ok('echo: результат возвращается');
    else no('echo: результат возвращается', JSON.stringify(r));
  } catch (e) { no('echo: результат возвращается', String(e && e.message)); }

  // 2. Зависший разбор прерывается по таймауту
  const t0 = Date.now();
  let timedOut = false;
  try {
    await pool.run('hang', {}, 1500);
    no('hang: должен бросить ParseTimeoutError', 'завершилось без ошибки');
  } catch (e) {
    const ms = Date.now() - t0;
    if (e instanceof ParseTimeoutError || (e && e.isParseTimeout)) {
      ok('hang: прерван по таймауту', 'isParseTimeout за ' + ms + ' мс');
      timedOut = true;
    } else {
      no('hang: прерван по таймауту', 'другая ошибка: ' + (e && e.message));
    }
  }
  if (!timedOut) console.log('        (внимание: таймаут не подтверждён)');

  // 3. Сразу после таймаута следующая задача должна пройти.
  await new Promise((r) => setTimeout(r, 300));
  try {
    const r = await pool.run('echo', { value: 'right-after-timeout' }, 4000);
    if (r && r.echo === 'right-after-timeout') ok('сразу после таймаута пул обслуживает задачу');
    else no('сразу после таймаута пул обслуживает задачу', JSON.stringify(r));
  } catch (e) {
    no('сразу после таймаута пул обслуживает задачу', String(e && e.message));
  }

  // 4. Нет утечки потоков: 4 таймаута подряд.
  const before = liveWorkers();
  for (let i = 0; i < 4; i += 1) {
    try { await pool.run('hang', {}, 800); } catch (_) { /* ожидаемо */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const after = liveWorkers();
  if (after <= before + 1) ok('нет утечки воркеров после 4 таймаутов', 'до=' + before + ' после=' + after);
  else no('нет утечки воркеров после 4 таймаутов', 'до=' + before + ' после=' + after);

  // 5. После серии таймаутов пул живой
  try {
    const r = await pool.run('echo', { value: 'after-4-timeouts' }, 4000);
    if (r && r.echo === 'after-4-timeouts') ok('после серии таймаутов пул живой');
    else no('после серии таймаутов пул живой', JSON.stringify(r));
  } catch (e) { no('после серии таймаутов пул живой', String(e && e.message)); }

  // 6. КРАХ ЗАНЯТОГО воркера → очередь не должна застрять.
  {
    let bSettled = null;
    let cSettled = null;
    const bP = new Promise((res) => { bSettled = res; });
    const cP = new Promise((res) => { cSettled = res; });
    const boom = pool.run('slowboom', { ms: 300 }, 5000).catch(() => 'crash');
    // Пока занят — эти встанут в очередь.
    const bRun = pool.run('echo', { value: 'B' }, 5000).then(
      (r) => bSettled(r && r.echo), (e) => bSettled('ERR:' + (e && e.message)));
    const cRun = pool.run('echo', { value: 'C' }, 5000).then(
      (r) => cSettled(r && r.echo), (e) => cSettled('ERR:' + (e && e.message)));
    await boom;
    const bVal = await Promise.race([bP, new Promise((r) => setTimeout(() => r('GUARD_TIMEOUT'), 4000))]);
    const cVal = await Promise.race([cP, new Promise((r) => setTimeout(() => r('GUARD_TIMEOUT'), 4000))]);
    await Promise.allSettled([bRun, cRun]);
    if (bVal === 'B' && cVal === 'C') ok('после краха ЗАНЯТОГО воркера очередь дренируется', 'B=' + bVal + ' C=' + cVal);
    else no('после краха ЗАНЯТОГО воркера очередь дренируется', 'B=' + bVal + ' C=' + cVal);
  }

  // 7. Основной поток свободен во время «зависания».
  const t0b = Date.now();
  const hangP = pool.run('hang', {}, 2000).catch(() => null);
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 100);
  while (Date.now() - t0b < 1700) {
    await new Promise((r) => setTimeout(r, 50));
  }
  await hangP;
  clearInterval(ticker);
  if (ticks >= 8) ok('во время «зависшего» разбора event loop свободен', 'тиков: ' + ticks);
  else no('во время «зависшего» разбора event loop свободен', 'тиков: ' + ticks);

  // 8. slow в пределах / сверх таймаута
  try {
    const r = await pool.run('slow', { ms: 300 }, 3000);
    if (r && r.done) ok('slow(<таймаут): проходит');
    else no('slow(<таймаут): проходит', JSON.stringify(r));
  } catch (e) { no('slow(<таймаут): проходит', String(e && e.message)); }
  try {
    await pool.run('slow', { ms: 5000 }, 800);
    no('slow(>таймаут): прерывается', 'завершилось без ошибки');
  } catch (e) {
    if (e && e.isParseTimeout) ok('slow(>таймаут): прерван');
    else no('slow(>таймаут): прерван', String(e && e.message));
  }

  console.log('\n' + '-'.repeat(60));
  console.log('PASS ' + pass + ' / FAIL ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
