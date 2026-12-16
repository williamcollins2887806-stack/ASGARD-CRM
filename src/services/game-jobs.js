'use strict';
/**
 * Серверная оценка работ «Вахта». Клиентский score игнорируется.
 * Сварка: 3 прохода, точность/температура/ритм, погодный модификатор.
 */

const PASS_KEYS = ['root', 'fill', 'cap'];
const PASS_LABEL = { root: 'Корень', fill: 'Заполнение', cap: 'Облицовка' };
const STAR_THRESHOLDS = [60, 80, 93];
const GREEN = { lo: 55, hi: 75 };
const BURN_TEMP = 88;
const BURN_HOLD_MS = 350;
/** Нормализованные ед/с — палец на зоне ~320px, свайп до ~2.5 с → ~1.2. Потолок с запасом. */
const MAX_NORM_SPEED = 8.5;
const TEMP_A = 38.8;
const TEMP_B = 0.5;
const TEMP_KV = 0.045;

function mulberry32(seed) {
  let t = Number(seed) >>> 0;
  return function rand() {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function weatherParams(weather) {
  const w = String(weather || 'clear');
  if (w === 'wind') return { windDrift: 0.08, greenNarrow: 0 };
  if (w === 'frost') return { windDrift: 0, greenNarrow: 6 };
  if (w === 'storm') return { windDrift: 0.12, greenNarrow: 4 };
  return { windDrift: 0, greenNarrow: 0 };
}

/** Параметры сессии из seed (детерминированно). */
function buildWeldParams(seed, weather = 'clear') {
  const rnd = mulberry32(seed);
  const wx = weatherParams(weather);
  const greenLo = GREEN.lo + wx.greenNarrow / 2;
  const greenHi = GREEN.hi - wx.greenNarrow / 2;
  const passes = PASS_KEYS.map((key, i) => {
    const amp = 0.04 + rnd() * 0.03;
    const freq = 1.2 + rnd() * 0.8 + i * 0.15;
    const phase = rnd() * Math.PI * 2;
    return {
      key,
      amp,
      freq,
      phase,
      durationMs: 4500 + Math.floor(rnd() * 800),
      inertiaMs: 85 + i * 10,
      metronomeMs: 70,
    };
  });
  return {
    job: 'weld',
    weather,
    windDrift: wx.windDrift,
    greenLo,
    greenHi,
    inertiaMs: 90,
    temp: { A: TEMP_A, B: TEMP_B, kv: TEMP_KV },
    passes,
    starThresholds: STAR_THRESHOLDS,
  };
}

/**
 * track: { pass, samples: [{ t, x, y, temp, beat? }] }
 * x,y нормализованы 0..1; temp 0..100; beat — явная метка игрока (не авто).
 */
function scoreWeldTrack(params, track) {
  if (!track || !Array.isArray(track.samples) || track.samples.length < 8) {
    return { ok: false, code: 'TRACK_TOO_SHORT', message: 'Слишком короткий трек' };
  }
  if (track.samples.length > 600) {
    return { ok: false, code: 'TRACK_TOO_LONG', message: 'Невозможный трек' };
  }

  const passIdx = PASS_KEYS.indexOf(track.pass);
  if (passIdx < 0) {
    return { ok: false, code: 'BAD_PASS', message: 'Неизвестный проход' };
  }
  const pass = params.passes[passIdx];
  const samples = track.samples
    .map((s) => ({
      t: Number(s.t),
      x: Number(s.x),
      y: Number(s.y),
      temp: Number(s.temp),
      beat: s.beat ? 1 : 0,
    }))
    .filter((s) => Number.isFinite(s.t) && Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.temp))
    .sort((a, b) => a.t - b.t);

  if (samples.length < 8) {
    return { ok: false, code: 'TRACK_INVALID', message: 'Битый трек' };
  }

  let pathLen = 0;
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i].t - samples[i - 1].t;
    if (dt <= 0) {
      return { ok: false, code: 'TRACK_TIME', message: 'Время трека нарушено' };
    }
    const dx = samples[i].x - samples[i - 1].x;
    const dy = samples[i].y - samples[i - 1].y;
    pathLen += Math.hypot(dx, dy);
    const speed = Math.hypot(dx, dy) / (dt / 1000);
    if (speed > MAX_NORM_SPEED) {
      return { ok: false, code: 'TRACK_SPEED', message: 'Невозможная скорость' };
    }
  }

  const totalDt = samples[samples.length - 1].t - samples[0].t;
  if (totalDt < 1200 || totalDt > 25000) {
    return { ok: false, code: 'TRACK_DURATION', message: 'Длительность вне допуска' };
  }
  // Вертикальный стыковой шов: снизу вверх (y уменьшается). Боковое — X.
  const ySpan = samples[0].y - samples[samples.length - 1].y;
  if (ySpan < 0.35) {
    return { ok: false, code: 'TRACK_SPAN', message: 'Шов не доведён' };
  }

  let accSum = 0;
  let tempSum = 0;
  let burnHold = 0;
  let burned = false;
  let coldPx = 0;
  let colds = 0;
  const greenLo = params.greenLo;
  const greenHi = params.greenHi;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    const progress = clamp((s.t - samples[0].t) / Math.max(1, totalDt), 0, 1);
    const idealX = 0.5
      + pass.amp * Math.sin(progress * Math.PI * 2 * pass.freq + pass.phase)
      + params.windDrift * Math.sin(progress * Math.PI * 3);
    const err = Math.abs(s.x - idealX);
    const localAcc = clamp(1 - err / 0.18, 0, 1);
    accSum += localAcc;

    const inGreen = s.temp >= greenLo && s.temp <= greenHi;
    const tempScore = inGreen
      ? 1
      : clamp(1 - Math.min(Math.abs(s.temp - (greenLo + greenHi) / 2), 40) / 40, 0, 1);
    tempSum += tempScore;

    if (s.temp > BURN_TEMP) {
      const prevT = i > 0 ? samples[i - 1].t : s.t;
      burnHold += s.t - prevT;
      if (burnHold >= BURN_HOLD_MS || s.temp > 96) burned = true;
    } else {
      burnHold = 0;
    }

    // несплавление: холодно + быстрое движение
    if (i > 0) {
      const dt = (s.t - samples[i - 1].t) / 1000;
      const v = Math.hypot(s.x - samples[i - 1].x, s.y - samples[i - 1].y) / Math.max(0.001, dt);
      const ds = Math.hypot(s.x - samples[i - 1].x, s.y - samples[i - 1].y);
      if (s.temp < 48 && v > 0.6) {
        coldPx += ds;
        if (coldPx >= 0.08) { colds += 1; coldPx = -1e9; }
      } else if (s.temp >= 48) {
        coldPx = 0;
      }
    }
  }

  const accuracy = accSum / samples.length;
  let temperature = tempSum / samples.length;
  temperature = clamp(temperature - 0.5 * (burned ? 1 : 0) - 0.15 * colds, 0, 1);

  // Ритм только по ЯВНЫМ beat от игрока (не авто)
  let rhythm = 0.75;
  if (track.pass === 'cap') {
    const beats = samples.filter((s) => s.beat);
    if (beats.length >= 3) {
      const gaps = [];
      for (let i = 1; i < beats.length; i++) gaps.push(beats[i].t - beats[i - 1].t);
      const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
      const varSum = gaps.reduce((a, g) => a + (g - avg) ** 2, 0) / gaps.length;
      const cv = Math.sqrt(varSum) / Math.max(1, avg);
      rhythm = clamp(1 - cv * 1.8, 0.15, 1);
      const perfect = gaps.filter((g) => Math.abs(g - 70) <= 25).length;
      const good = gaps.filter((g) => Math.abs(g - 70) <= 70).length;
      const ok = gaps.filter((g) => Math.abs(g - 70) <= 160).length;
      const windowScore = (perfect * 1.0 + (good - perfect) * 0.72 + (ok - good) * 0.25) / gaps.length;
      rhythm = clamp(rhythm * 0.45 + windowScore * 0.55, 0.15, 1);
    } else {
      rhythm = 0.28; // без чешуек облицовка слабая
    }
  }

  const score = 100 * (0.45 * accuracy + 0.35 * temperature + 0.20 * rhythm);
  let stars = 0;
  for (let i = 0; i < STAR_THRESHOLDS.length; i++) {
    if (score >= STAR_THRESHOLDS[i]) stars = i + 1;
  }
  if (burned) stars = Math.min(stars, 1);

  return {
    ok: true,
    score: Math.round(score * 100) / 100,
    stars,
    burned,
    colds,
    pathLen: Math.round(pathLen * 1000) / 1000,
    parts: {
      accuracy: Math.round(accuracy * 1000) / 1000,
      temperature: Math.round(temperature * 1000) / 1000,
      rhythm: Math.round(rhythm * 1000) / 1000,
    },
    pass: track.pass,
    samples: samples.length,
  };
}

