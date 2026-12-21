'use strict';
/**
 * Потоковый ресемплер 24 кГц -> 8 кГц (PCM16 mono).
 * FIR (окно Кайзера, cutoff ~3.6 кГц, >= 64 тапов) + децимация 3:1.
 * Состояние (хвост) переносится между чанками — стыков без щелчков.
 */

const DEFAULT_TAPS = 97;
const DEFAULT_CUTOFF_HZ = 3600;
const IN_RATE = 24000;
const OUT_RATE = 8000;

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const half = x / 2;
  for (let k = 1; k < 40; k++) {
    term *= (half / k) * (half / k);
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

function designLowpass(taps, cutoffHz, sampleRate, beta = 6.0) {
  const h = new Float64Array(taps);
  const fc = cutoffHz / sampleRate; // normalized (cycles/sample)
  const mid = (taps - 1) / 2;
  const i0beta = besselI0(beta);
  let sum = 0;
  for (let n = 0; n < taps; n++) {
    const m = n - mid;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    const r = m / mid;
    const w = Math.abs(r) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - r * r)) / i0beta;
    h[n] = sinc * w;
    sum += h[n];
  }
  for (let n = 0; n < taps; n++) h[n] /= sum;
  return h;
}

class StreamingResampler24to8 {
  constructor(opts = {}) {
    this.inRate = opts.inRate || IN_RATE;
    this.outRate = opts.outRate || OUT_RATE;
    this.factor = Math.round(this.inRate / this.outRate);
    if (this.factor < 1) this.factor = 1;
    this.taps = Math.max(64, opts.taps || DEFAULT_TAPS);
    if (this.taps % 2 === 0) this.taps += 1;
    const cutoff = opts.cutoffHz || DEFAULT_CUTOFF_HZ;
    this.h = designLowpass(this.taps, cutoff, this.inRate, opts.beta || 6.0);
    this.resamplerDelayMs = ((this.taps - 1) / 2 / this.inRate) * 1000;
    this.samples = new Float32Array(0);
    this.nextOut = 0;
    this.stats = { framesIn: 0, framesOut: 0, overflowDrops: 0 };
  }

  /**
   * Принимает PCM16LE буфер 24 кГц. Возвращает PCM16LE буфер 8 кГц.
   */
  push(pcm) {
    if (!pcm || !pcm.length) return Buffer.alloc(0);
    const nIn = Math.floor(pcm.length / 2);
    if (!nIn) return Buffer.alloc(0);
    const merged = new Float32Array(this.samples.length + nIn);
    merged.set(this.samples, 0);
    for (let i = 0; i < nIn; i++) merged[this.samples.length + i] = pcm.readInt16LE(i * 2);
    this.stats.framesIn += nIn;

    const taps = this.taps;
    const h = this.h;
    const outSamples = [];
    let pos = this.nextOut;
    while (pos + taps <= merged.length) {
      let acc = 0;
      for (let k = 0; k < taps; k++) acc += h[k] * merged[pos + k];
      let v = Math.round(acc);
      if (v > 32767) v = 32767;
      else if (v < -32768) v = -32768;
      outSamples.push(v);
      pos += this.factor;
    }
    // Оставляем только то, что нужно для следующего выхода (без уже использованных).
    const keepFrom = Math.min(pos, merged.length);
    this.samples = merged.slice(keepFrom);
    this.nextOut = pos - keepFrom;
    this.stats.framesOut += outSamples.length;

    if (!outSamples.length) return Buffer.alloc(0);
    const out = Buffer.alloc(outSamples.length * 2);
    for (let i = 0; i < outSamples.length; i++) out.writeInt16LE(outSamples[i], i * 2);
    return out;
  }

  reset() {
    this.samples = new Float32Array(0);
    this.nextOut = 0;
  }
}

module.exports = { StreamingResampler24to8, designLowpass, besselI0, IN_RATE, OUT_RATE };
