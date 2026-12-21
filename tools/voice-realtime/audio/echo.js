'use strict';
/**
 * Эхо-подавление для телефонного канала 8 кГц (PCM16 mono):
 *   - грубая оценка задержки эха 40..160 мс (по взаимной корреляции);
 *   - выравнивание опорного (исходящего) сигнала;
 *   - NLMS-фильтр (128 тапов на остаток) с DTD (заморозка адаптации при двойной речи);
 *   - echo-gate: глушит ТОЛЬКО остаток эха при речи агента и отсутствии двойной речи,
 *     barge-путь (речь пользователя) не глушит.
 */

const SR = 8000;

function toFloat(buf) {
  if (buf instanceof Float32Array) return buf;
  const n = Math.floor(buf.length / 2);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}

function rms(arr) {
  if (!arr || !arr.length) return 0;
  let s = 0;
  if (Buffer.isBuffer(arr)) {
    const n = Math.floor(arr.length / 2);
    for (let i = 0; i < n; i++) { const v = arr.readInt16LE(i * 2); s += v * v; }
    return Math.sqrt(s / Math.max(1, n));
  }
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / arr.length);
}

class EchoCanceller {
  constructor(opts = {}) {
    this.sr = opts.sampleRate || SR;
    this.taps = opts.taps || 128;
    this.mu = opts.mu || 0.25;
    this.delayMinMs = opts.delayMinMs || 40;
    this.delayMaxMs = opts.delayMaxMs || 160;
    this.delayMs = opts.delayMs || 80;
    this.delaySamples = Math.round((this.delayMs / 1000) * this.sr);
    this.weights = new Float64Array(this.taps);
    this.txHist = new Float32Array(0); // последние отправленные сэмплы (опора)
    this.maxHist = Math.max((Math.round((this.delayMaxMs / 1000) * this.sr) + this.taps + 512), 4096);
    this.adapt = true;
    this.stats = { frames: 0, erleDb: 0, echoRms: 0, residualRms: 0 };
    this._delayEstimated = false;
  }

  /** Грубая оценка задержки по паре (tx, rx) длительностью >= 200 мс. */
  estimateDelay(tx, rx) {
    const x = toFloat(tx);
    const y = toFloat(rx);
    const n = Math.min(x.length, y.length);
    if (n < 1600) return this.delaySamples;
    const minLag = Math.round((this.delayMinMs / 1000) * this.sr);
    const maxLag = Math.min(Math.round((this.delayMaxMs / 1000) * this.sr), n - 400);
    let bestLag = minLag;
    let best = -Infinity;
    const start = Math.floor(n * 0.25);
    const len = Math.min(1200, n - maxLag - 1);
    if (len < 100 || maxLag <= minLag) return this.delaySamples;
    for (let lag = minLag; lag <= maxLag; lag += 2) {
      let corr = 0;
      let ex = 0;
      let ey = 0;
      for (let i = 0; i < len; i++) {
        const a = x[start + i];
        const b = y[start + i + lag];
        corr += a * b;
        ex += a * a;
        ey += b * b;
      }
      const score = corr / (Math.sqrt(ex * ey) + 1e-9);
      if (score > best) { best = score; bestLag = lag; }
    }
    if (best > 0.2) {
      this.delaySamples = bestLag;
      this.delayMs = (bestLag / this.sr) * 1000;
      this._delayEstimated = true;
    }
    return this.delaySamples;
  }

  _appendTx(x) {
    if (!x || !x.length) return;
    const keep = Math.min(this.txHist.length, this.maxHist - x.length);
    const merged = new Float32Array(Math.max(0, keep) + x.length);
    if (keep > 0) merged.set(this.txHist.subarray(this.txHist.length - keep), 0);
    merged.set(x, keep);
    this.txHist = merged;
  }

  /**
   * Обработать кадр: tx — что отправили агенту (8 кГц Float32/PCM16), rx — что пришло.
   * Опорный tx и rx одного кадра считаются выровненными по концу (оба — текущие 20 мс).
   */
  process(tx, rx) {
    const x = toFloat(tx);
    const d = toFloat(rx);
    const n = d.length;
    const residual = new Float32Array(n);
    const txRms = rms(x);
    const rxRms = rms(d);

    if (x.length) this._appendTx(x);

    const delay = this.delaySamples;
    const taps = this.taps;
    const w = this.weights;
    const hist = this.txHist;
    const histEnd = hist.length; // позиция сразу после последнего tx-сэмпла

    // rx[i] соответствует tx в позиции histEnd - n + i - delay
    const ref = new Float32Array(taps);
    let yEnergy = 0;
    for (let i = 0; i < n; i++) {
      const center = histEnd - n + i - delay;
      const base = center - (taps - 1);
      for (let k = 0; k < taps; k++) {
        const idx = base + k;
        ref[k] = idx >= 0 && idx < histEnd ? hist[idx] : 0;
      }
      let y = 0;
      for (let k = 0; k < taps; k++) y += w[k] * ref[k];
      const e = d[i] - y;
      residual[i] = e;
      yEnergy += y * y;
      if (this.adapt) {
        let norm = 0;
        for (let k = 0; k < taps; k++) norm += ref[k] * ref[k];
        if (norm > 1e-6) {
          const step = (this.mu * e) / (norm + 1e-6);
          for (let k = 0; k < taps; k++) w[k] += step * ref[k];
        }
      }
    }

    const echoRms = Math.sqrt(yEnergy / Math.max(1, n));
    const residualRms = rms(residual);
    const erleDb = rxRms > 0 && residualRms > 0 ? 20 * Math.log10(rxRms / residualRms) : 0;
    // Сглаженный ERLE: пока фильтр не сошёлся (< 3 дБ), не объявляем двойную речь (иначе эхо
    // на первых кадрах принимается за пользователя и даёт ложное перебивание).
    this._erleSmooth = this._erleSmooth === undefined ? erleDb : (this._erleSmooth * 0.9 + erleDb * 0.1);
    const converged = this.stats.frames >= 10 && this._erleSmooth > 3;

    // DTD: остаток существенно больше эха и опора активна → двойная речь (пользователь говорит поверх).
    const txActive = txRms > 120;
    const doubleTalk = converged && txActive && residualRms > Math.max(350, echoRms * 0.9);
    this.adapt = !doubleTalk;
    // Гейт закрыт (подавляем) только при речи агента без двойной речи и малом остатке.
    const gateOpen = !txActive || doubleTalk || residualRms > Math.max(500, echoRms * 0.6);

    this.stats.frames++;
    this.stats.echoRms = echoRms;
    this.stats.residualRms = residualRms;
    this.stats.erleDb = erleDb;
    return { residual, echoRms, residualRms, rxRms, erleDb, doubleTalk, gateOpen, txActive };
  }

  /** Выход для отправки в Yandex: при закрытом гейте — тишина, иначе остаток эха. */
  outputForYandex(res) {
    const n = res.residual.length;
    const out = Buffer.alloc(n * 2);
    if (!res.gateOpen) return out;
    for (let i = 0; i < n; i++) {
      let v = Math.round(res.residual[i]);
      if (v > 32767) v = 32767; else if (v < -32768) v = -32768;
      out.writeInt16LE(v, i * 2);
    }
    return out;
  }

  reset() {
    this.weights.fill(0);
    this.txHist = new Float32Array(0);
    this.adapt = true;
    this.stats.frames = 0;
  }
}

function residualRms(res) {
  return res && res.residualRms !== undefined ? res.residualRms : (res && res.residual ? rms(res.residual) : 0);
}

module.exports = { EchoCanceller, rms, residualRms, toFloat, SR };
