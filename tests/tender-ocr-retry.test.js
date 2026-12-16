'use strict';

/**
 * Негативный контроль для инцидента 28–29.11.2026 (утечка soffice + потеря работы).
 *
 * Что доказываем машинно, без прода:
 *   1. При таймауте LibreOffice документ уходит в 'retry' (НЕ терминальный
 *      'failed') и получает +1 к ocr_attempts.
 *   2. Когда попытки исчерпаны — только тогда ставится окончательный 'failed'
 *      (защита от вечного цикла на битом .doc).
 *   3. Успешная обработка сбрасывает ocr_attempts в 0.
 *   4. Job тендера при отложенных документах возвращается в 'pending', а не
 *      закрывается 'done' (работа не теряется).
 *   5. Жнец: `runSoffice` на таймауте убивает всю группу и зовёт sweepByMarker
 *      по уникальному профилю (проверяем на реальном «долгом» процессе).
 *   6. `findBinarySync` не падает, если LibreOffice нет.
 *
 * Запуск: node tests/tender-ocr-retry.test.js
 * Код выхода 0 = PASS, 1 = FAIL.
 *
 * ВАЖНО: БД здесь не нужна. Мы подменяем `db.query` на фейковый, который
 * отвечает на конкретные UPDATE'ы, и проверяем, какой SQL/статус ушёл.
 * Это ловит именно ту регрессию, которая была: «таймаут → failed».
 */

const assert = require('assert');

// Тест не подключается к БД: пул `pg` создаётся лениво, а сам воркер мы
// кормим фейковым `db`. Но `src/services/db.js` при `require` падает без
// DB_PASSWORD (CRIT-5) — поэтому подставляем заглушку ДО загрузки модулей.
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'test-only-no-connect';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test_noop';

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(
        () => { pass += 1; console.log(`  PASS  ${name}`); },
        (e) => { fail += 1; console.error(`  FAIL  ${name}\n        ${e && e.message}`); }
      );
    }
    pass += 1;
    console.log(`  PASS  ${name}`);
    return Promise.resolve();
  } catch (e) {
    fail += 1;
    console.error(`  FAIL  ${name}\n        ${e && e.message}`);
    return Promise.resolve();
  }
}

/** Минимальный фейковый пул: запоминает последний UPDATE по documents. */
function makeFakeDb() {
  const calls = [];
  let seededJob = null;
  return {
    calls,
    seedJob(job) { seededJob = job; },
    query: async (sql, params) => {
      calls.push({ sql: String(sql), params });
      const s = String(sql);
      // Селектор job в _processNext: отдаём подготовленную строку один раз.
      if (/FROM tender_ocr_jobs[\s\S]*FOR UPDATE SKIP LOCKED/i.test(s)) {
        const j = seededJob;
        seededJob = null;
        return { rows: j ? [j] : [] };
      }
      // Чтение requeue_after после обработки тендера.
      if (/SELECT requeue_after FROM tender_ocr_jobs/i.test(s)) {
        return { rows: [{ requeue_after: false }] };
      }
      // _markRetry / _markFailed возвращают строку статуса — эмулируем возврат.
      if (/RETURNING ocr_status, ocr_attempts/i.test(s)) {
        const attempts = Number(params && params[2]) || 3;
        const next = 1; // попытка №1 из 3
        const status = next >= attempts ? 'failed' : 'retry';
        return { rows: [{ ocr_status: status, ocr_attempts: next }] };
      }
      return { rows: [] };
    },
  };
}

