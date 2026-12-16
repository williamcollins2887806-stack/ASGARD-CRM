'use strict';

const assert = require('assert');
const { parseChannelStats } = require('../../../src/pbx/rtp-watch');

module.exports.id = 'S37';

/**
 * RTP-телеметрия: разбор `pjsip show channelstats`.
 * Реальный формат Asterisk 18/20:
 *   Channel: PJSIP/mango-trunk-00000038
 *      Rx: 0 packets ...
 *      Tx: 212 packets ...
 */
module.exports.run = async function run() {
  const lines = [
    'Channel: PJSIP/mango-trunk-00000038',
    '   Rx: 0 packets, 0 bytes (0.00%)',
    '   Tx: 212 packets, 33920 bytes',
    'Channel: PJSIP/mango-trunk-00000039',
    '   Rx: 208 packets, 33280 bytes',
    '   Tx: 205 packets, 32800 bytes',
    '',
    '2 active channels',
  ];
  const stats = parseChannelStats(lines);
  assert.strictEqual(stats.size, 2);
  assert.deepStrictEqual(stats.get('PJSIP/mango-trunk-00000038'), { rx: 0, tx: 212 });
  assert.deepStrictEqual(stats.get('PJSIP/mango-trunk-00000039'), { rx: 208, tx: 205 });

  // Пустой/мусорный вывод не должен ломать вызов.
  assert.strictEqual(parseChannelStats([]).size, 0);
  assert.strictEqual(parseChannelStats(['No objects found.']).size, 0);
  assert.strictEqual(parseChannelStats(null).size, 0);

  // Только Rx/Tx без Channel — игнорируем, не приписываем чужому каналу.
  assert.strictEqual(parseChannelStats(['   Rx: 5 packets']).size, 0);
};
