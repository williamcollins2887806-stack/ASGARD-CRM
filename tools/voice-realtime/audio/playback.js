'use strict';
/**
 * Воспроизведение исходящего аудио в AudioSocket (8 кГц PCM16, кадры 20 мс = 320 байт).
 *   - абсолютное расписание nextAt += 20 с catch-up;
 *   - backpressure: sock.write()===false → пауза до drain;
 *   - переполнение очереди (>300 мс) → дроп целых кадров;
 *   - word-boundary fade: остановка на межсловном провале (RMS < порога >= 40 мс),
 *     спад 40–60 мс до нуля, остаток отбрасывается;
 *   - метрика first_frame_ms от первого реального sock.write.
 */

const FRAME_BYTES = 320; // 20 мс * 8000 Гц * 2 байта
const FRAME_MS = 20;

function frameRms(buf) {
  const n = Math.floor(buf.length / 2);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) { const v = buf.readInt16LE(i * 2); s += v * v; }
  return Math.sqrt(s / n);
}

function applyGain(buf, gain) {
  if (gain === 1) return Buffer.from(buf);
  const out = Buffer.alloc(buf.length);
  for (let off = 0; off + 1 < buf.length; off += 2) {
    out.writeInt16LE(Math.round(buf.readInt16LE(off) * gain), off);
  }
  return out;
}

class Playback {
  constructor(sock, opts = {}) {
    this.sock = sock;
    this.log = opts.log || (() => {});
    this.frameMs = opts.frameMs || FRAME_MS;
    this.tail = null;
    this.queue = []; // {buf, seq, filler?}
    this.fadeFrames = []; // Buffer[]
    this.timer = null;
    this.nextAt = 0;
    this.closed = false;
    this.playing = false;
    this.playingSince = 0;
    this.firstFrameAt = 0;
    this.playedFrames = 0;
    this.droppedFrames = 0;
    this.maxQueueMs = opts.maxQueueMs || 8000;
    this.turnStartPlayedFrames = 0;
    this.sentenceGapMs = opts.sentenceGapMs || 40; // межсловный «провал» для границы
    this.gapRms = opts.gapRms || 250;
    this.onFrame = opts.onFrame || null; // (buf, meta) — зеркало для AEC
    this.writeBlocked = false;
    this._drainBound = () => { this.writeBlocked = false; this._schedule(); };
    if (sock && typeof sock.on === 'function') sock.on('drain', this._drainBound);
  }

  get queueMs() { return this.queue.length * this.frameMs; }
  get speaking() { return this.playing || this.queue.length > 0 || this.fadeFrames.length > 0 || this.timer !== null; }

  /** Добавить PCM16 8 кГц в очередь. */
  write(pcm, meta = {}) {
    if (this.closed || !pcm || !pcm.length) return;
    if (this.tail?.length) pcm = Buffer.concat([this.tail, pcm]);
    const remainder = pcm.length % FRAME_BYTES;
    this.tail = Buffer.from(pcm.subarray(pcm.length - remainder));
    this.tailMeta = meta;
    for (let off = 0; off < pcm.length - remainder; off += FRAME_BYTES) {
      const chunk = Buffer.from(pcm.subarray(off, Math.min(off + FRAME_BYTES, pcm.length)));
      const buf = chunk.length < FRAME_BYTES
        ? Buffer.concat([chunk, Buffer.alloc(FRAME_BYTES - chunk.length)])
        : chunk;
      this.queue.push({ buf, meta });
      // Абсолютный лимит очереди: дропаем самый старый целый кадр (не середину слова).
      while (this.queue.length * this.frameMs > this.maxQueueMs) {
        this.queue.shift();
        this.droppedFrames++;
      }
    }
    this._schedule();
  }

  flush() {
    if (this.tail?.length) this.write(Buffer.alloc(FRAME_BYTES - this.tail.length), this.tailMeta);
  }

  pause(ms) {
    if (!ms || ms <= 0) return;
    const frames = Math.max(1, Math.round(ms / this.frameMs));
    for (let i = 0; i < frames; i++) this.queue.push({ buf: Buffer.alloc(FRAME_BYTES), meta: { pause: true } });
    this._schedule();
  }

  clearQueue() {
    this.tail = null;
    this.queue = [];
    this.fadeFrames = [];
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.playing = false;
    this.playingSince = 0;
  }

  /** Убрать ещё не отправленные filler-кадры. */
  dropFillers() {
    const before = this.queue.length;
    this.queue = this.queue.filter((x) => !x.meta || !x.meta.filler);
    return before - this.queue.length;
  }

  _schedule() {
    if (this.closed) return;
    if (!this.timer && (this.queue.length || this.fadeFrames.length)) {
      const now = Date.now();
      if (!this.nextAt) this.nextAt = now;
      const delay = Math.max(0, this.nextAt - now);
      this.timer = setTimeout(() => this._tick(), delay);
    }
  }

