'use strict';
/**
 * Тесты: определение РЕАЛЬНО ответившего при параллельном обзвоне (19.11.2026).
 *
 * Жалоба: «Это девушка звонила, какой Олег? И ответил не Андросов, а задача
 * упала мне и в журнале я».
 *
 * Причина: markCallAnswered писал того, кто нажал кнопку в CRM, а не того,
 * кто снял трубку. Asterisk 19.11.2026 14:16:22:
 *   PJSIP/u3460-000000a6 answered PJSIP/mango-trunk-000000a4
 * то есть ответил Хосе (3460), а в базе записался Андросов (3474).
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

// ── Структура ──

test('pickAnsweredOperator объявлена', () => {
  assert.ok(/function pickAnsweredOperator/.test(src));
});

test('/call/answer использует pickAnsweredOperator', () => {
  const block = src.slice(src.indexOf("url.pathname === '/call/answer'"), src.indexOf("url.pathname === '/call/answer'") + 3200);
  assert.ok(/pickAnsweredOperator/.test(block), 'вызов есть');
  assert.ok(/finalUserId/.test(block), 'итоговый пользователь вычисляется');
});

test('body.user_id остаётся запасным вариантом', () => {
  const block = src.slice(src.indexOf("url.pathname === '/call/answer'"), src.indexOf("url.pathname === '/call/answer'") + 3200);
  assert.ok(/answeredBy \|\| body\.user_id/.test(block), 'fallback на нажавшего');
});

// ── Логика (копия для проверки) ──

function pick(channels, legs) {
  const norm = (s) => String(s || '');
  const arr = Array.isArray(channels) ? channels : [];
  const legList = Array.isArray(legs) ? legs : [];
  for (const ch of arr) {
    const state = norm(ch.ChannelStateDesc || ch.ChannelState);
    const isUp = /^up$/i.test(state) || state === '6';
    if (!isUp) continue;
    const name = norm(ch.Channel);
    for (const l of legList) {
      if (norm(l.target_type) !== 'webrtc') continue;
      const sip = norm(l.target_addr);
      if (sip && (name === 'PJSIP/' + sip || name.indexOf('PJSIP/' + sip + '-') === 0)) {
        return { userId: l.user_id || null, targetType: 'webrtc', viaAmi: true };
      }
    }
    const digits = name.replace(/\D/g, '');
    const isClientTrunk = /^PJSIP\/mango-trunk-/i.test(name);
    if (!isClientTrunk && digits && !/^PJSIP\/u\d+/.test(name)) {
      for (const l of legList) {
        if (norm(l.target_type) === 'webrtc') continue;
        const tail = norm(l.target_addr).replace(/\D/g, '').slice(-10);
        if (tail && digits.endsWith(tail)) {
          return { userId: l.user_id || null, targetType: norm(l.target_type) || 'mobile', viaAmi: true };
        }
      }
    }
  }
  if (legList.length === 1 && legList[0].user_id) {
    return { userId: legList[0].user_id, targetType: norm(legList[0].target_type), viaAmi: false };
  }
  return null;
}

test('реальный случай 14:16 — отвечает Хосе в браузере, не Андросов', () => {
  // AMI в момент разговора: канал u3460 поднят, мобильный уже отменён.
  const channels = [
    { Channel: 'PJSIP/u3460-000000a6', ChannelStateDesc: 'Up' },
    { Channel: 'PJSIP/mango-trunk-000000a4', ChannelStateDesc: 'Up' },
  ];
  const legs = [
    { target_type: 'mobile', target_addr: '79160614809', user_id: 3474 },
    { target_type: 'webrtc', target_addr: 'u3460', user_id: 3460 },
  ];
  const r = pick(channels, legs);
  assert.ok(r, 'ответивший определён');
  assert.strictEqual(r.userId, 3460, 'это Хосе, а не нажавший 3474');
  assert.strictEqual(r.targetType, 'webrtc');
});

test('отвечает дежурный на мобильном: канал неотличим от клиентского', () => {
  // В Asterisk мобильное плечо оператора и плечо клиента выглядят одинаково
  // (PJSIP/mango-trunk-xxxx). Поэтому надёжно определить ответившего по AMI
  // можно ТОЛЬКО для браузерных плеч (PJSIP/u<id>-*). Для мобильного
  // работает резерв: если плечо одно — это его владелец.
  const r = pick([], [{ target_type: 'mobile', target_addr: '79160614809', user_id: 3474 }]);
  assert.ok(r, 'определился через единственное плечо');
  assert.strictEqual(r.userId, 3474);
  assert.strictEqual(r.targetType, 'mobile');
  assert.strictEqual(r.viaAmi, false, 'не по AMI, а по плечам');
});

test('клиентский канал не принимается за оператора', () => {
  // PJSIP/mango-trunk-000000a4 — это ВХОДЯЩАЯ линия клиента, не сотрудник.
  // Раньше он мог быть принят за ответившего мобильного (дефект).
  const channels = [
    { Channel: 'PJSIP/mango-trunk-000000a4', ChannelStateDesc: 'Up' },
    { Channel: 'PJSIP/u3460-000000a6', ChannelStateDesc: 'Up' },
  ];
  const legs = [
    { target_type: 'mobile', target_addr: '79160614809', user_id: 3474 },
    { target_type: 'webrtc', target_addr: 'u3460', user_id: 3460 },
  ];
  const r = pick(channels, legs);
  assert.strictEqual(r.userId, 3460, 'браузерное плечо, а не транк клиента');
});

test('одно плечо и AMI молчит — берём владельца плеча', () => {
  const r = pick([], [{ target_type: 'mobile', target_addr: '79160614809', user_id: 3474 }]);
  assert.strictEqual(r.userId, 3474);
  assert.strictEqual(r.viaAmi, false);
});

test('несколько плеч и AMI молчит — не выдумываем', () => {
  const r = pick([], [
    { target_type: 'mobile', target_addr: '79160614809', user_id: 3474 },
    { target_type: 'webrtc', target_addr: 'u3460', user_id: 3460 },
  ]);
  assert.strictEqual(r, null, 'лучше оставить нажавшего, чем угадать неверно');
});

test('канал Down не считается ответившим', () => {
  const channels = [
    { Channel: 'PJSIP/u3460-000000a6', ChannelStateDesc: 'Down' },
    { Channel: 'PJSIP/u3472-000000a7', ChannelStateDesc: 'Ringing' },
  ];
  const legs = [
    { target_type: 'webrtc', target_addr: 'u3460', user_id: 3460 },
    { target_type: 'webrtc', target_addr: 'u3472', user_id: 3472 },
  ];
  assert.strictEqual(pick(channels, legs), null);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
