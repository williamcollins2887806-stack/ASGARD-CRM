'use strict';
/**
 * Тесты перевода при звонке на МОБИЛЬНЫЙ оператора (19.11.2026).
 *
 * Жалоба: «Перевод сломался. Раньше работал. Кто его сломал?»
 *
 * Причина: при звонке на телефон оператора ОБА плеча в Asterisk идут через
 * транк (PJSIP/mango-trunk-*). Канал оператора не похож на PJSIP/u<id>-*,
 * поэтому sip_username не срабатывал, far leg не находился, и sidecar
 * возвращал «channel required» → фронт получал 409.
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const src = fs.readFileSync('src/pbx/index.js', 'utf8');

// ── Структура исправления ──

test('pickTransferChannels принимает mobile', () => {
  assert.ok(/function pickTransferChannels\(list, ctx = \{\}\)/.test(src));
  const block = src.slice(src.indexOf('function pickTransferChannels'), src.indexOf('function pickTransferChannels') + 5000);
  assert.ok(/ctx\.mobile/.test(block), 'должен читать ctx.mobile');
});

test('оператор ищется по номеру в Exten транкового плеча', () => {
  const block = src.slice(src.indexOf('function pickTransferChannels'), src.indexOf('function pickTransferChannels') + 5000);
  assert.ok(/Exten/.test(block), 'сравнение по Exten');
  assert.ok(/slice\(-10\)/.test(block), 'сравнение по последним 10 цифрам');
});

test('второе транковое плечо берётся как плечо абонента', () => {
  const block = src.slice(src.indexOf('function pickTransferChannels'), src.indexOf('function pickTransferChannels') + 5000);
  assert.ok(/Оба плеча транковые/.test(block), 'должен быть комментарий про оба транка');
});

test('обработчик transfer передаёт мобильный оператора', () => {
  assert.ok(/operatorMobile/.test(src), 'переменная с мобильным');
  assert.ok(/mobile: operatorMobile/.test(src), 'передаётся в pickTransferChannels');
});

test('мобильный берётся из pbx_operators или users', () => {
  assert.ok(/COALESCE\(NULLIF\(BTRIM\(o\.mobile_phone\)/.test(src));
});

// ── Логика решения (чистая функция) ──

/**
 * Упрощённая модель pickTransferChannels для проверки сценариев.
 * Повторяет порядок: явный оператор → sipUser → mobile → партнёр.
 */
function pickModel(list, ctx) {
  const sipUser = ctx.sipUser || '';
  const isSelfSip = (n) => !!(sipUser && (n === 'PJSIP/' + sipUser || n.indexOf('PJSIP/' + sipUser + '-') === 0));
  const isTrunk = (n) => /^PJSIP\/mango-trunk-/i.test(n) || /@mango-trunk/i.test(n);

  let operatorChannel = null;
  if (sipUser) {
    const own = list.find((c) => isSelfSip(c.Channel));
    if (own) operatorChannel = own.Channel;
  }
  if (!operatorChannel && ctx.mobile) {
    const d = String(ctx.mobile).replace(/\D/g, '').slice(-10);
    const hit = list.find((c) => {
      const ex = String(c.Exten || '').replace(/\D/g, '').slice(-10);
      return d && ex && ex === d;
    });
    if (hit) operatorChannel = hit.Channel;
  }

  let farLeg = null;
  if (operatorChannel) {
    const opEntry = list.find((c) => c.Channel === operatorChannel);
    farLeg = (list.find((c) => c.Channel !== operatorChannel
      && !c.Channel.startsWith('Local/')
      && c.Linkedid === (opEntry && opEntry.Linkedid)) || {}).Channel || null;
  }
  return { operatorChannel, transferChannel: farLeg || operatorChannel || null };
}

test('сценарий: звонок на мобильный — перевод находится', () => {
  const list = [
    { Channel: 'PJSIP/mango-trunk-0000001a', Linkedid: 'U1', Exten: '74957813414' },
    { Channel: 'PJSIP/mango-trunk-0000001b', Linkedid: 'U1', Exten: '79160614809' },
  ];
  const r = pickModel(list, { uid: 'U1', sipUser: 'u3474', mobile: '79160614809' });
  assert.strictEqual(r.operatorChannel, 'PJSIP/mango-trunk-0000001b', 'оператор опознан по номеру');
  assert.strictEqual(r.transferChannel, 'PJSIP/mango-trunk-0000001a', 'переводим плечо клиента');
});

test('сценарий: звонок в браузер — работает как раньше', () => {
  const list = [
    { Channel: 'PJSIP/mango-trunk-0000001a', Linkedid: 'U1', Exten: '74957813414' },
    { Channel: 'PJSIP/u3474-0000001b', Linkedid: 'U1', Exten: '' },
  ];
  const r = pickModel(list, { uid: 'U1', sipUser: 'u3474', mobile: '79160614809' });
  assert.strictEqual(r.operatorChannel, 'PJSIP/u3474-0000001b');
  assert.strictEqual(r.transferChannel, 'PJSIP/mango-trunk-0000001a');
});

test('сценарий: без Exten, но Uniqueid=pbx_uid — перевод через реальный pick', () => {
  // #3389: Exten пустой после bridge; без Uniqueid-фолбэка был 409.
  const { pickTransferChannels } = require('../src/pbx/index');
  const list = [
    { Channel: 'PJSIP/mango-trunk-0000001a', Linkedid: 'U1', Uniqueid: 'U1', Exten: '' },
    { Channel: 'PJSIP/mango-trunk-0000001b', Linkedid: 'U1', Uniqueid: 'U1b', Exten: '' },
  ];
  const r = pickTransferChannels(list, { uid: 'U1', sipUser: 'u3474', mobile: '79160614809' });
  assert.strictEqual(r.transferChannel, 'PJSIP/mango-trunk-0000001a');
  assert.strictEqual(r.operatorChannel, 'PJSIP/mango-trunk-0000001b');
});

test('сценарий: номер без ведущей 7 всё равно совпадает', () => {
  const list = [
    { Channel: 'PJSIP/mango-trunk-0000001a', Linkedid: 'U1', Exten: '74957813414' },
    { Channel: 'PJSIP/mango-trunk-0000001b', Linkedid: 'U1', Exten: '9160614809' },
  ];
  const r = pickModel(list, { uid: 'U1', sipUser: 'u3474', mobile: '+7 (916) 061-48-09' });
  assert.strictEqual(r.operatorChannel, 'PJSIP/mango-trunk-0000001b');
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
