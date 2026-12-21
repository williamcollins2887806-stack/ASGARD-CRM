'use strict';
/**
 * Локальный детектор перебивания по остатку AEC (8 кГц, кадры 20 мс).
 * Окно 60–100 мс, grace 80–100 мс (на приветствии 200 мс), double-talk-критерий.
 * НЕ глушит barge echo-gate'ом — наоборот, получает residual и решает по нему.
 */

const FRAME_MS = 20;

class BargeDetector {
  constructor(opts = {}) {
    this.floor = opts.floor || 700;
    this.windowMs = opts.windowMs || 80; // окно анализа
    this.graceMs = opts.graceMs || 100;
    this.greetingGraceMs = opts.greetingGraceMs || 200;
    this.ratio = opts.ratio || 1.4;
    this.offset = opts.offset || 120;
    this.forceMs = opts.forceMs || 120; // после скольких мс поддерживаемой речи срабатываем принудительно
    this.reset();
  }

  reset() {
    this.history = []; // {human:boolean, rms, echoResidual}
    this.ticks = 0;
    this.triggered = false;
    this.speechMs = 0;
    this.lastHumanRms = 0;
    this.lastEchoResidual = 0;
  }

  /** Начать отсчёт grace с момента старта речи агента. */
  onAgentSpeechStart(isGreeting) {
    this.ticks = 0;
    this.history = [];
    this.triggered = false;
    this.speechMs = 0;
    this.greeting = !!isGreeting;
  }

  onAgentSpeechEnd() {
    this.greeting = false;
  }

  /**
   * Подать кадр: inRms — громкость входа, echoResidual — оценка остатка эха (или 0),
   * doubleTalk — признак двойной речи от AEC.
   * Возвращает { barge, rms, threshold, echoResidual, speechMs, ticks, force }.
   */
  feed(inRms, echoResidual, doubleTalk, floorOverride) {
    this.ticks++;
    const grace = this.greeting ? this.greetingGraceMs : this.graceMs;
    const inGrace = (this.ticks * FRAME_MS) < grace;
    const baseFloor = floorOverride || this.floor;
    const threshold = Math.max(baseFloor, (echoResidual || 0) * this.ratio + this.offset);
    const human = !inGrace && inRms > threshold && (doubleTalk || (echoResidual || 0) <= 0 || inRms > (echoResidual || 0) * 1.1);
    this.history.push({ human, rms: inRms, echoResidual: echoResidual || 0 });
    const maxHist = Math.max(1, Math.round(this.windowMs / FRAME_MS));
    while (this.history.length > maxHist) this.history.shift();

    if (human) {
      this.speechMs += FRAME_MS;
      this.lastHumanRms = inRms;
      this.lastEchoResidual = echoResidual || 0;
    } else {
      this.speechMs = Math.max(0, this.speechMs - FRAME_MS);
    }
    const winNeed = Math.max(3, Math.round(this.windowMs / FRAME_MS) - 1);
    const hits = this.history.filter((h) => h.human).length;
    let force = false;
    if (!this.triggered && human && this.speechMs >= this.forceMs) force = true;
    const barge = !this.triggered && (force || (hits >= winNeed && human));
    if (barge) this.triggered = true;
    return {
      barge,
      force,
      rms: inRms,
      threshold: Math.round(threshold),
      echoResidual: Math.round(echoResidual || 0),
      speechMs: this.speechMs,
      ticks: this.ticks,
      inGrace,
      hits,
      need: winNeed,
    };
  }
}

module.exports = { BargeDetector, FRAME_MS };
