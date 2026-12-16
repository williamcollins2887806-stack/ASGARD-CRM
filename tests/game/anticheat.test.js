'use strict';
/**
 * Античит-контракты scoreWeldSession (зеркало HTTP 400/403 сценариев).
 */
const assert = require('assert');
const { buildWeldParams, scoreWeldSession, scoreWeldTrack } = require('../../src/services/game-jobs');

const p = buildWeldParams(99, 'wind');

function baseSamples(n = 40) {
  const samples = [];
  for (let i = 0; i < n; i++) {
    const p = i / (n - 1);
    samples.push({ t: i * 80, x: 0.5, y: 0.88 - p * 0.76, temp: 65, beat: 0 });
  }
  return samples;
}

assert.equal(scoreWeldSession(p, null).ok, false);
assert.equal(scoreWeldSession(p, []).code, 'NEED_3_PASSES');
assert.equal(scoreWeldTrack(p, { pass: 'root', samples: baseSamples(3) }).code, 'TRACK_TOO_SHORT');

const huge = baseSamples(50).concat(Array.from({ length: 600 }, (_, i) => ({
  t: 4000 + i * 20, x: 0.95, y: 0.5, temp: 65,
})));
assert.equal(scoreWeldTrack(p, { pass: 'root', samples: huge }).code, 'TRACK_TOO_LONG');

const badTime = baseSamples(20);
badTime[10].t = badTime[9].t; // dt=0 после сортировки
assert.equal(scoreWeldTrack(p, { pass: 'root', samples: badTime }).code, 'TRACK_TIME');

const dup = [
  { pass: 'root', samples: baseSamples() },
  { pass: 'root', samples: baseSamples() },
  { pass: 'fill', samples: baseSamples() },
];
assert.equal(scoreWeldSession(p, dup).code, 'DUP_PASS');

console.log('anticheat.test.js OK');
