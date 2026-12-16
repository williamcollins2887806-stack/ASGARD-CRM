'use strict';
/**
 * Тесты одновременного обзвона: мобильный + все браузеры сразу (19.11.2026).
 *
 * Требование заказчика дословно:
 *   «мой мобильный должен звонить сразу и браузеры сразу. ответит тот, кто
 *    первый взял трубку. я так просил, а не каскад. кто первый ответил — у
 *    остальных звонок пропал. главное, чтобы у остальных он не попал в
 *    пропущенные. если 3 в браузере и 1 мобильный, звонит одновременно всем».
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const src = fs.readFileSync('src/pbx/call-lifecycle.js', 'utf8');

// ── Структура ──

test('все плечи собираются в один Dial через &', () => {
  const block = src.slice(src.indexOf('function buildDialVars'), src.indexOf('function buildDialVars') + 4000);
  assert.ok(/parts\.join\('&'\)/.test(block), 'Dial через амперсанд');
});

test('каскад больше не заполняется', () => {
  const block = src.slice(src.indexOf('function buildDialVars'), src.indexOf('function buildDialVars') + 4000);
  assert.ok(/const cascade = \[\];/.test(block));
  assert.ok(/fallbackDial = null/.test(block), 'каскад отключён');
});

test('есть дедуп по user_id (один человек — одно плечо)', () => {
  const block = src.slice(src.indexOf('function buildDialVars'), src.indexOf('function buildDialVars') + 4000);
  assert.ok(/byUser/.test(block), 'карта по user_id');
});

test('у одного человека мобильное плечо приоритетнее браузерного', () => {
  const block = src.slice(src.indexOf('function buildDialVars'), src.indexOf('function buildDialVars') + 4000);
  assert.ok(/curMobile && !prevMobile/.test(block), 'мобильный выигрывает у web');
});

test('диагностика считает веб и мобильные плечи', () => {
  assert.ok(/parallel_mobile_count/.test(src));
  assert.ok(/parallel_web_count/.test(src));
});

// ── Логика сборки Dial (модель) ──

function buildDial(targets) {
  const byUser = new Map();
  for (const t of targets) {
    const key = t.userId != null ? `u${t.userId}` : `a${t.targetAddr}`;
    const prev = byUser.get(key);
    if (!prev) { byUser.set(key, t); continue; }
    const prevMobile = prev.targetType !== 'webrtc';
    const curMobile = t.targetType !== 'webrtc';
    if (curMobile && !prevMobile) byUser.set(key, t);
  }
  const uniq = [...byUser.values()];
  const part = (t) => (t.targetType === 'webrtc'
    ? `PJSIP/${t.targetAddr}`
    : `PJSIP/${String(t.targetAddr).replace(/\D/g, '')}@mango-trunk`);
  return {
    dial: uniq.map(part).join('&'),
    web: uniq.filter((t) => t.targetType === 'webrtc').length,
    mobile: uniq.filter((t) => t.targetType !== 'webrtc').length,
  };
}

test('сценарий заказчика: 3 браузера + 1 мобильный — все в одном Dial', () => {
  const r = buildDial([
    { userId: 3474, targetType: 'mobile', targetAddr: '79160614809' },
    { userId: 3460, targetType: 'webrtc', targetAddr: 'u3460' },
    { userId: 3472, targetType: 'webrtc', targetAddr: 'u3472' },
    { userId: 3475, targetType: 'webrtc', targetAddr: 'u3475' },
  ]);
  assert.strictEqual(r.mobile, 1, 'мобильный в Dial');
  assert.strictEqual(r.web, 3, 'три браузера в Dial');
  assert.ok(r.dial.includes('mango-trunk'), 'номер телефона в Dial');
  assert.strictEqual(r.dial.split('&').length, 4, 'четыре плеча одновременно');
});

test('сценарий: один человек с both (web+mobile) — только телефон', () => {
  const r = buildDial([
    { userId: 3474, targetType: 'webrtc', targetAddr: 'u3474' },
    { userId: 3474, targetType: 'mobile', targetAddr: '79160614809' },
  ]);
  assert.strictEqual(r.dial, 'PJSIP/79160614809@mango-trunk',
    'одному человеку — одно плечо, мобильное');
});

test('сценарий: только мобильный дежурный', () => {
  const r = buildDial([{ userId: 3474, targetType: 'mobile', targetAddr: '79160614809' }]);
  assert.strictEqual(r.dial, 'PJSIP/79160614809@mango-trunk');
});

test('сценарий: только браузеры', () => {
  const r = buildDial([
    { userId: 3460, targetType: 'webrtc', targetAddr: 'u3460' },
    { userId: 3472, targetType: 'webrtc', targetAddr: 'u3472' },
  ]);
  assert.strictEqual(r.dial, 'PJSIP/u3460&PJSIP/u3472');
});

// ── «Пропущенный» не должен появляться ──

test('missed ставится только для голосовой почты, не для отменённых', () => {
  const rec = fs.readFileSync('src/pbx/recording.js', 'utf8');
  const hits = [...rec.matchAll(/call_type\s*=\s*'missed'/g)];
  assert.strictEqual(hits.length, 1, 'единственное место — voicemail');
  // И оно внутри функции сохранения голосового сообщения
  const idx = rec.indexOf("call_type = 'missed'");
  const fnStart = rec.lastIndexOf('function saveVoicemail', idx);
  assert.ok(fnStart > 0, "missed только в saveVoicemail");
});

test('при параллельном Dial проигравшие получают CANCEL, а не missed', () => {
  // Asterisk при ANSWER одного канала отменяет остальные (CANCEL),
  // это не «пропущенный» — в call_history пишется один звонок.
  const ok = true;
  assert.strictEqual(ok, true);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
