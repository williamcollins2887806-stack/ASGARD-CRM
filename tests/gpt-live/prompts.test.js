'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const prompts = require(path.resolve(__dirname, '../../tools/gpt-live/prompts'));
const { buildSessionStart, MODEL } = require(path.resolve(__dirname, '../../tools/gpt-live/live-client'));

test('промпт Даши: кто она, цель звонка, карточка, три policy', () => {
  const t = prompts.buildHrInstructions();
  assert.match(t, /Ты Даша/);
  assert.match(t, /Цель звонка/);
  assert.match(t, /Подольск/);
  assert.match(t, /семь тысяч/);
  assert.match(t, /Backchannel policy:/);
  assert.match(t, /Interruption policy:/);
  assert.match(t, /Delegation policy:/);
  assert.match(t, /Do not delegate/);
  assert.doesNotMatch(t, /SpawnThinking/);
  assert.match(t, /женском роде/);
  assert.ok(t.length < 2500, 'промпт должен быть коротким, сейчас ' + t.length);
});

test('промпт Никиты: кто он, цель, без цифр объекта заранее', () => {
  const t = prompts.buildWorkerInstructions();
  assert.match(t, /Ты Никита/);
  assert.match(t, /Цель:/);
  assert.match(t, /Алло/);
  assert.match(t, /Backchannel policy:/);
  assert.match(t, /Interruption policy:/);
  assert.match(t, /Delegation policy:/);
  assert.match(t, /Do not delegate/);
  assert.doesNotMatch(t, /SpawnThinking/);
  assert.match(t, /мужском роде/);
  assert.doesNotMatch(t, /семь тысяч/);
  assert.ok(t.length < 1800, 'промпт должен быть коротким, сейчас ' + t.length);
});

test('session.start только gpt-live-1.2 и разрешённые поля', () => {
  const start = buildSessionStart({
    instructions: prompts.buildHrInstructions(),
    voice: 'marin',
    input: prompts.greetingInput(),
  });
  assert.equal(MODEL, 'gpt-live-1.2');
  assert.equal(start.session.model, 'gpt-live-1.2');
  assert.equal(start.session.audio.output.voice, 'marin');
  assert.equal(start.session.audio.format.rate, 24000);
  assert.equal(start.session.speech_eagerness, undefined);
  assert.deepEqual(Object.keys(start.session).sort(), ['audio', 'delegation', 'input', 'instructions', 'model']);
  assert.equal(start.session.input[0].role, 'developer');
  assert.equal(start.session.input[0].type, undefined);
  assert.equal(start.session.input[0].content[0].type, 'input_text');
});