  _tick() {
    this.timer = null;
    if (this.closed) return;
    if (this.writeBlocked) return;
    let chunk = null;
    let meta = null;
    if (this.fadeFrames.length) {
      chunk = this.fadeFrames.shift();
    } else {
      const item = this.queue.shift();
      if (item) { chunk = item.buf; meta = item.meta; }
    }
    if (!chunk) {
      if (!this.queue.length && !this.fadeFrames.length) {
        this.playing = false;
        this.playingSince = 0;
        this.nextAt = 0;
      }
      return;
    }
    if (!this.playing) { this.playing = true; this.playingSince = Date.now(); }
    // Пакет AudioSocket: [kind=0x10][len_hi][len_lo][pcm]. Без заголовка Asterisk рвёт канал.
    const payload = Buffer.alloc(3 + chunk.length);
    payload[0] = 0x10;
    payload[1] = (chunk.length >> 8) & 0xff;
    payload[2] = chunk.length & 0xff;
    chunk.copy(payload, 3);
    try {
      const ok = this.sock.write(payload);
      this.playedFrames++;
      this.onFrame?.(chunk, meta || this.fadeMeta);
      if (!this.firstFrameAt) this.firstFrameAt = Date.now();
      if (ok === false) this.writeBlocked = true;
    } catch (_) {
      this.closed = true;
      this.clearQueue();
      return;
    }
    const now = Date.now();
    this.nextAt = Math.max(this.nextAt + this.frameMs, now);
    // Если сильно отстали (catch-up), не залипаем в прошлом больше чем на 100 мс.
    if (now - this.nextAt > 100) this.nextAt = now;
    if (this.queue.length || this.fadeFrames.length) this._schedule();
    else { this.playing = false; this.playingSince = 0; this.nextAt = 0; }
  }

  /**
   * Мягкая остановка по barge: ищем межсловный провал в ближайших 100 мс (5 кадрах).
   * Возвращает { boundary, fadeMs, playedMs }.
   */
  softStop(maxLookaheadMs = 100) {
    const lookFrames = Math.max(1, Math.round(maxLookaheadMs / this.frameMs));
    const head = this.queue.slice(0, lookFrames);
    let gapStart = -1;
    const gapFrames = Math.max(2, Math.round(this.sentenceGapMs / this.frameMs));
    for (let i = 0; i <= head.length - gapFrames; i++) {
      let allGap = true;
      for (let k = 0; k < gapFrames; k++) {
        if (frameRms(head[i + k].buf) >= this.gapRms) { allGap = false; break; }
      }
      if (allGap) { gapStart = i; break; }
    }
    let boundary;
    let playTo;
    if (gapStart >= 0) {
      boundary = true;
      playTo = head.slice(0, gapStart);
    } else {
      boundary = false;
      playTo = head.slice(0, 2); // спад 40 мс на ближайших кадрах
    }
    // playedMs, которые реально прозвучали В ЭТОМ ХОДЕ: текущий ответ начался не раньше
    // turnStartedAt, поэтому отсчитываем от старта символов текущего ответа (для truncate).
    const playedMs = Math.max(0, (this.fadeFrames.length ? this.playedFrames : this.playedFrames) * this.frameMs - (this.turnStartPlayedFrames || 0) * this.frameMs);
    // Формируем затухающие кадры: gain линейно 1→0, последний строго 0.
    const fadeCount = Math.max(1, playTo.length || 2);
    const fade = [];
    for (let i = 0; i < fadeCount; i++) {
      const gain = fadeCount === 1 ? 0 : (1 - (i + 1) / (fadeCount + 1));
      const finalGain = i === fadeCount - 1 ? 0 : gain;
      const srcBuf = playTo[i] ? playTo[i].buf : Buffer.alloc(FRAME_BYTES);
      fade.push(applyGain(srcBuf, finalGain));
    }
    // Очередь полностью очищаем; fade уже сформирован.
    this.tail = null;
    this.queue = [];
    this.fadeMeta = head[0]?.meta;
    this.fadeFrames = playedMs ? fade : [Buffer.alloc(FRAME_BYTES)];
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.nextAt = Date.now();
    if (this.fadeFrames.length) this._schedule();
    else { this.playing = false; this.playingSince = 0; }
    return {
      boundary,
      fadeMs: fade.length * this.frameMs,
      playedMs,
      playedFrames: this.playedFrames,
    };
  }

  /** Отметить начало нового ответа (сбросить счётчик playedMs для truncate). */
  markTurnStart() {
    this.turnStartPlayedFrames = this.playedFrames;
  }

  /** Сколько мс текущего ответа реально отправлено в сокет. */
  playedInTurnMs() {
    return Math.max(0, (this.playedFrames - (this.turnStartPlayedFrames || 0)) * this.frameMs);
  }

  /** Ждать, пока очередь и затухание доиграют (или таймаут). */
  waitDrain(timeoutMs = 3000) {
    return new Promise((resolve) => {
      const started = Date.now();
      const check = () => {
        if (this.closed || (!this.queue.length && !this.fadeFrames.length && !this.timer)) {
          resolve(true); return;
        }
        if (Date.now() - started >= timeoutMs) { resolve(false); return; }
        setTimeout(check, 20);
      };
      check();
    });
  }

  close() {
    this.closed = true;
    this.clearQueue();
    if (this.sock && typeof this.sock.removeListener === 'function') {
      try { this.sock.removeListener('drain', this._drainBound); } catch (_) {}
    }
  }
}

module.exports = { Playback, FRAME_BYTES, FRAME_MS, frameRms, applyGain };