function scoreWeldSession(params, tracks) {
  if (!Array.isArray(tracks) || tracks.length !== 3) {
    return { ok: false, code: 'NEED_3_PASSES', message: 'Нужны 3 прохода' };
  }
  const byPass = {};
  for (const t of tracks) {
    if (!t || !PASS_KEYS.includes(t.pass)) {
      return { ok: false, code: 'BAD_PASS', message: 'Битый проход' };
    }
    if (byPass[t.pass]) {
      return { ok: false, code: 'DUP_PASS', message: 'Дубль прохода' };
    }
    const r = scoreWeldTrack(params, t);
    if (!r.ok) return r;
    byPass[t.pass] = r;
  }
  for (const k of PASS_KEYS) {
    if (!byPass[k]) return { ok: false, code: 'MISSING_PASS', message: `Нет прохода ${k}` };
  }
  const score = (byPass.root.score + byPass.fill.score + byPass.cap.score) / 3;
  let stars = 0;
  for (let i = 0; i < STAR_THRESHOLDS.length; i++) {
    if (score >= STAR_THRESHOLDS[i]) stars = i + 1;
  }
  const burned = byPass.root.burned || byPass.fill.burned || byPass.cap.burned;
  if (burned) stars = Math.min(stars, 1);

  return {
    ok: true,
    score: Math.round(score * 100) / 100,
    stars,
    burned,
    passes: byPass,
  };
}

