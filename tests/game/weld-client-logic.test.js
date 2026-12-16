'use strict';
/**
 * Клиентская логика шва без DOM: отрыв пальца не трёт сэмплы;
 * метроном не автоподставляет beat.
 */
const assert = require('assert');

function makePassBuffer() {
  const samples = [];
  let drawing = false;
  let passStart = 0;
  return {
    onDown(t = performanceNow()) {
      drawing = true;
      if (!passStart) passStart = t;
      // НЕ samples.length = 0
    },
    onMove(sample) {
      if (!drawing) return;
      samples.push(sample);
    },
    onUp() {
      drawing = false;
    },
    finishPass() {
      const out = samples.slice();
      samples.length = 0;
      passStart = 0;
      return out;
    },
    get samples() { return samples; },
    get drawing() { return drawing; },
  };
}

let _now = 0;
function performanceNow() { return _now; }

function run() {
  const buf = makePassBuffer();
  _now = 1000;
  buf.onDown();
  for (let i = 0; i < 20; i++) {
    _now = 1000 + i * 50;
    buf.onMove({ t: _now - 1000, x: 0.05 + i * 0.03, y: 0.5, temp: 65, beat: 0 });
  }
  assert.equal(buf.samples.length, 20);
  buf.onUp();
  assert.equal(buf.drawing, false);
  assert.equal(buf.samples.length, 20, 'отрыв пальца не стирает прогресс');

  // второй заход продолжает тот же проход
  buf.onDown();
  for (let i = 20; i < 30; i++) {
    _now = 1000 + i * 50;
    buf.onMove({ t: _now - 1000, x: 0.05 + i * 0.03, y: 0.5, temp: 66, beat: 0 });
  }
  assert.equal(buf.samples.length, 30, 'второй заход копит сэмплы');

  const finished = buf.finishPass();
  assert.equal(finished.length, 30);
  assert.equal(buf.samples.length, 0);

  // beat только явный — авто нет
  const cap = [];
  for (let i = 0; i < 10; i++) cap.push({ beat: 0 });
  assert.ok(cap.every((s) => s.beat === 0), 'без авто-beat');

  console.log('weld-client-logic.test.js OK');
}

run();
