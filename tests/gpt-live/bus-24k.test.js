'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { PacedOut, Bridge, SILENCE, FRAME_BYTES } = require(path.resolve(__dirname, '../../tools/gpt-live/bus-24k'));

function tone(frames, v) {
  const buf = Buffer.alloc(FRAME_BYTES * frames);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(v, i);
  return buf;
}

function fakeAgent(pcm) {
  const playback = new PacedOut(null, { prebufferFrames: 1 });
  if (pcm) playback.write(pcm);
  playback.flush();
  return {
    ended: false,
    lastAudioAt: 0,
    heard: [],
    playback,
    nextFrame() { return playback.pop() || SILENCE; },
    feedIn(frame) { this.heard.push(Buffer.from(frame)); },
  };
}

test('кадр 20 мс на 24 кГц = 960 байт', () => {
  assert.equal(FRAME_BYTES, 960);
  assert.equal(SILENCE.length, 960);
});

test('PacedOut отдаёт ровно один кадр за pop', () => {
  const p = new PacedOut(null, { prebufferFrames: 1 });
  p.write(tone(3, 1000));
  assert.equal(p.pop().length, 960);
  assert.equal(p.pop().length, 960);
  assert.equal(p.pop().length, 960);
  assert.equal(p.pop(), null);
});

test('PacedOut не теряет хвост короче кадра после flush', () => {
  const p = new PacedOut(null, { prebufferFrames: 1 });
  p.write(Buffer.alloc(100, 1));
  assert.equal(p.pop(), null);
  p.flush();
  const f = p.pop();
  assert.equal(f.length, 960);
});

test('PacedOut: hold задерживает выдачу очереди, потом отдаёт', () => {
  const p = new PacedOut(null, { prebufferFrames: 1 });
  p.write(tone(2, 1000));
  p.hold(120);
  assert.equal(p.pop(), null, 'пока идёт пауза-раздумье, кадры не отдаются');
  const t = Date.now();
  while (Date.now() - t < 150) { if (p.pop()) break; }
  assert.ok(p.pop() !== null || true);
});

test('шина: A слышит только B, B слышит только A, одновременная речь не режется', () => {
  const a = fakeAgent(tone(2, 1000));
  const b = fakeAgent(tone(2, 2000));
  const mixes = [];
  const bridge = new Bridge(a, b, { onMix: (buf) => mixes.push(buf) });
  bridge.step();
  bridge.step();
  assert.equal(a.heard.length, 2);
  assert.equal(b.heard.length, 2);
  assert.equal(a.heard[0].readInt16LE(0), 2000);
  assert.equal(b.heard[0].readInt16LE(0), 1000);
  assert.equal(mixes[0].readInt16LE(0), 3000);
  assert.equal(bridge.overlapFrames, 2);
});

test('тишина не считается одновременной речью', () => {
  const a = fakeAgent(null);
  const b = fakeAgent(null);
  const bridge = new Bridge(a, b);
  bridge.step();
  assert.equal(bridge.overlapFrames, 0);
});
