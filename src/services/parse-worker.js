'use strict';

/**
 * ASGARD CRM — исполнитель тяжёлого разбора в worker_threads.
 *
 * ── Зачем (инцидент 29–30.11.2026, D-534/D-536) ──────────────────────────────
 * Разбор документов (SheetJS `XLSX.read`, ExcelJS, excel-structure, mammoth)
 * синхронный и выполняется в том же потоке, что HTTP-сервер Fastify. Пока он
 * идёт, event loop стоит: сервис не отвечает ни на новые запросы, ни на уже
 * открытые (замер: локальный HTTP с самого сервера — таймаут 10 с при живом
 * процессе; accept-queue порта 3000 — 400). Один «плохой» .xlsx (тендеры
 * #2195, #2227) вешал всю CRM.
 *
 * Этот файл — точка входа воркер-потока. Он умеет ровно одно: выполнить
 * именованную операцию над буфером и вернуть результат. Поскольку это
 * ОТДЕЛЬНЫЙ поток, `worker.terminate()` (см. parse-pool.js) может прервать
 * зависший разбор — чего нельзя сделать с синхронным кодом в основном потоке.
 *
 * Реестр операций — ниже. Добавить новую: дописать функцию в OPS.
 */

const { parentPort } = require('worker_threads');

/**
 * structured clone передаёт Buffer как Uint8Array. Парсеры ждут именно Buffer
 * (`.toString('utf8')`, `fs.writeFileSync`), поэтому восстанавливаем тип.
 */
function reviveBuffers(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  if (payload instanceof Uint8Array && !Buffer.isBuffer(payload)) {
    return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  if (Array.isArray(payload)) return payload.map(reviveBuffers);
  const out = {};
  for (const k of Object.keys(payload)) out[k] = reviveBuffers(payload[k]);
  return out;
}

const OPS = {
  /** Текст из документа тендера (tkp-parser). Главный путь OCR-воркера. */
  extractTextOnly: (p) => require('./tkp-parser').extractTextOnly(p),

  /** Полный разбор КП тендера (tkp-parser). */
  parseTkpBuffer: (p) => require('./tkp-parser').parseTkpBuffer(p),

  /** Счёт позиций по сетке xlsx/xls/docx (table-row-count). */
  countPositionsFromBuffer: (p) => require('./table-row-count').countPositionsFromBuffer(p),
};

parentPort.on('message', async (msg) => {
  const id = msg && msg.id;
  const op = msg && msg.op;
  try {
    const fn = OPS[op];
    if (!fn) throw new Error('parse-worker: неизвестная операция ' + op);
    const result = await fn(reviveBuffers(msg.payload));
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    parentPort.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
});
