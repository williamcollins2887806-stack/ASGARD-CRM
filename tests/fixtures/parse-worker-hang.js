'use strict';
/**
 * Тестовый воркер для негативного контроля parse-pool (D-536).
 * ОПЕРАЦИИ:
 *   echo   — немедленный ответ (happy path);
 *   hang   — БЕСКОНЕЧНЫЙ синхронный цикл (имитация зависшего SheetJS);
 *   slow   — задержка перед ответом (проверка таймаута).
 */
const { parentPort } = require('worker_threads');

parentPort.on('message', async (msg) => {
  const { id, op, payload } = msg;
  try {
    if (op === 'echo') {
      parentPort.postMessage({ id, ok: true, result: { echo: payload.value } });
      return;
    }
    if (op === 'hang') {
      // Синхронный бесконечный цикл: setTimeout не спасёт — поток занят.
      let x = 0;
      // eslint-disable-next-line no-constant-condition
      while (true) { x += 1; } // намеренно зависаем
    }
    if (op === 'slow') {
      await new Promise((r) => setTimeout(r, payload.ms || 5000));
      parentPort.postMessage({ id, ok: true, result: { done: true } });
      return;
    }
    if (op === 'boom') {
      // Крах занятого воркера (аварийное завершение потока).
      process.exit(1);
    }
    if (op === 'slowboom') {
      // Сначала «поработали», потом упали — имитация краха НА ЗАНЯТОМ воркере.
      await new Promise((r) => setTimeout(r, payload.ms || 200));
      process.exit(1);
    }
    parentPort.postMessage({ id, ok: false, error: 'unknown op ' + op });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String(e && e.message) });
  }
});