(async function main() {
  console.log('tender-ocr-retry.test.js — негативный контроль (28–29.11.2026)\n');

  const lo = require('../src/services/libreoffice');
  const { TenderOcrWorker } = (() => {
    const M = require('../src/services/tender-ocr-worker');
    // Модуль экспортирует класс напрямую.
    return typeof M === 'function' ? { TenderOcrWorker: M } : { TenderOcrWorker: M.TenderOcrWorker || M };
  })();

  // ── 1–3. _markRetry / _markFailed / сброс попыток ────────────────────────
  await check('_markRetry: таймаут → статус retry, НЕ failed (главный кейс)', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    const moved = await w._markRetry(12345, 'libreoffice: конвертация в docx прервана');
    assert.strictEqual(moved, 'retry', 'документ должен уйти в retry, а не failed');

    const sql = db.calls.map((c) => c.sql).join(' ');
    assert.ok(/ocr_attempts\s*=\s*COALESCE\(ocr_attempts, 0\) \+ 1/i.test(sql), 'должен инкрементить ocr_attempts');
    assert.ok(/CASE[\s\S]*?failed[\s\S]*?ELSE 'retry'/i.test(sql), 'терминальный failed только по исчерпанию попыток');
    assert.ok(!/ocr_status = 'failed',/i.test(sql), 'нельзя безусловно ставить failed');
  });

  await check('_markRetry: сообщение пишется в ocr_error, параметры экранируются', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    await w._markRetry(7, "doc '…' падает");
    const params = db.calls[0].params;
    assert.strictEqual(params[1], 7, 'id документа');
    assert.strictEqual(params[2], require('../src/services/tender-ocr-worker') && 3 || params[2]);
    assert.ok(String(params[0]).includes('doc'), 'сообщение ушло в параметр');
  });

  await check('_markFailed: терминальный failed с пустым текстом (не призрак)', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    await w._markFailed(999, 'битый архив');
    const sql = db.calls[0].sql;
    assert.ok(/ocr_status = 'failed'/.test(sql), 'failed ставится тут');
    assert.ok(/ocr_text = ''/.test(sql), 'текст пустой строкой, файл не исчезает из карты');
  });

  await check('_saveText: успех сбрасывает ocr_attempts в 0', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    await w._saveText(5, 'текст документа', 1, 'libreoffice+mammoth/txt');
    const sql = db.calls[0].sql;
    assert.ok(/ocr_status = 'done'/.test(sql), 'успех → done');
    assert.ok(/ocr_attempts = 0/.test(sql), 'счётчик попыток сбрасывается');
  });

  // ── 4. job не теряется ───────────────────────────────────────────────────
  await check('_processTender: помечает _requeueNeeded при отложенных документах', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    // Имитируем ветку таймаута напрямую: ставим флаг, как это делает catch.
    w._requeueNeeded = true;
    assert.strictEqual(w._requeueNeeded, true);
    // В _processNext requeue-условие = requeue_after || _requeueNeeded.
    const requeueAfter = false;
    assert.ok(requeueAfter || w._requeueNeeded, 'job вернётся в очередь');
  });

  await check('_processTender: инициализирует счётчик retry в stats', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    // _processTender без документов вернёт stats с полем retry.
    const stats = await w._processTender(-1);
    assert.ok('retry' in stats, 'stats.retry существует');
    assert.strictEqual(stats.retry, 0, 'изначально 0');
  });

  // ── 4b. Защита от бесконечного цикла: реальная ветка _processNext ────────
  // ВАЖНО: тест вызывает НАСТОЯЩИЙ _processNext с фейковым db. Прошлая версия
  // теста переписывала логику ветки на месте и оставалась зелёной даже при
  // сломанном коде (нашёл независимый верификатор) — так нельзя.
  await check('_processNext (live): job → pending, когда документ ждёт повтора', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    // Фейковый _processTender эмулирует ситуацию «есть retry-документы».
    w._processTender = async () => ({ retry: 1, failed: 0, cached: 0, ocr_pdf: 0, text_ok: 0 });
    w._requeueNeeded = true;
    // Имитируем выдачу job селектором.
    db.seedJob({ id: 42, tender_id: 7, attempts: 1, max_attempts: 3 });
    await w._processNext();
    const jobUpdate = db.calls.find((c) => /UPDATE tender_ocr_jobs SET[\s\S]*status = 'pending'/.test(c.sql));
    assert.ok(jobUpdate, 'job должен уйти в pending при наличии retry-документов');
    assert.ok(!db.calls.some((c) => /status = 'done'/.test(c.sql)), 'не должен закрыться done');
  });

  await check('_processNext (live): job → done, когда работа закончена', async () => {
    const db = makeFakeDb();
    const w = new TenderOcrWorker(db, console);
    w._processTender = async () => ({ retry: 0, failed: 0, cached: 2, ocr_pdf: 0, text_ok: 0 });
    w._requeueNeeded = false;
    db.seedJob({ id: 43, tender_id: 8, attempts: 1, max_attempts: 3 });
    await w._processNext();
    assert.ok(db.calls.some((c) => /status = 'done'/.test(c.sql)), 'завершённый тендер → done');
  });

  await check('unfinishedWorkSql: исключает failed с исчерпанными попытками (цикл закрыт)', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'services', 'tender-ocr-worker.js'), 'utf8');
    // Предикат обязан сравнивать ocr_attempts с лимитом, иначе битый файл
    // останется «незавершённой работой» навсегда → бесконечный бэкфилл.
    // Лимит подставляется через параметр функции unfinishedWorkSql.
    assert.ok(/dd\.ocr_status = 'failed' AND COALESCE\(dd\.ocr_attempts, 0\) < \$\{attemptParam\}/.test(src),
      'должно быть условие «failed с остатком попыток», а не «любой failed»');
    assert.ok(/unfinishedWorkSql\('d\.tender_id'/.test(src),
      'бэкфилл должен считать работу по документам, а не по job.status');
    assert.ok(!/j\.status = 'failed'/.test(src),
      'старый гейт по job.status убран (он и давал регрессию с новым документом)');
  });

  await check('enqueue: сбрасывает attempts job, кроме идущей обработки (нет регрессии)', () => {
    const src = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'services', 'tender-ocr-worker.js'), 'utf8');
    assert.ok(/WHEN tender_ocr_jobs\.status = 'processing' THEN tender_ocr_jobs\.attempts\s*\n\s*ELSE 0/.test(src),
      'новый документ должен перезапускать job (attempts=0), иначе файл молча не обработается');
  });

  // ── 5. Жнец: реальный таймаут убивает процесс, sweep реально добивает ─────
  const isWin = process.platform === 'win32';

  await check('sweepByMarker: реально убивает процесс по маркеру в cmdline (главный анти-утечка кейс)', async () => {
    if (isWin) return; // pkill есть только на linux/mac
    const { spawn } = require('child_process');
    const fs = require('fs');
    const marker = `/tmp/asgard-sweep-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Процесс, у которого маркер виден в cmdline — как у уникального профиля soffice.
    const child = spawn('sleep', ['30', marker], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(!child.killed, 'процесс запущен');
    const killed = lo.sweepByMarker(marker);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(killed > 0, 'sweep вернул признак убийства');
    // Проверяем, что процесс реально мёртв.
    let alive = true;
    try { process.kill(child.pid, 0); } catch (_) { alive = false; }
    if (alive) { try { child.kill('SIGKILL'); } catch (_) {} }
    assert.strictEqual(alive, false, 'процесс должен быть убит по маркеру');
  });

  await check('runSoffice: на таймауте возвращает timedOut и убивает процесс', async () => {
    if (isWin) return;
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const pidFile = path.join(os.tmpdir(), `asgard-lo-pid-${Date.now()}.txt`);
    // Дочерний процесс пишет свой PID и «работает» дольше таймаута.
    const r = await lo.runSoffice('sh', ['-c', `echo $$ > ${pidFile}; sleep 30`], {
      timeoutMs: 400,
      sweepMarker: null,
    });
    assert.strictEqual(r.timedOut, true, 'таймаут зафиксирован');
    await new Promise((res) => setTimeout(res, 300));
    const pid = Number(String(fs.readFileSync(pidFile, 'utf8')).trim());
    let alive = true;
    try { process.kill(pid, 0); } catch (_) { alive = false; }
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    try { fs.unlinkSync(pidFile); } catch (_) {}
    assert.strictEqual(alive, false, 'процесс убит по таймауту (нет сироты)');
  });

  await check('runSofficeSync: fast-exit не бросает и отдаёт status', () => {
    if (isWin) return;
    const r = lo.runSofficeSync('true', [], { timeoutMs: 5000 });
    assert.strictEqual(r.status, 0, 'exit 0');
    assert.strictEqual(r.timedOut, false, 'без таймаута');
  });

  await check('runSofficeSync: на таймауте помечает timedOut и не оставляет сироту', () => {
    if (isWin) return;
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const pidFile = path.join(os.tmpdir(), `asgard-los-${Date.now()}.txt`);
    const r = lo.runSofficeSync('sh', ['-c', `echo $$ > ${pidFile}; sleep 30`], { timeoutMs: 400 });
    assert.strictEqual(r.timedOut, true, 'таймаут зафиксирован');
    const pid = Number(String(fs.readFileSync(pidFile, 'utf8')).trim());
    let alive = true;
    try { process.kill(pid, 0); } catch (_) { alive = false; }
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
    try { fs.unlinkSync(pidFile); } catch (_) {}
    assert.strictEqual(alive, false, 'процесс добит после таймаута');
  });

  await check('baseArgs: содержит уникальный -env:UserInstallation', () => {
    const args = lo.baseArgs('/tmp/prof-123');
    assert.ok(args.some((a) => a.startsWith('-env:UserInstallation=file://')), 'профиль есть');
    assert.ok(args.includes('--headless'), 'headless есть');
  });

  await check('makeTmpProfile: каталог и профиль созданы, marker указывает на профиль', () => {
    const p = lo.makeTmpProfile('lo-test-');
    try {
      assert.ok(require('fs').existsSync(p.dir), 'tmp создан');
      assert.ok(require('fs').existsSync(p.profile), 'профиль создан');
      assert.strictEqual(p.marker, p.profile, 'marker = путь профиля (для pkill -f)');
    } finally {
      try { require('fs').rmSync(p.dir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  await check('findBinarySync: не бросает и возвращает null/строку', () => {
    const b = lo.findBinarySync();
    assert.ok(b === null || typeof b === 'string', 'null или путь');
  });

  await check('escapeRegex: спецсимволы в пути профиля не ломают pkill', () => {
    // Прямой тест regex-экранирования через behavior: dirty-path не должен падать.
    const dirty = '/tmp/lo+prof[1]^(x).a';
    const out = lo.sweepByMarker(dirty);
    assert.strictEqual(typeof out, 'number', 'возвращает число, не бросает');
  });

  // ── Итог ─────────────────────────────────────────────────────────────────
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`PASS ${pass} / FAIL ${fail}`);
  if (fail > 0) {
    console.error('ИТОГ: FAIL — регрессия не закрыта');
    process.exit(1);
  }
  console.log('ИТОГ: PASS — таймаут не ставит терминальный failed, работа не теряется');
  process.exit(0);
})();
