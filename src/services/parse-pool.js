'use strict';

/**
 * ASGARD CRM — пул воркер-потоков для тяжёлого разбора документов.
 *
 * ── Зачем (D-534/D-536, 29–30.11.2026) ───────────────────────────────────────
 * Синхронный разбор (SheetJS/ExcelJS/mammoth) блокирует event loop Fastify:
 * один «плохой» .xlsx вешал весь сайт (замеры: HTTP-таймаут, accept-queue 400).
 *
 * Пул решает две задачи:
 *   1. Разбор идёт в отдельном потоке — HTTP-сервер продолжает отвечать.
 *   2. На превышении таймаута поток ЖЁСТКО прерывается (`worker.terminate()`) —
 *      то, что невозможно с синхронным кодом в основном потоке. `setTimeout`
 *      не сработал бы: пока синхронный код держит поток, таймеры не бегут.
 *
 * Политика: один воркер, если не задано иначе (`PARSE_POOL_SIZE`). Очередь
 * ограничена (`PARSE_MAX_QUEUE`), порядок — LIFO: при заторе свежие задачи
 * важнее отставших, а лишние отклоняются сразу (документ уйдёт в retry).
 */

const path = require('path');
const { Worker } = require('worker_threads');

const WORKER_FILE = path.resolve(
  process.env.PARSE_WORKER_FILE || path.join(__dirname, 'parse-worker.js')
);
const POOL_SIZE = Math.max(1, parseInt(process.env.PARSE_POOL_SIZE || '1', 10));
const DEFAULT_TIMEOUT_MS = Math.max(5000, parseInt(process.env.PARSE_TIMEOUT_MS || '120000', 10));
// Потолок очереди: payload-ы (буферы файлов) весят мегабайты. Без границы
// при заторе они копятся в памяти без предела (находка верификатора).
const MAX_QUEUE = Math.max(1, parseInt(process.env.PARSE_MAX_QUEUE || '50', 10));

/** Ошибка, означающая «разбор не уложился в таймаут» — вызывающий уводит в retry. */
class ParseTimeoutError extends Error {
  constructor(op, ms) {
    super(`разбор не уложился в ${Math.round(ms / 1000)} с (${op})`);
    this.name = 'ParseTimeoutError';
    this.isParseTimeout = true;
  }
}

/**
 * Один воркер-поток. Обработчики привязаны к КОНКРЕТНОМУ воркеру, поэтому
 * выход старого потока после `terminate()` не поднимает лишний (находка
 * независимого верификатора, 30.11.2026: иначе +1 живой поток за каждый
 * таймаут, а следующая задача падала с «exit 1»).
 */
class Slot {
  constructor() {
    this.worker = null;
    this.busy = false;
    this.seq = 0;
    this.jobs = new Map(); // id -> { resolve, reject, timer }
    this.onReady = null;   // колбэк пула: «воркер поднят — можно дренировать очередь»
    this._spawn();
  }

  /** @returns {boolean} жив ли текущий воркер и готов ли принимать задачи */
  ready() {
    return !!this.worker && !this.busy;
  }

  _spawn() {
    const w = new Worker(WORKER_FILE);
    this.worker = w;
    // Сообщаем пулу: слот снова может брать задачи. Без этого после краха
    // ЗАНЯТОГО воркера очередь оставалась недренированной навсегда
    // (находка независимого верификатора, 30.11.2026): `_respawn` обнулял
    // `worker`, поздний `_drain` не находил слот, а новый воркер поднимался
    // без единого вызова `_drain`.
    if (this.onReady) { try { this.onReady(); } catch (_) { /* */ } }

    w.on('message', (m) => {
      // Слушаем только СВОЙ воркер. Сообщения от уже отброшенного — игнор.
      if (this.worker !== w) return;
      const job = this.jobs.get(m.id);
      if (!job) return;
      this.jobs.delete(m.id);
      clearTimeout(job.timer);
      if (m.ok) job.resolve(m.result);
      else job.reject(new Error(m.error || 'parse-worker error'));
    });

    w.on('error', (err) => {
      if (this.worker !== w) return;
      this._failAll(err);
      this._respawn(w);
    });

    w.on('exit', (code) => {
      // Выход ПОСЛЕ terminate: это норма, воркер уже заменён — ничего не делаем.
      if (this.worker !== w) return;
      if (code !== 0) {
        this._failAll(new Error('parse-worker завершился с кодом ' + code));
        this._respawn(w);
      }
    });
  }