function rewardsForStars(stars, streak = 0) {
  const table = {
    0: { silver: 5, xp: 5 },
    1: { silver: 15, xp: 20 },
    2: { silver: 30, xp: 40 },
    3: { silver: 50, xp: 70 },
  };
  const base = table[stars] || table[0];
  const streakBonus = Math.min(10, Math.max(0, streak)) * 2;
  return {
    silver: base.silver + (stars >= 2 ? streakBonus : 0),
    xp: base.xp + (stars >= 2 ? Math.floor(streakBonus / 2) : 0),
  };
}

/** Клиентская симуляция температуры (зеркало серверной формулы). */
function stepTemperature(T, dtSec, speedNorm, arcOn, coeffs = {}) {
  const A = coeffs.A ?? TEMP_A;
  const B = coeffs.B ?? TEMP_B;
  const kv = coeffs.kv ?? TEMP_KV;
  const dt = clamp(dtSec, 0.008, 0.12);
  if (!arcOn) return clamp(T - B * T * dt * 0.6, 0, 100);
  const vPx = speedNorm * 320; // условные px/s
  const dT = (A - B * T - kv * Math.max(0, vPx - 60)) * dt;
  return clamp(T + dT, 0, 100);
}

module.exports = {
  PASS_KEYS,
  PASS_LABEL,
  STAR_THRESHOLDS,
  MAX_NORM_SPEED,
  buildWeldParams,
  scoreWeldTrack,
  scoreWeldSession,
  rewardsForStars,
  weatherParams,
  mulberry32,
  stepTemperature,
  TEMP_A,
  TEMP_B,
  TEMP_KV,
};
