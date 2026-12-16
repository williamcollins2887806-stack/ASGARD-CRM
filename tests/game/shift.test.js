'use strict';
const assert = require('assert');
const crypto = require('crypto');
const {
  buildWeldParams,
  scoreWeldSession,
  scoreWeldTrack,
  rewardsForStars,
  MAX_NORM_SPEED,
} = require('../../src/services/game-jobs');
const {
  validateCallsign,
  verdictFallback,
  buildDayBrief,
  sanitizeLine,
} = require('../../src/services/game-director');

function synthTrack(params, pass, quality = 'good') {
  const passDef = params.passes.find((p) => p.key === pass) || params.passes[0];
  const samples = [];
  const n = 60;
  const dur = 4000;
  for (let i = 0; i < n; i++) {
    const progress = i / (n - 1);
    const t = progress * dur;
    const idealX = 0.5
      + passDef.amp * Math.sin(progress * Math.PI * 2 * passDef.freq + passDef.phase)
      + params.windDrift * Math.sin(progress * Math.PI * 3);
    const jitter = quality === 'good' ? (Math.sin(i) * 0.01) : (Math.sin(i * 3) * 0.04);
    const temp = quality === 'burn'
      ? 92
      : quality === 'good'
        ? (params.greenLo + params.greenHi) / 2 + Math.sin(i / 5) * 3
        : 40;
    samples.push({
      t,
      // вертикальный стык: снизу вверх
      x: idealX + jitter,
      y: 0.88 - progress * 0.76,
      temp,
      beat: 0,
    });
  }
  if (pass === 'cap' && quality === 'good') {
    // явные чешуйки каждые ~70 мс (шаг семпла ≈67 мс → каждый семпл)
    for (let i = 4; i < samples.length; i += 1) {
      if ((samples[i].t - samples[4].t) % 70 < 35) samples[i].beat = 1;
    }
  }
  if (pass === 'cap' && quality === 'bad-rhythm') {
    // две редкие кривые метки — почти без ритма
    if (samples[10]) samples[10].beat = 1;
    if (samples[40]) samples[40].beat = 1;
  }
  return { pass, samples };
}

function run() {
  const seed = 424242;
  const p1 = buildWeldParams(seed, 'clear');
  const p2 = buildWeldParams(seed, 'clear');
  assert.deepStrictEqual(p1.passes, p2.passes, 'params deterministic');

  const tracksGood = ['root', 'fill', 'cap'].map((pass) => synthTrack(p1, pass, 'good'));
  const a = scoreWeldSession(p1, tracksGood);
  const b = scoreWeldSession(p1, tracksGood);
  assert.equal(a.ok, true);
  assert.equal(a.score, b.score, 'same track → same score');
  assert.ok(a.stars >= 2, `expected ≥2 stars, got ${a.stars} score=${a.score}`);

  // ритм реально влияет
  const badCap = synthTrack(p1, 'cap', 'bad-rhythm');
  const goodCap = synthTrack(p1, 'cap', 'good');
  const rBad = scoreWeldTrack(p1, badCap);
  const rGood = scoreWeldTrack(p1, goodCap);
  assert.ok(rGood.parts.rhythm > rBad.parts.rhythm, 'good rhythm > bad');

  const burn = scoreWeldSession(p1, ['root', 'fill', 'cap'].map((pass) => synthTrack(p1, pass, 'burn')));
  assert.equal(burn.ok, true);
  assert.ok(burn.stars <= 1, 'burn caps stars');

  const short = scoreWeldTrack(p1, { pass: 'root', samples: [{ t: 0, x: 0, y: 0.5, temp: 60 }] });
  assert.equal(short.ok, false);
  assert.equal(short.code, 'TRACK_TOO_SHORT');

  // быстрый но честный свайп — не должен падать на TRACK_SPEED
  const fastHonest = [];
  for (let i = 0; i < 40; i++) {
    const p = i / 39;
    fastHonest.push({
      t: i * 40,
      x: 0.5,
      y: 0.88 - p * 0.76,
      temp: 65,
    });
  }
  const fh = scoreWeldTrack(p1, { pass: 'root', samples: fastHonest });
  assert.equal(fh.ok, true, `honest fast swipe must pass (speed lim ${MAX_NORM_SPEED})`);

  // невозможная телепортация
  const teleport = [];
  for (let i = 0; i < 20; i++) {
    teleport.push({ t: i * 10, x: 0.5, y: 0.9 - i * 0.2, temp: 60 });
  }
  const fast = scoreWeldTrack(p1, { pass: 'root', samples: teleport });
  assert.equal(fast.ok, false);
  assert.equal(fast.code, 'TRACK_SPEED');

  assert.deepStrictEqual(rewardsForStars(3, 5).silver > rewardsForStars(1, 0).silver, true);

  assert.equal(validateCallsign('Искра').ok, true);
  assert.equal(validateCallsign('ab').ok, false);
  assert.equal(validateCallsign('хуйло').ok, false);

  assert.ok(verdictFallback(3).length > 5);
  assert.equal(sanitizeLine('нормальная фраза'), 'нормальная фраза');
  assert.equal(sanitizeLine('про зарплату молчи'), null);

  const day = buildDayBrief('2026-11-24');
  assert.equal(day.site_key, 'weld_yard');
  assert.ok(day.jobs.some((j) => j.job_key === 'weld'));

  const secret = 'test';
  const token = crypto.createHmac('sha256', secret).update('sid|1|2').digest('hex');
  const bad = crypto.createHmac('sha256', secret).update('sid|1|9').digest('hex');
  assert.notEqual(token, bad);

  console.log('shift.test.js OK', { score: a.score, stars: a.stars, rhythmGood: rGood.parts.rhythm, rhythmBad: rBad.parts.rhythm });
}

run();