  /** Отклонить все задачи этого воркера (их никто больше не обслужит). */
  _failAll(err) {
    for (const job of this.jobs.values()) {
      clearTimeout(job.timer);
      job.reject(err);
    }
    this.jobs.clear();
    this.busy = false;
  }

  /**
   * Заменить упавший воркер новым. Ждём фактического выхода старого, чтобы
   * не держать два живых потока и не гонять задачи в мёртвый.
   */
  _respawn(old) {
    if (this.worker !== old && this.worker !== null) return;
    this.worker = null;
    const done = () => { if (!this.worker) this._spawn(); };
    try {
      const p = old.terminate();
      if (p && typeof p.then === 'function') p.then(done, done);
      else done();
    } catch (_) { done(); }
  }

  /**
   * Выполнить операцию. На таймауте — жёсткий `terminate()` и `ParseTimeoutError`.
   * @returns {Promise<any>}
   */
  run(op, payload, timeoutMs) {
    const w = this.worker;
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const job = this.jobs.get(id);
        if (!job) return;
        this.jobs.delete(id);
        job.reject(new ParseTimeoutError(op, timeoutMs));
        // Жёстко прерываем именно СВОЙ воркер (он может крутиться вечно).
        try { w.terminate(); } catch (_) {}
        this.worker = null;
        this.busy = false;
        this._spawn();
      }, timeoutMs);

      this.jobs.set(id, { resolve, reject, timer });
      try {
        w.postMessage({ id, op, payload });
      } catch (e) {
        clearTimeout(timer);
        this.jobs.delete(id);
        reject(e);
      }
    });
  }
}

class ParsePool {
  constructor() {
    this.slots = [];
    this.queue = []; // LIFO: свежие задачи важнее отставших
    for (let i = 0; i < POOL_SIZE; i += 1) {
      const slot = new Slot();
      // Слот сообщает, когда его воркер готов (в т.ч. ПОСЛЕ пересоздания) —
      // тогда дренируем очередь. Без этого крах занятого воркера навсегда
      // оставлял накопленные задачи необработанными (находка верификатора).
      slot.onReady = () => this._drain();
      this.slots.push(slot);
    }
  }

  _idle() {
    return this.slots.find((s) => s.ready());
  }

  /**
   * Выполнить операцию в пуле. Гарантирует: не блокирует вызывающий поток,
   * не висит дольше `timeoutMs`.
   *
   * @param {string} op — операция из реестра parse-worker.js
   * @param {object} payload — данные для операции (Buffers, строки)
   * @param {number} [timeoutMs]
   */
  run(op, payload, timeoutMs = DEFAULT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const slot = this._idle();
      if (slot) {
        this._exec(slot, op, payload, timeoutMs, resolve, reject);
        return;
      }
      // Граница очереди (находка верификатора): без неё при заторе payload-ы
      // (мегабайты буферов) копятся в памяти без предела. Отказываем сразу —
      // вызывающий уводит документ в retry, файл не теряется.
      if (this.queue.length >= MAX_QUEUE) {
        reject(new Error(`parse-pool: очередь переполнена (${MAX_QUEUE}) — повторите позже`));
        return;
      }
      this.queue.push({ op, payload, timeoutMs, resolve, reject });
    });
  }

  _exec(slot, op, payload, timeoutMs, resolve, reject) {
    slot.busy = true;
    slot.run(op, payload, timeoutMs).then(
      (r) => { slot.busy = false; resolve(r); this._drain(); },
      (e) => { slot.busy = false; reject(e); this._drain(); }
    );
  }

  _drain() {
    const slot = this._idle();
    if (!slot || !this.queue.length) return;
    const next = this.queue.pop(); // LIFO
    this._exec(slot, next.op, next.payload, next.timeoutMs, next.resolve, next.reject);
  }
}

let _pool = null;
function getPool() {
  if (!_pool) _pool = new ParsePool();
  return _pool;
}

module.exports = { getPool, ParseTimeoutError, DEFAULT_TIMEOUT_MS };
