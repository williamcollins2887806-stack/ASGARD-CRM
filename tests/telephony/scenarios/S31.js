'use strict';

const assert = require('assert');
const { MockAmi } = require('./_mocks');

module.exports.id = 'S31';

/**
 * Blind-перевод на коллегу в браузере: Redirect на плечо АБОНЕНТА.
 * Эмуляция AMI-действий (без живого Asterisk).
 */
module.exports.run = async function run() {
  const ami = new MockAmi();
  const subscriber = 'PJSIP/mango-trunk-abc';
  const targetSip = 'u10';
  await ami.setVar(subscriber, 'TRANSFER_DIAL', `PJSIP/${targetSip}`);
  await ami.setVar(subscriber, 'TRANSFER_TIMEOUT', '25');
  await ami.redirect(subscriber, 'transfer', 'blind', 1);
  const redir = ami.actions.find((a) => a.Action === 'Redirect');
  assert.ok(redir, 'Redirect issued');
  assert.strictEqual(redir.channel, subscriber, 'redirect subscriber leg, not operator');
  assert.strictEqual(redir.context, 'transfer');
  assert.strictEqual(redir.exten, 'blind');
};
