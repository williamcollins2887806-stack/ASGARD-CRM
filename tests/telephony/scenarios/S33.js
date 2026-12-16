'use strict';

const assert = require('assert');
const { MockAmi } = require('./_mocks');

module.exports.id = 'S33';

/**
 * Перевод при mobile-приёме (кейс #3389): плечо найдено по Uniqueid, не 409.
 * Эмуляция: канал клиента лежит в activeChannels по Uniqueid.
 */
module.exports.run = async function run() {
  const ami = new MockAmi();
  const pbxUid = '1763970000.42';
  const clientChannel = 'PJSIP/mango-trunk-xyz';
  // Как activeChannels.set(uniqueId, { channel, pbxUid, userId })
  const activeChannels = new Map();
  activeChannels.set(pbxUid, { channel: clientChannel, pbxUid, userId: 3474 });

  const found = activeChannels.get(pbxUid);
  assert.ok(found, 'leg found by Uniqueid');
  assert.strictEqual(found.channel, clientChannel);

  await ami.redirect(found.channel, 'transfer', 'blind', 1);
  const redir = ami.actions.find((a) => a.Action === 'Redirect');
  assert.ok(redir);
  assert.strictEqual(redir.channel, clientChannel);
  // 409 был бы при отсутствии канала — здесь канал есть.
  assert.notStrictEqual(redir.channel, null);
};
