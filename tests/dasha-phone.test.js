'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { upsample8to24, cleanQuestion } = require(path.resolve(__dirname, '../tools/dasha-phone/index.js'));

test('upsample 8k→24k: длина x3 и сэмплы интерполированы', () => {
  const pcm8 = Buffer.alloc(4);
  pcm8.writeInt16LE(0, 0);
  pcm8.writeInt16LE(300, 2);
  const up = upsample8to24(pcm8);
  assert.equal(up.length, 12);
  assert.equal(up.readInt16LE(0), 0);
  assert.equal(up.readInt16LE(2), 100);
  assert.equal(up.readInt16LE(4), 200);
  assert.equal(up.readInt16LE(6), 300);
});

test('cleanQuestion чистит шум и короткие обрывки', () => {
  assert.equal(cleanQuestion('А'), '');
  assert.equal(cleanQuestion('[laugh]'), '');
  assert.equal(cleanQuestion('... ну и чё?'), 'ну и чё?');
  assert.match(cleanQuestion('А где это, далеко ехать?'), /где это/);
});
