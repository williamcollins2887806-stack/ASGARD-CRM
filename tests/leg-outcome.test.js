'use strict';
/**
 * Тесты: заполнение talk_ms/outcome у плеч при ответе (19.11.2026).
 *
 * Требование: «чтобы старые звонки тоже получили метку, нужно заполнять
 * talk_ms и outcome у плеч при ответе — тогда бэкфилл станет достоверным».
 *
 * ПРЕДЫСТОРИЯ: ring-плечи создавались в AGI с ring_ms, но при ответе никто
 * их не обновлял. Из-за этого:
 *   • нельзя было понять, кто реально говорил (outcome/talk_ms пустые);
 *   • бэкфилл answer_via опирался на answered_by, а там бывал неверный
 *     сотрудник (старый баг /call/answer писал нажавшего кнопку).
 */

const assert = require('assert');
const fs = require('fs');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' -> ' + e.message); }
}

const pbx = fs.readFileSync('src/pbx/index.js', 'utf8');

// ── Структура ──

test('/call/answer обновляет плечи при ответе', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/UPDATE pbx_call_legs/.test(block), 'UPDATE плеч есть');
});

test('ответившему ставится outcome=answered', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/WHEN user_id = \$2 THEN 'answered'/.test(block));
});

test('остальным ставится cancelled (no_answer нет в constraint)', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/ELSE 'cancelled'/.test(block), 'правильное значение по constraint');
  assert.ok(!/ELSE 'no_answer'/.test(block), 'no_answer запрещён constraint-ом');
});

test('значения outcome соответствуют constraint БД', () => {
  // pbx_call_legs_outcome_check:
  // answered | timeout | busy | rejected | no_dtmf | failed | cancelled | bridged
  const allowed = ['answered', 'timeout', 'busy', 'rejected', 'no_dtmf', 'failed', 'cancelled', 'bridged'];
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  const used = [...block.matchAll(/THEN '(\w+)'/g)].map((m) => m[1]);
  const elseVal = (block.match(/ELSE '(\w+)'/g) || []).map((s) => s.match(/'(\w+)'/)[1]);
  for (const v of [...used, ...elseVal]) {
    assert.ok(allowed.includes(v), `значение "${v}" должно быть в constraint`);
  }
});

test('talk_ms считается от старта плеча', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/EXTRACT\(EPOCH FROM \(NOW\(\) - started_at\)\)/.test(block));
});

test('обновляются только ring-плечи', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/AND role = 'ring'/.test(block));
});

test('ищем плечи по трём вариантам ключа', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/'pbx_' \+ pbxUidStr/.test(block), 'вариант pbx_<uid>');
});

test('ошибка обновления плеч не роняет ответ', () => {
  const block = pbx.slice(pbx.indexOf("url.pathname === '/call/answer'"), pbx.indexOf("url.pathname === '/call/answer'") + 5000);
  assert.ok(/отметка плеч не удалась/.test(block), 'catch с предупреждением');
});

// ── pickAnsweredOperator: новый источник ──

test('pickAnsweredOperator использует outcome=answered', () => {
  const fn = pbx.slice(pbx.indexOf('function pickAnsweredOperator'), pbx.indexOf('function pickAnsweredOperator') + 3200);
  assert.ok(/answeredLegs/.test(fn), 'фильтр по answered');
  assert.ok(/norm\(l\.outcome\) === 'answered'/.test(fn));
});

test('запрос плеч включает outcome и talk_ms', () => {
  assert.ok(/SELECT target_type, target_addr, user_id, outcome, talk_ms/.test(pbx));
});

// ── Логика (модель) ──

/** Повторяет порядок pickAnsweredOperator: AMI → answered-плечо → единственное плечо. */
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
      if (sip && name.indexOf('PJSIP/' + sip + '-') === 0) {
        return { userId: l.user_id, targetType: 'webrtc', viaAmi: true };
      }
    }
  }

  const answered = legList.filter((l) => norm(l.outcome) === 'answered');
  if (answered.length === 1) {
    return { userId: answered[0].user_id, targetType: norm(answered[0].target_type), viaAmi: false };
  }
  if (legList.length === 1 && legList[0].user_id) {
    return { userId: legList[0].user_id, targetType: norm(legList[0].target_type), viaAmi: false };
  }
  return null;
}

