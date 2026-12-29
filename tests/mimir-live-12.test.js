'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const live = require(path.resolve(__dirname, '../src/services/mimir-live.js'));

test('Олав по умолчанию на gpt-live-1.2', () => {
  assert.equal(live.DEFAULT_CONFIG.live_model, 'gpt-live-1.2');
});

test('withModel добавляет ?model=gpt-live-1.2 и сохраняет остальные параметры', () => {
  const u = live.withModel('wss://plusvibeapi.ru/v1/live/sessions', 'gpt-live-1.2');
  assert.equal(u, 'wss://plusvibeapi.ru/v1/live/sessions?model=gpt-live-1.2');
  const fb = live.withModel('wss://gw.plusvibeapi.ru/v1/live/sessions', 'gpt-live-1.2');
  assert.match(fb, /^wss:\/\/gw\.plusvibeapi\.ru\/v1\/live\/sessions\?model=gpt-live-1\.2$/);
});

test('session.start несёт gpt-live-1.2 и разрешённые поля', () => {
  const start = live.buildSessionStart({ ...live.DEFAULT_CONFIG, live_api_key: 'x' }, { instructions: 'тест', history: [] });
  assert.equal(start.session.model, 'gpt-live-1.2');
  assert.deepEqual(Object.keys(start.session).sort(), ['audio', 'delegation', 'instructions', 'model']);
});
