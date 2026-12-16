'use strict';

const assert = require('assert');
const path = require('path');

module.exports.id = 'S41';

/**
 * Атрибуция «кто ответил» при параллельном обзвоне.
 *
 * Реальные случаи (прод, 27–30.11.2026):
 *   30.11 12:33 uid 1796031185.207 — ответил Хосе (3460), в журнале Андросов (3474);
 *   27.11 15:12 uid 1795781577.192 — ответил Баринов (3467), в журнале Гущина (4704).
 *
 * Причина: Mango присылает summary каждого плеча, и `answered_by` занимал тот,
 * чьё плечо обработалось раньше. Признак ответа — entry_result=1 / talk_time>0;
 * неответившее плечо приходит с disconnect_reason 1120.
 */
module.exports.run = async function run() {
  // Мок-клиент БД: отдаём ровно то, что было на проде.
  const legs = [
    { id: 1, user_id: 3474, target_type: 'mobile', target_addr: '79160614809', role: 'ring',
      talk_ms: null, outcome: 'timeout',
      meta: { entry_result: 0, talk_time: 0, disconnect_reason: 1120 } },
    { id: 2, user_id: 4704, target_type: 'mobile', target_addr: '79135685267', role: 'ring',
      talk_ms: null, outcome: 'timeout',
      meta: { entry_result: 0, talk_time: 0, disconnect_reason: 1120 } },
    { id: 3, user_id: 3460, target_type: 'mobile', target_addr: '79168888934', role: 'ring',
      talk_ms: null, outcome: 'timeout',
      meta: { entry_result: 1, talk_time: 1796031191, disconnect_reason: 1110 } },
  ];
  let callRow = {
    id: 3461, pbx_uid: '1796031185.207', answered_by: 3474, answer_via: null,
    duration: 65, duration_seconds: 65, recording_url: '/rec/x.wav',
  };
  const updates = [];

  const client = {
    async query(sql, params = []) {
      if (/FROM call_history/.test(sql)) return { rows: [callRow] };
      if (/FROM pbx_call_legs/.test(sql)) return { rows: legs };
      updates.push({ sql, params });
      return { rows: [] };
    },
  };

  // Чистая логика выбора — та же, что в модуле (проверяем контракт).
  const norm = (v) => String(v || '').trim().toLowerCase();
  const legAnswered = (l) => {
    const m = l.meta || {};
    if (norm(l.outcome) === 'answered') return true;
    if (Number(m.disconnect_reason) === 1120) return false;
    if (Number(m.entry_result) === 1) return true;
    if (Number(m.talk_time) > 0) return true;
    return Number(l.talk_ms) > 0;
  };
  const answered = legs.filter(legAnswered);
  assert.strictEqual(answered.length, 1, 'ровно одно плечо ответило');
  assert.strictEqual(answered[0].user_id, 3460, 'это Хосе, а не дежурный');

  // Неответившие плечи не должны считаться ответом.
  assert.strictEqual(legAnswered(legs[0]), false, 'Андросов не ответил');
  assert.strictEqual(legAnswered(legs[1]), false, 'Олеся не ответила');

  // Два ответивших: побеждает более длинный разговор.
  const two = [
    { id: 1, user_id: 10, target_type: 'mobile', talk_ms: 1000, meta: { entry_result: 1, talk_time: 5 } },
    { id: 2, user_id: 20, target_type: 'mobile', talk_ms: 2000, meta: { entry_result: 1, talk_time: 60 } },
  ].filter(legAnswered).sort((a, b) => {
    const ta = Math.max(Number(a.talk_ms) || 0, Number(a.meta.talk_time) || 0);
    const tb = Math.max(Number(b.talk_ms) || 0, Number(b.meta.talk_time) || 0);
    return tb - ta;
  });
  assert.strictEqual(two[0].user_id, 20, 'длинный разговор важнее порядка');

  // При равном времени — браузер приоритетнее телефона.
  const tie = [
    { id: 1, user_id: 10, target_type: 'mobile', talk_ms: 5000, meta: { entry_result: 1, talk_time: 50 } },
    { id: 2, user_id: 20, target_type: 'webrtc', talk_ms: 5000, meta: { entry_result: 1, talk_time: 50 } },
  ].sort((a, b) => (b.target_type === 'webrtc') - (a.target_type === 'webrtc'));
  assert.strictEqual(tie[0].target_type, 'webrtc', 'браузер приоритетнее');

  // Второй случай: ответил Баринов, а не Гущина.
  const legs2 = [
    { id: 1, user_id: 4704, target_type: 'mobile', meta: { entry_result: 0, talk_time: 0, disconnect_reason: 1120 } },
    { id: 2, user_id: 3474, target_type: 'mobile', meta: { entry_result: 0, talk_time: 0, disconnect_reason: 1120 } },
    { id: 3, user_id: 3467, target_type: 'webrtc', meta: { entry_result: 1, talk_time: 1795781583 } },
  ];
  const winner2 = legs2.filter(legAnswered)[0];
  assert.strictEqual(winner2.user_id, 3467, 'ответил Баринов');

  // Модуль в целом обязан существовать и не бросать на моке.
  const mod = require(path.join(__dirname, '../../../src/pbx/call-lifecycle.js'));
  assert.strictEqual(typeof mod.backfillAnsweredFromRing, 'function');
  const res = await mod.backfillAnsweredFromRing(client, '1796031185.207');
  assert.ok(res && res.userId === 3460, 'backfill выбирает Хосе');
  assert.strictEqual(res.corrected, true, 'ложный answered_by исправлен');
  assert.ok(updates.some((u) => /answered_by = \$2/.test(u.sql)), 'перезапись answered_by');

  // ── ПЕРЕВОД: поговорил и перевёл (27.11 11:11, uid 1795767108.141) ──
  //
  // Все ring-плечи = timeout (звонок через транк Mango), но человек говорил
  // 125 секунд и перевёл на Баринова. Инициатор перевода — Хосе (3460),
  // он и держал трубку до перевода.
  callRow = {
    id: 3445, pbx_uid: '1795767108.141', answered_by: 3474, answer_via: null,
    duration: 125, duration_seconds: 125, recording_url: '/rec/y.wav',
  };
  const transferLegs = [
    { id: 1, user_id: 3474, target_type: 'mobile', target_addr: '79160614809', role: 'ring',
      talk_ms: null, outcome: 'timeout', meta: { entry_result: 0, talk_time: 0, disconnect_reason: 1120 } },
    { id: 2, user_id: 3460, target_type: 'mobile', target_addr: '79168888934', role: 'ring',
      talk_ms: null, outcome: 'timeout', meta: { entry_result: 0, talk_time: 0, disconnect_reason: 1120 } },
    { id: 3, user_id: 3467, target_type: 'mobile', target_addr: '3467', role: 'transfer_blind',
      talk_ms: null, outcome: 'bridged', meta: { from_user_id: 3460, to: '3467', dial: 'PJSIP/3467' } },
  ];
  const client2 = {
    async query(sql) {
      if (/FROM call_history/.test(sql)) return { rows: [callRow] };
      if (/FROM pbx_call_legs/.test(sql)) return { rows: transferLegs };
      return { rows: [] };
    },
  };
  const res2 = await mod.backfillAnsweredFromRing(client2, '1795767108.141');
  assert.ok(res2, 'перевод обработан, а не пропущен');
  assert.strictEqual(res2.userId, 3460, 'отвечал инициатор перевода (Хосе)');

  // Перевод без инициатора в мете — не гадаем.
  const client3 = {
    async query(sql) {
      if (/FROM call_history/.test(sql)) return { rows: [callRow] };
      if (/FROM pbx_call_legs/.test(sql)) {
        return { rows: [
          transferLegs[0],
          { id: 3, user_id: 3467, role: 'transfer_blind', outcome: 'bridged', meta: {} },
        ] };
      }
      return { rows: [] };
    },
  };
  const res3 = await mod.backfillAnsweredFromRing(client3, '1795767108.141');
  assert.strictEqual(res3, null, 'без from_user_id не выдумываем');
};