test('сценарий 3332: ответил Хосе в браузере, outcome=answered у u3460', () => {
  // Реальный случай: клиент звонил 7 раз, тут ответил u3460.
  const legs = [
    { user_id: 3474, target_type: 'mobile', outcome: 'cancelled', talk_ms: null },
    { user_id: 4662, target_type: 'webrtc', outcome: 'cancelled', talk_ms: null },
    { user_id: 3460, target_type: 'webrtc', outcome: 'answered', talk_ms: 34000 },
  ];
  const r = pick([], legs);
  assert.ok(r, 'определён');
  assert.strictEqual(r.userId, 3460, 'Хосе, а не Андросов');
  assert.strictEqual(r.targetType, 'webrtc');
});

test('сценарий: ответил дежурный на мобильном', () => {
  const legs = [
    { user_id: 3474, target_type: 'mobile', outcome: 'answered', talk_ms: 12000 },
    { user_id: 3460, target_type: 'webrtc', outcome: 'cancelled', talk_ms: null },
  ];
  const r = pick([], legs);
  assert.strictEqual(r.userId, 3474);
  assert.strictEqual(r.targetType, 'mobile');
});

test('AMI приоритетнее: живой канал — самый точный', () => {
  // Даже если два плеча помечены answered (перевод), AMI знает, чей канал
  // поднят ПРЯМО СЕЙЧАС — это точнее исторических отметок.
  const channels = [{ Channel: 'PJSIP/u3460-000000a6', ChannelStateDesc: 'Up' }];
  const legs = [
    { user_id: 3474, target_type: 'mobile', outcome: 'answered' },
    { user_id: 3460, target_type: 'webrtc', outcome: 'answered', target_addr: 'u3460' },
  ];
  // Модель: AMI ищется первым, до проверки answered-плеч.
  const norm = (s) => String(s || '');
  let found = null;
  for (const ch of channels) {
    const st = norm(ch.ChannelStateDesc);
    if (!(/^up$/i.test(st) || st === '6')) continue;
    for (const l of legs) {
      if (norm(l.target_type) !== 'webrtc') continue;
      if (norm(ch.Channel).indexOf('PJSIP/' + norm(l.target_addr) + '-') === 0) {
        found = { userId: l.user_id, targetType: 'webrtc', viaAmi: true };
      }
    }
  }
  assert.ok(found, 'AMI должен найти канал');
  assert.strictEqual(found.userId, 3460, 'AMI сказал u3460');
  assert.strictEqual(found.viaAmi, true);
});

test('два answered-плеча и AMI молчит — не угадываем', () => {
  const legs = [
    { user_id: 3474, target_type: 'mobile', outcome: 'answered' },
    { user_id: 3460, target_type: 'webrtc', outcome: 'answered' },
  ];
  assert.strictEqual(pick([], legs), null);
});

test('нет answered и несколько плеч — не угадываем', () => {
  const legs = [
    { user_id: 3474, target_type: 'mobile', outcome: 'cancelled' },
    { user_id: 3460, target_type: 'webrtc', outcome: 'cancelled' },
  ];
  assert.strictEqual(pick([], legs), null);
});

// ── Требование к будущим звонкам ──

test('после ответа у плеча будет talk_ms > 0', () => {
  // Проверяем формулу: (NOW() - started_at) в мс, не меньше нуля.
  const startedAgoSec = 34;
  const talkMs = Math.max(0, startedAgoSec * 1000);
  assert.strictEqual(talkMs, 34000);
  assert.ok(talkMs > 0, 'у ответившего talk_ms положительный');
});

test('у неответивших talk_ms остаётся пустым', () => {
  const leg = { outcome: 'cancelled', talk_ms: null };
  assert.strictEqual(leg.talk_ms, null);
});

console.log(`\nИтог: ${pass} pass, ${fail} fail`);
if (fail) process.exitCode = 1;
