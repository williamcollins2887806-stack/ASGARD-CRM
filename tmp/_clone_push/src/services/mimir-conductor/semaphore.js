/**
 * ASGARD CRM — Mimir Conductor: in-process семафоры
 * ═══════════════════════════════════════════════════════════════════════════
 *   1. AI_SEMAPHORE — max 3 одновременных AI-вызова (консервативный лимит RouterAI).
 *   2. RUN_SEMAPHORE — max 1 Conductor-loop одновременно (FIFO).
 *
 * ── Приоритеты (15.12.2026) ───────────────────────────────────────────────
 * Логи прода: паспорт на 39 страниц разбирался 15 и 18 минут, а чат в это
 * время стоял. Причина — OCR занимал ВСЕ три слота `AI_SEMAPHORE` (16
 * воркеров в очередь), и ответ РП ждал, пока освободится слот.
 *
 * Теперь очередь двухуровневая: interactive (чат, модалки РП) получает слот
 * раньше фоновых (OCR, массовые прогоны). Один слот из трёх всегда
 * резервируется под интерактив — фоновые его не занимают.
 */
'use strict';

class Semaphore {
  constructor(name, max, opts) {
    this.name = name;
    this.max = max;
    /** Сколько слотов фон не имеет права занимать (резерв под интерактив). */
    this.reserveInteractive = Math.max(0, Number(opts && opts.reserveInteractive) || 0);
    this.active = 0;
    this.queue = [];       // [{ priority, resolve }]
  }

  /** Свободен ли слот с учётом резерва для фона. */
  _hasRoom(priority) {
    if (this.active < this.max) return true;
    void priority;
    return false;
  }

  /**
   * Захватить слот.
   * @param {'interactive'|'background'} [priority]
   */
  async acquire(priority) {
    const prio = priority === 'background' ? 'background' : 'interactive';
    // Фон не должен занять последний слот, зарезервированный под чат.
    const limitForMe = prio === 'background'
      ? Math.max(1, this.max - this.reserveInteractive)
      : this.max;

    if (this.active < limitForMe) {
      this.active++;
      return;
    }
    await new Promise((resolve) => this.queue.push({ prio, limitForMe, resolve }));
    this.active++;
  }

  release() {
    this.active = Math.max(0, this.active - 1);
    // Первым берём interactive: фон подождёт, человек — нет.
    let pick = -1;
    for (let i = 0; i < this.queue.length; i += 1) {
      const w = this.queue[i];
      if (w.prio === 'interactive' && this.active < w.limitForMe) { pick = i; break; }
    }
    if (pick < 0) {
      for (let i = 0; i < this.queue.length; i += 1) {
        const w = this.queue[i];
        if (this.active < w.limitForMe) { pick = i; break; }
      }
    }
    if (pick >= 0) {
      const next = this.queue.splice(pick, 1)[0];
      next.resolve();
    }
  }

  async run(fn, priority) {
    await this.acquire(priority);
    try { return await fn(); }
    finally { this.release(); }
  }
  status() {
    return {
      name: this.name,
      max: this.max,
      active: this.active,
      queued: this.queue.length,
      queuedInteractive: this.queue.filter((w) => w.prio === 'interactive').length
    };
  }
}

// Один слот из трёх держим под интерактив: OCR (фон) до него не достаёт.
const AI_SEMAPHORE = new Semaphore('ai_concurrent_streams', 3, { reserveInteractive: 1 });

module.exports = { Semaphore, AI_SEMAPHORE };
