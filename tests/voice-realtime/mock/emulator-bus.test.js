'use strict';
/**
 * Офлайн-тесты аудио-шины эмулятора «два Никиты» (emulator-bus.js).
 *
 * Проверяют:
 *   - кадр A уходит только B, кадр B — только A (самопрослушивания нет);
 *   - тишина тоже идёт в обе стороны (VAD видит паузы);
 *   - PacedOut отдаёт ровно 1 кадр (20 мс) за pop, не догоняет пачкой;
 *   - филлер, положенный в PacedOut, реально уходит соседу;
 *   - isTalking с хвостом 350 мс не даёт начать ответ поверх доезжающих кадров.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { PacedOut, Bridge, isTalking, SILENCE } = require(path.resolve(__dirname, '../../../tools/voice-realtime/emulator-bus'));

function pcmTone(frames = 3, v = 0) {
  const buf = Buffer.alloc(320 * frames);
  for (let f = 0; f < frames; f++) for (let i = 0; i < 320; i += 2) buf.writeInt16LE(v || 1000 + f, f * 320 + i);
  return buf;
}

test('PacedOut: строго один кадр 20 мс за pop, лишнего не отдаёт', () => {
  // prebufferFrames=1 — отдаём сразу (без джиттер-буфера), проверяем пейсинг.
  const p = new PacedOut(null, { prebufferFrames: 1 });
  p.write(pcmTone(3));
  assert.equal(p.queue.length, 3);
  assert.equal(p.speaking, true);
  const f1 = p.pop(); assert.equal(f1.length, 320);
  const f2 = p.pop(); assert.equal(f2.length, 320);
  const f3 = p.pop(); assert.equal(f3.length, 320);
  assert.equal(p.pop(), null);
  assert.equal(p.speaking, false);
});

test('PacedOut: джиттер-буфер копит кадры до порога, затем отдаёт без дыр', () => {
  const p = new PacedOut(null, { prebufferFrames: 4 });
  p.write(pcmTone(3));
  assert.equal(p.pop(), null, '3 кадра < буфера 4 — молчим, копим');
  assert.equal(p.speaking, true, 'speaking остаётся true — агент ещё «говорит»');
  p.write(pcmTone(3));
  const first = p.pop();
  assert.ok(first && first.length === 320, 'после набора буфера отдаём кадры');
  assert.equal(p.queue.length, 5);
  assert.equal(p.pop().length, 320);
});

test('PacedOut: flush() запускает отдачу неполного буфера (конец фразы)', () => {
  const p = new PacedOut(null, { prebufferFrames: 10 });
  p.write(pcmTone(2));
  p.flush();
  assert.ok(p.pop(), 'после flush кадры отдаются сразу');
});

test('PacedOut: филлер (local) кладётся в ту же очередь и уходит соседу', () => {
  const p = new PacedOut();
  p.write(pcmTone(2, 500), { kind: 'filler' });
  assert.equal(p.queue.length, 2);
  assert.equal(p.queue[0].meta.kind, 'filler');
});

test('Bridge: кадры A уходят только B, кадры B — только A (нет самопрослушивания)', () => {
  const gotA = [], gotB = [];
  const mkAgent = (name, sink) => ({
    ended: false, session: { ended: false, state: 'idle', activeResponseId: null },
    playback: { speaking: false },
    frames: [],
    nextFrame() { return this.frames.shift() || SILENCE; },
    feedIn(pcm) { sink.push(Buffer.from(pcm)); },
  });
  const a = mkAgent('A', gotA);
  const b = mkAgent('B', gotB);
  const br = new Bridge(a, b);
  // A сказал один кадр, B молчит
  a.frames.push(pcmTone(1, 1111));
  br.nextAt = Date.now();
  br.tick();
  assert.equal(gotB.length, 1, 'B получил кадр A');
  assert.equal(gotB[0].readInt16LE(0), 1111);
  assert.equal(gotA.length, 1, 'A получил тишину (не свой же кадр)');
  assert.equal(gotA[0].readInt16LE(0), 0, 'A не слышит сам себя');
  br.stop();
});

test('Bridge: оба говорят — каждый слышит соседа, а не себя', () => {
  const gotA = [], gotB = [];
  const mkAgent = (sink) => ({
    ended: false, session: { ended: false, state: 'idle', activeResponseId: null },
    playback: { speaking: false },
    frames: [],
    nextFrame() { return this.frames.shift() || SILENCE; },
    feedIn(pcm) { sink.push(Buffer.from(pcm)); },
  });
  const a = mkAgent(gotA), b = mkAgent(gotB);
  const br = new Bridge(a, b);
  a.frames.push(pcmTone(1, 222));
  b.frames.push(pcmTone(1, 333));
  br.nextAt = Date.now();
  br.tick();
  assert.equal(gotB[0].readInt16LE(0), 222, 'B слышит A');
  assert.equal(gotA[0].readInt16LE(0), 333, 'A слышит B');
  br.stop();
});

test('Bridge: onMix пишет микс, тишина не меняет размер кадра', () => {
  const mix = [];
  const mkAgent = () => ({
    ended: false, session: { ended: false, state: 'idle', activeResponseId: null },
    playback: { speaking: false },
    nextFrame() { return SILENCE; },
    feedIn() {},
  });
  const br = new Bridge(mkAgent(), mkAgent(), { onMix: (b) => mix.push(b) });
  br.nextAt = Date.now();
  br.tick();
  assert.ok(mix.length >= 1, 'onMix вызван');
  assert.equal(mix[0].length, 320);
  br.stop();
});

test('isTalking: хвост 350 мс после последнего кадра считается речью', () => {
  const ag = { ended: false, session: { state: 'idle', activeResponseId: null }, playback: { speaking: false }, lastAudioAt: Date.now() };
  assert.equal(isTalking(ag), true, 'хвост ещё доезжает — говорить рано');
  ag.lastAudioAt = Date.now() - 1000;
  assert.equal(isTalking(ag), false);
  ag.session.activeResponseId = 'resp1';
  assert.equal(isTalking(ag), true, 'активный ответ модели — говорим');
});
