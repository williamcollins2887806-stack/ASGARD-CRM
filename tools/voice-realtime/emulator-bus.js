'use strict';
/**
 * Аудио-шина эмулятора «два Никиты» (без сети и без файлов).
 *
 * PacedOut  — строгий пейсер: ровно один кадр 20 мс за тик (в отличие от
 *             телефонийного Playback, который «догоняет» и отдаёт пачку).
 * Bridge    — двусторонняя шина: кадр A → B, кадр B → A; пишет микс голосов.
 * isTalking — говорит ли агент сейчас (ответ модели, очередь, хвост 350 мс).
 *
 * Важно: кадры агента уходят ТОЛЬКО соседу (A→B, B→A) — самому агенту его же
 * кадры не возвращаются, поэтому «самопрослушивания» нет.
 */

const SILENCE = Buffer.alloc(320);

class PacedOut {
  constructor(onFrame, opts = {}) {
    this.onFrame = onFrame || null;
    this.queue = [];        // {buf, meta}
    this.fadeFrames = [];
    this.speaking = false;
    this.closed = false;
    this.playedFrames = 0;
    this.turnStartPlayedFrames = 0;
    // Джиттер-буфер: перед началом отдачи ждём немного аудио, чтобы очередь не
    // «голодала» между чанками TTS (при speed 1.0 сервер отдаёт чанки ровно в
    // реальном времени; без буфера в потоке появлялись дырки → VAD/шина считали
    // собеседника замолчавшим → ответ поверх речи → отмена ответа сервером).
    this.prebufferFrames = Math.max(1, Number(opts.prebufferFrames || 12)); // 240 мс
    this._buffered = false;
    this._lastWriteAt = 0;
  }
  write(pcm, meta = {}) {
    if (this.closed || !pcm || !pcm.length) return;
    let tail = pcm;
    while (tail.length >= 320) {
      this.queue.push({ buf: Buffer.from(tail.subarray(0, 320)), meta });
      tail = tail.subarray(320);
    }
    if (this.queue.length) { this.speaking = true; this._lastWriteAt = Date.now(); }
  }
  flush() { this._buffered = true; }
  /** Забрать ровно один кадр (20 мс) для отправки соседу. */
  pop() {
    if (this.fadeFrames.length) return this.fadeFrames.shift();
    if (!this._buffered) {
      if (this.queue.length >= this.prebufferFrames || (this.queue.length && Date.now() - this._lastWriteAt > 120)) {
        this._buffered = true;
      } else if (!this.queue.length) {
        this.speaking = false;
        return null;
      } else {
        return null; // ещё копим буфер (не отмечаем speaking=false — агент ещё «говорит»)
      }
    }
    const it = this.queue.shift();
    if (!it) { this.speaking = false; this._buffered = false; return null; }
    this.speaking = this.queue.length > 0 || this.fadeFrames.length > 0;
    this.playedFrames++;
    if (this.onFrame) this.onFrame(it.buf, it.meta || {});
    return it.buf;
  }
  markTurnStart() { this.turnStartPlayedFrames = this.playedFrames; }
  playedInTurnMs() { return Math.max(0, (this.playedFrames - (this.turnStartPlayedFrames || 0)) * 20); }
  softStop() {
    const playedMs = this.playedInTurnMs();
    this.queue = [];
    this.fadeFrames = [];
    this.speaking = false;
    this._buffered = false;
    return { playedMs, boundary: false, fadeMs: 0 };
  }
  clearQueue() { this.queue = []; this.fadeFrames = []; this.speaking = false; this._buffered = false; }
  waitDrain() { return Promise.resolve(true); }
  close() { this.closed = true; this.clearQueue(); }
}

class Bridge {
  constructor(a, b, opts = {}) {
    this.a = a; this.b = b; this.closed = false; this.timer = null;
    this.nextAt = 0; this.ticks = 0;
    this.mix = [];               // Buffer[] — микс голосов для WAV
    this._mixSink = typeof opts.onMix === 'function' ? opts.onMix : null;
  }
  start() {
    this.nextAt = Date.now();
    this.timer = setInterval(() => this.tick(), 10);
  }
  tick() {
    if (this.closed) return;
    const now = Date.now();
    // Компенсация дрейфа: если таймер опоздал, досылаем недостающие кадры пачкой
    // (не больше 6 за раз — иначе разговор «убежит» вперёд реального времени).
    let n = Math.floor((now - this.nextAt) / 20) + 1;
    if (n < 1) return;
    if (n > 6) { n = 6; this.nextAt = now; }
    this.nextAt += n * 20;
    for (let k = 0; k < n; k++) {
      const fa = this.a.nextFrame();
      const fb = this.b.nextFrame();
      this.b.feedIn(fa);
      this.a.feedIn(fb);
      // WAV-микс: голоса A и B поверх друг друга, как в реальной трубке.
      const out = Buffer.alloc(320);
      for (let i = 0; i < 320; i += 2) {
        let v = fa.readInt16LE(i) + fb.readInt16LE(i);
        if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
        out.writeInt16LE(v, i);
      }
      this.mix.push(out);
      if (this._mixSink) this._mixSink(out);
      this.ticks++;
    }
  }
  stop() { this.closed = true; if (this.timer) clearInterval(this.timer); }
}

/** Говорит ли агент прямо сейчас (ответ модели ещё идёт или аудио в очереди). */
function isTalking(ag) {
  if (!ag || ag.ended) return false;
  if (ag.session.activeResponseId) return true;
  if (ag.playback.speaking) return true;
  // Хвост: последние кадры ещё доезжают до соседа — не начинаем ответ поверх них.
  if (ag.lastAudioAt && Date.now() - ag.lastAudioAt < 350) return true;
  const st = ag.session.state;
  return st === 'responding' || st === 'greeting' || st === 'requesting';
}

module.exports = { PacedOut, Bridge, isTalking, SILENCE };
