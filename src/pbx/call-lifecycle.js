'use strict';

/**
 * Р–РёР·РЅРµРЅРЅС‹Р№ С†РёРєР» PBX-Р·РІРѕРЅРєР°: dial string, call_history, pbx_call_legs, NOTIFY.
 * Р‘РµР· Р·Р°РіР»СѓС€РµРє вЂ” РєР°Р¶РґС‹Р№ С€Р°Рі РїРёС€РµС‚ СЂРµР°Р»СЊРЅС‹Рµ side-effects РІ Р‘Р”.
 */

const { buildRingPlan } = require('./dial-engine');

function digitsOnly(s) {
  return String(s || '').replace(/\D/g, '');
}

/**
 * РћРґРёРЅ target в†’ Asterisk Dial() tech/resource.
 * webrtc в†’ PJSIP/<sip_username>
 * mobile в†’ Local/<digits>@asgard-mobile-confirm (РЅР°Р¶Р°С‚СЊ 1)
 */
function targetToDialPart(target) {
  if (!target || !target.targetAddr) return null;
  if (target.targetType === 'webrtc') {
    return `PJSIP/${target.targetAddr}`;
  }
  const d = digitsOnly(target.targetAddr);
  if (!d) return null;
  // ⚠️ Без Local/@asgard-mobile-confirm (инцидент 10.10.2026).
  // Раньше мобильный набор шёл через звено подтверждения:
  //   Local/<d>@asgard-mobile-confirm → Dial(...,25,gU(confirm-press-1))
  //                                     + Read(DTMF_CONFIRM,...,5)
  // Это давало 25+5 = 30 секунд ожидания перед вызовом у абонента
  // («жду 30 сек, потом звонок идёт»). Подтверждение нажатием нужно для
  // ВХОДЯЩИХ на мобильный, а исходящий из CRM должен соединять сразу:
  // оператор уже нажал кнопку. Поднимаем плечо напрямую через транк.
  return `PJSIP/${d}@mango-trunk`;
}

/**
 * @param {Array} targets вЂ” РёР· buildRingPlan
 * @param {object} cfg
 * @returns {{ dialString: string, ringTimeout: number, firstTarget: object|null, cascade: Array }}
 */
function buildDialVars(targets, cfg) {
  const list = Array.isArray(targets) ? targets.filter(Boolean) : [];
  // ══════════════════════════════════════════════════════════════════════
  // ВСЕ ОДНОВРЕМЕННО (требование 19.11.2026, дословно):
  //   «мой мобильный должен звонить сразу и браузеры сразу. ответит тот,
  //    кто первый взял трубку. я так просил, а не каскад. кто первый
  //    ответил — у остальных звонок пропал. главное, чтобы у остальных он
  //    не попал в пропущенные. если 3 в браузере и 1 мобильный — звонит
  //    одновременно всем, и кто первый ответит, тот и говорит».
  //
  // Asterisk это умеет нативно: Dial(PJSIP/u1&PJSIP/u2&PJSIP/79…@mango-trunk)
  // — все каналы звонят параллельно, при первом ANSWER остальные получают
  // CANCEL (не «пропущенный», а отменённый). Победитель соединяется с клиентом.
  //
  // ЧТО БЫЛО НЕ ТАК РАНЬШЕ (и почему это ломалось):
  //  - V442 (27.10) сделал параллель ТОЛЬКО для браузеров, а мобильные уносил
  //    в каскад. Причина тогда была верная: у ОДНОГО оператора с
  //    receive_mode='both' звонок шёл и в браузер, и на его же телефон —
  //    «ответил на телефоне, не сбрасывает».
  //  - Но с дежурным это дало баг 19.11: при двух браузерах Dial уходил
  //    только им, а телефон дежурного ждал в каскаде 25 секунд. Клиент
  //    сбрасывал за 9 — телефон не звонил вовсе.
  //
  // РЕШЕНИЕ: параллелим всех, НО убираем дубль для одного и того же человека:
  // если у оператора в плане есть и webrtc-, и mobile-плечо (receive_mode
  // 'both'), оставляем ТОЛЬКО одно — приоритет мобильному, потому что
  // оператор сам сказал, что отвечает с телефона.
  // ══════════════════════════════════════════════════════════════════════

  // Дедуп по user_id: одному человеку — одно плечо.
  const byUser = new Map();
  for (const t of list) {
    const key = t.userId != null ? `u${t.userId}` : `a${t.targetAddr}`;
    const prev = byUser.get(key);
    if (!prev) { byUser.set(key, t); continue; }
    // Мобильное плечо приоритетнее браузерного у того же человека.
    const prevMobile = prev.targetType !== 'webrtc';
    const curMobile = t.targetType !== 'webrtc';
    if (curMobile && !prevMobile) byUser.set(key, t);
  }
  const uniq = [...byUser.values()];

  // Все плечи — в один Dial. Мобильный и браузеры звонят одновременно.
  const parts = [];
  for (const t of uniq) {
    const p = targetToDialPart(t);
    if (p) parts.push(p);
  }
  const dialString = parts.join('&');

  // Таймаут первого круга: если есть late_fallback — ждём late_fallback_sec
  // (по умолчанию 50), иначе максимум из плеч.
  // Mango IVR режет ~на 60-й секунде → весь наш обзвон обязан уложиться
  // в этот потолок (приветствие + первый круг + резерв).
  const lateList = Array.isArray(cfg?.late_fallback) ? cfg.late_fallback : [];
  const lateSec = Number(cfg?.late_fallback_sec) > 0 ? Number(cfg.late_fallback_sec) : 25;
  const timeouts = uniq.map((t) => Number(t.ringSec) || 0).filter((n) => n > 0);
  let ringTimeout = timeouts.length ? Math.max(...timeouts) : (cfg?.browser_ring_sec ?? 25);
  if (lateList.length) ringTimeout = lateSec;
  ringTimeout = Math.max(1, Number(ringTimeout) || 25);

  // Резерв после тишины первого круга — ОДИН параллельный Dial (cascade2):
  // Хосе и Олеся звонят вместе, а не 30+30. Иначе Mango уже на почте.
  // Дубли номеров из первого круга отбрасываем (хвост 10 цифр).
  const dialTails = new Set();
  for (const p of parts) {
    const d = digitsOnly(p);
    if (d) dialTails.add(d.length > 10 ? d.slice(-10) : d);
  }
  /** @type {{ dial: string, timeout: number, target: object }[]} */
  const cascade = [];
  const lateParts = [];
  let lateRing = 0;
  let lateTarget = null;
  for (const row of lateList) {
    if (!row) continue;
    const addr = digitsOnly(row.mobile || row.targetAddr || '');
    if (!addr) continue;
    const tail = addr.length > 10 ? addr.slice(-10) : addr;
    if (!tail || dialTails.has(tail)) continue;
    dialTails.add(tail);
    const ring = Math.max(1, Number(row.ring_sec) || 18);
    lateParts.push(`PJSIP/${addr}@mango-trunk`);
    lateRing = Math.max(lateRing, ring);
    if (!lateTarget) {
      lateTarget = {
        userId: row.user_id || null,
        targetType: 'mobile',
        targetAddr: addr,
        ringSec: ring,
      };
    }
    if (lateParts.length >= 3) break;
  }
  if (lateParts.length) {
    cascade.push({
      dial: lateParts.join('&'),
      timeout: lateRing || 18,
      target: lateTarget,
    });
  }

  const fallbackDial = cascade[0]?.dial || null;
  const fallbackTimeout = cascade[0]?.timeout || (cfg?.mobile_ring_sec ?? 30);
  return {
    dialString,
    ringTimeout: Math.max(1, Number(ringTimeout) || 5),
    firstTarget: list[0] || null,
    fallbackDial,
    fallbackTimeout: Math.max(1, Number(fallbackTimeout) || 20),
    cascade,
    cascade2: cascade[0]?.dial || '',
    cascade2Timeout: cascade[0]?.timeout || 20,
    cascade3: cascade[1]?.dial || '',
    cascade3Timeout: cascade[1]?.timeout || 20,
    cascade4: cascade[2]?.dial || '',
    cascade4Timeout: cascade[2]?.timeout || 20,
    cascade5: cascade[3]?.dial || '',
    cascade5Timeout: cascade[3]?.timeout || 20,
    // Все плечи параллельно: считаем мобильные и веб для диагностики.
    parallel_web_count: uniq.filter((t) => t.targetType === 'webrtc').length,
    parallel_mobile_count: uniq.filter((t) => t.targetType !== 'webrtc').length,
    parallel_total: uniq.length,
  };
}

async function loadDutyUserIdMsk(client) {
  try {
    const { getCurrentDuty } = require('../services/tender-registry-helpers');
    const duty = await getCurrentDuty(client);
    if (duty?.pm_user_id) return duty.pm_user_id;
  } catch (_) { /* ignore */ }
  // FALLBACK (27.10.2026): текущего дежурного нет (ростер не заполнен или смена
  // закончилась) — звоним ПРОШЛОМУ дежурному. Так звонок не уходит в пустоту
  // и не теряется, пока новый дежурный не назначен.
  try {
    const { rows: prev } = await client.query(
      `SELECT pm_user_id FROM pm_duty_roster
        WHERE period_end < CURRENT_DATE
        ORDER BY period_end DESC, created_at DESC
        LIMIT 1`
    );
    if (prev[0]?.pm_user_id) return prev[0].pm_user_id;
  } catch (_) { /* таблицы может не быть — не критично */ }
  try {
    const { rows } = await client.query(
      `SELECT user_id FROM user_call_status WHERE is_duty = true LIMIT 1`
    );
    return rows[0]?.user_id ?? null;
  } catch (_) {
    return null;
  }
}

/**
 * РЎРѕР·РґР°С‚СЊ СЃС‚СЂРѕРєСѓ call_history РґР»СЏ PBX inbound.
 * call_id = pbx_<uid> вЂ” СЃРѕРІРјРµСЃС‚РёРјРѕ СЃ PK varchar РЅР° РїСЂРѕРґРµ.
 */
async function insertPbxCallHistory(client, { pbxUid, caller, toNumber, lookup, source = 'pbx' }) {
  const callId = 'pbx_' + String(pbxUid);
  const fromNum = caller || null;
  const clientInn = lookup?.inn || lookup?.customer_inn || null;
  const { rows } = await client.query(
    `INSERT INTO call_history (
       call_id, pbx_uid, source, direction, call_type, status,
       from_number, to_number, caller_number, called_number,
       client_inn, customer_id, started_at, timestamp, created_at, updated_at
     ) VALUES (
       $1, $2, $3, 'inbound', 'inbound', 'ringing',
       $4, $5, $4, $5,
       $6, $6, NOW(), NOW(), NOW(), NOW()
     )
     ON CONFLICT (call_id) DO UPDATE SET
       pbx_uid = EXCLUDED.pbx_uid,
       source = EXCLUDED.source,
       updated_at = NOW()
     RETURNING id, call_id, pbx_uid`,
    [callId, String(pbxUid), source, fromNum, toNumber || null, clientInn]
  );
  return rows[0];
}

async function insertCallLeg(client, {
  callId,
  legSeq = 1,
  userId = null,
  targetType,
  targetAddr = null,
  role = 'ring',
  outcome = null,
  ringMs = null,
  meta = {},
}) {
  const { rows } = await client.query(
    `INSERT INTO pbx_call_legs (
       call_id, leg_seq, user_id, target_type, target_addr, role, outcome, ring_ms, meta, started_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb, NOW())
     RETURNING id`,
    [
      String(callId),
      legSeq,
      userId,
      targetType,
      targetAddr,
      role,
      outcome,
      ringMs,
      JSON.stringify(meta || {}),
    ]
  );
  return rows[0];
}

async function finishCallLeg(client, legId, outcome, extra = {}) {
  await client.query(
    `UPDATE pbx_call_legs SET
       outcome = $2,
       talk_ms = COALESCE($3, talk_ms),
       ended_at = NOW(),
       meta = COALESCE(meta, '{}'::jsonb) || $4::jsonb
     WHERE id = $1`,
    [legId, outcome, extra.talkMs ?? null, JSON.stringify(extra.meta || {})]
  );
}

/**
 * Отметить звонок принятым.
 *
 * @param {object} client
 * @param {string} pbxUid
 * @param {number} userId — кто РЕАЛЬНО снял трубку (см. pickAnsweredOperator)
 * @param {{via?:string}} [opts] — via: 'webrtc' | 'mobile' | 'unknown'.
 *   Пишем в call_history.answer_via (V490), чтобы в журнале и карточке было
 *   видно, ответили в браузере или на телефоне.
 */
async function markCallAnswered(client, pbxUid, userId, opts = {}) {
  const via = ['webrtc', 'mobile', 'unknown'].includes(String(opts.via || ''))
    ? String(opts.via)
    : 'unknown';
  await client.query(
    `UPDATE call_history SET
       status = 'answered',
       answered_by = $2,
       user_id = COALESCE(user_id, $2),
       outcome = 'answered',
       answer_via = COALESCE(answer_via, $3),
       updated_at = NOW()
     WHERE pbx_uid = $1`,
    [String(pbxUid), userId, via]
  );
}

/**
 * Mobile/Mango answer without CRM /call/answer (инцидент #3368, 23.11.2026).
 *
 * Хосе снял трубку на телефоне → запись и STT есть, а answered_by NULL,
 * status=ringing → в журнале «—», в субтитрах «Оператор».
 *
 * Узкий guard: атрибутируем ТОЛЬКО если answered_by пуст, есть речь/запись
 * и ровно ОДНО ring-плечо с user_id. При ≥2 ring — не угадываем.
 *
 * @returns {Promise<{userId:number,via:string,callId:number}|null>}
 */
/**
 * Кто реально ответил — по данным Mango, а не по порядку обработки.
 *
 * ЗАЧЕМ (30.11.2026). `answered_by` заполнялся первым пришедшим плечом, а
 * Mango присылает summary каждого плеча. Плечо, которое НЕ ответило, приходит
 * с `disconnect_reason` 1120 / `entry_result` 0; ответившее — `entry_result` 1
 * и непустым `talk_time`. Из-за этого в журнале оказывался дежурный, чьё плечо
 * просто обработалось раньше:
 *   30.11 12:33 — ответил Хосе (79168888934), в журнале Андросов;
 *   27.11 15:12 — ответил Баринов (3467), в журнале Гущина (4704).
 *
 * Правило отбора:
 *   1) у плеча есть ответ: `entry_result = 1` ИЛИ talk_time > 0 И disorder ≠ 1120;
 *   2) если ответивших несколько — берём самый длинный разговор (talk_time),
 *      при равенстве — последнее по времени плечо (перевод после разговора);
 *   3) `webrtc`-плечо приоритетнее `mobile` при равном времени: звонок,
 *      принятый в браузере, — это рабочее место.
 *
 * @returns {Promise<{userId:number, via:string, callId:number}|null>}
 */
async function backfillAnsweredFromRing(client, pbxUid) {
  if (!client || !pbxUid) return null;
  const raw = String(pbxUid).replace(/^pbx_/, '');
  const ids = [raw, 'pbx_' + raw, String(pbxUid)];

  const callRes = await client.query(
    `SELECT id, pbx_uid, answered_by, answer_via, duration, duration_seconds, recording_url
       FROM call_history
      WHERE pbx_uid = ANY($1::text[]) OR call_id = ANY($1::text[])
      ORDER BY id DESC
      LIMIT 1`,
    [ids]
  );
  const call = callRes.rows[0];
  if (!call) return null;

  // Разговора не было — атрибутировать нечего.
  const talkSec = Number(call.duration_seconds) || Number(call.duration) || 0;
  const hasRecording = !!(call.recording_url && String(call.recording_url).trim());
  if (!talkSec && !hasRecording) return null;

  // Уже стоит и место ответа известно — ничего не меняем.
  if (call.answered_by && call.answer_via) return null;

  const legsRes = await client.query(
    `SELECT id, user_id, target_type, target_addr, role, meta, talk_ms, outcome, started_at
       FROM pbx_call_legs
      WHERE call_id = ANY($1::text[])
        AND user_id IS NOT NULL
        AND role IN ('ring', 'transfer_blind', 'transfer_consult')
      ORDER BY leg_seq, started_at`,
    [ids]
  );
  const legs = legsRes.rows || [];
  if (!legs.length) return null;

  const norm = (v) => String(v || '').trim().toLowerCase();
  const metaOf = (l) => (l.meta && typeof l.meta === 'object' ? l.meta : {});
  const ringLegs = legs.filter((l) => norm(l.role) === 'ring');
  const transferLegs = legs.filter((l) => /^transfer_/.test(norm(l.role)));

  // ПЕРЕВОД (30.11.2026).
  //
  // На входящем с переводом надёжного ответа в ring-плечах НЕТ: звонок идёт
  // через транк Mango, и там all ring = timeout, хотя человек разговаривал.
  // Факты (27.11 11:11, uid 1795767108.141):
  //   ring Андросов — timeout, ring Хосе — timeout,
  //   transfer → Баринов (bridged), вебхук: talk_time 125 с, entry_result 1.
  // Старый код смотрел ТОЛЬКО ring-плечи и не находил ответившего вовсе —
  // звонок оставался с чужим answered_by навсегда.
  //
  // Плюс перевода: инициатор известен точно (meta.from_user_id того, кто
  // нажал «Перевести»). Его и считаем первым говорившим — он держал трубку
  // до перевода. Получатель — отдельное поле, его показывает UI.
  const transferMeta = transferLegs
    .map((l) => metaOf(l))
    .filter((m) => m && m.from_user_id != null);
  const transferInitiator = transferMeta.length
    ? Number(transferMeta[0].from_user_id) || null
    : null;

  // Признак «это плечо ответило».
  //
  // Источники, по убыванию надёжности:
  //   1) outcome='answered' — ставит CRM при нажатии «Ответить»;
  //   2) meta.talk_time > 0 — Mango: разговор шёл;
  //   3) meta.entry_result = 1 — Mango: вызов завершён ответом;
  //   4) talk_ms > 0 — наше плечо зафиксировало разговор.
  // Явный отказ: meta.disconnect_reason = 1120 («не ответил») или
  // entry_result = 0 при talk_time = 0.
  const legAnswered = (l) => {
    const m = metaOf(l);
    if (norm(l.outcome) === 'answered') return true;
    const talk = m.talk_time != null ? Number(m.talk_time) : null;
    const entry = m.entry_result != null ? Number(m.entry_result) : null;
    const dr = m.disconnect_reason != null ? Number(m.disconnect_reason) : null;
    if (dr === 1120 && !(talk > 0)) return false;
    if (talk != null && talk > 0) return true;
    if (entry === 1) return true;
    if (Number(l.talk_ms) > 0) return true;
    return false;
  };

  const answered = ringLegs.filter(legAnswered);
  if (!answered.length) {
    // Ни одно ring-плечо не ответило — проверяем перевод.
    if (!transferLegs.length) return null;
    const toUser = transferInitiator;
    if (!Number.isFinite(Number(toUser)) || Number(toUser) <= 0) return null;
    return await applyAnswered(client, call, {
      userId: Number(toUser),
      via: 'mobile',
      legId: transferLegs[0].id,
      talkSec,
    });
  }

  const talkOf = (l) => {
    const m = l.meta && typeof l.meta === 'object' ? l.meta : {};
    const fromMeta = m.talk_time != null ? Number(m.talk_time) : 0;
    return Math.max(Number(l.talk_ms) || 0, Number(fromMeta) || 0);
  };

  answered.sort((a, b) => {
    const d = talkOf(b) - talkOf(a);
    if (d) return d;
    // При равенстве — браузер приоритетнее телефона.
    const wb = (t) => (t === 'webrtc' ? 1 : 0);
    const w = wb(b.target_type) - wb(a.target_type);
    if (w) return w;
    return Number(b.id) - Number(a.id);
  });

  const winner = answered[0];
  const userId = Number(winner.user_id);
  if (!Number.isFinite(userId) || userId <= 0) return null;

  const via = winner.target_type === 'webrtc' ? 'webrtc'
    : (winner.target_type === 'mobile' ? 'mobile' : 'unknown');

  return await applyAnswered(client, call, {
    userId, via, legId: winner.id, talkSec,
  });
}

/**
 * Записать ответившего. Вынесено, чтобы одинаково работали два пути:
 * обычный (ring-плечо ответило) и перевод (ring не ответил, но человек был).
 */
async function applyAnswered(client, call, { userId, via, legId, talkSec }) {
  // answered_by мог быть занят ложным значением (плечо, которое не ответило).
  // Перезаписываем его на фактического собеседника — это и есть починка.
  await client.query(
    `UPDATE call_history SET
       status = 'answered',
       answered_by = $2,
       answer_via = COALESCE(answer_via, $3),
       updated_at = NOW()
     WHERE id = $1
       AND (answered_by IS NULL OR answered_by <> $2)`,
    [call.id, userId, via]
  );

  const talkMs = talkSec ? Math.round(talkSec * 1000) : null;
  await client.query(
    `UPDATE pbx_call_legs
        SET outcome = 'answered',
            talk_ms = COALESCE(NULLIF(talk_ms, 0), $2, talk_ms),
            ended_at = COALESCE(ended_at, NOW())
      WHERE id = $1
        AND (outcome IS NULL OR outcome = '' OR outcome IN ('cancelled', 'timeout'))`,
    [legId, talkMs]
  );

  return { userId, via, callId: call.id, corrected: !!call.answered_by };
}

/**
 * Старое имя, оставлено для совместимости: раньше функция требовала ровно
 * одно ring-плечо и потому молчала на параллельном обзвоне (а он теперь
 * режим по умолчанию).
 */
const backfillAnsweredFromSingleRing = backfillAnsweredFromRing;

async function markCallMissed(client, pbxUid, outcome = 'no_answer') {
  await client.query(
    `UPDATE call_history SET
       call_type = 'missed',
       status = 'missed',
       outcome = $2,
       updated_at = NOW()
     WHERE pbx_uid = $1
     RETURNING id`,
    [String(pbxUid), outcome]
  );
}

/**
 * NOTIFY payload РґР»СЏ CRM SSE (РѕР±СЏР·Р°С‚РµР»СЊРЅС‹ event + user_id).
 */
function buildRingNotifyPayload({ pbxUid, caller, lookup, target, channel, callHistoryId }) {
  const fromNumber = caller || null;
  const clientName = lookup?.name || lookup?.contact_person || null;
  const clientCompany = lookup?.company || null;
  return {
    event: 'call:incoming',
    user_id: target?.userId || null,
    data: {
      call_id: 'pbx_' + pbxUid,
      callId: 'pbx_' + pbxUid,
      pbx_uid: String(pbxUid),
      channel: channel || null,
      from: fromNumber,
      from_number: fromNumber,
      fromNumber,
      client_name: clientName,
      clientName,
      client_company: clientCompany,
      clientCompany,
      client_inn: lookup?.inn || null,
      lookup_type: lookup?.type || 'unknown',
      target_type: target?.targetType || null,
      // via: 'mobile' — в CRM нужен ТИХИЙ баннер (без рингтона), перевод по pbx_uid.
      via: target?.targetType === 'mobile' ? 'mobile' : null,
      is_duty: !!target?.isDuty,
      history_id: callHistoryId || null,
    },
  };
}

/**
 * РќРѕСЂРјР°Р»РёР·Р°С†РёСЏ admin UI в†” dial-engine.
 * Admin РїРёСЃР°Р» dial_strategy / work_hours_from; engine Р¶РґС‘С‚ routing_mode / work_hours.
 */
function normalizePbxConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? { ...raw } : {};
  if (cfg.dial_strategy && !cfg.routing_mode) {
    const map = {
      duty_first: 'duty_first',
      round_robin: 'round_robin',
      ordered: 'ordered',
      parallel: 'parallel',
      all: 'parallel',
    };
    cfg.routing_mode = map[cfg.dial_strategy] || cfg.dial_strategy;
  }
  if (!cfg.work_hours && (cfg.work_hours_from || cfg.work_hours_to)) {
    const start = cfg.work_hours_from || '09:00';
    const end = cfg.work_hours_to || '18:00';
    cfg.work_hours = {
      mon: { start, end },
      tue: { start, end },
      wed: { start, end },
      thu: { start, end },
      fri: { start, end },
      sat: null,
      sun: null,
    };
  }
  if (!cfg.duty_until) {
    const endStr =
      (cfg.work_hours && cfg.work_hours.mon && cfg.work_hours.mon.end) ||
      cfg.work_hours_to ||
      '18:00';
    const m = String(endStr).match(/^(\d{1,2}):(\d{2})$/);
    if (m) {
      let h = parseInt(m[1], 10) + 2;
      let min = parseInt(m[2], 10);
      if (h >= 24) h = 23;
      cfg.duty_until = `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    } else {
      cfg.duty_until = '20:00';
    }
  }
  if (cfg.max_agents == null) cfg.max_agents = 3;
  // ПРИВЕТСТВИЕ ПО УМОЛЧАНИЮ озвучивает CRM (Silero). Выкл → приветствие в Mango IVR.
  if (cfg.greeting_in_crm == null) cfg.greeting_in_crm = true;
  if (cfg.duty_mobile_fallback == null) cfg.duty_mobile_fallback = true;
  if (cfg.voicemail_max_sec == null) cfg.voicemail_max_sec = 60;
  // ТАЙМИНГИ РИНГА (27.10.2026). Было browser_ring_sec=10 → входящий звонил в
  // браузер всего 10 секунд, оператор не успевал снять трубку. Подняли до 25.
  if (cfg.browser_ring_sec == null) cfg.browser_ring_sec = 25;
  if (cfg.mobile_ring_sec == null) cfg.mobile_ring_sec = 30;
  if (cfg.total_wait_sec == null) cfg.total_wait_sec = 90;
  // Резерв после тишины первого круга (план §4). Источник — late_fallback;
  // при чтении старого JSON подтягиваем backups.
  // Потолок Mango ~60 с: первый круг по умолчанию 25, не 50.
  if (cfg.late_fallback_sec == null) {
    cfg.late_fallback_sec = Number(cfg.backup_ring_sec) > 0 ? Number(cfg.backup_ring_sec) : 25;
  } else {
    cfg.late_fallback_sec = Math.max(1, Number(cfg.late_fallback_sec) || 25);
  }
  if (!Array.isArray(cfg.late_fallback)) {
    cfg.late_fallback = Array.isArray(cfg.backups) ? cfg.backups.slice(0, 3) : [];
  } else {
    cfg.late_fallback = cfg.late_fallback.slice(0, 3);
  }
  return cfg;
}

module.exports = {
  digitsOnly,
  targetToDialPart,
  buildDialVars,
  buildRingPlan,
  loadDutyUserIdMsk,
  insertPbxCallHistory,
  insertCallLeg,
  finishCallLeg,
  markCallAnswered,
  backfillAnsweredFromRing,
  backfillAnsweredFromSingleRing,
  markCallMissed,
  buildRingNotifyPayload,
  normalizePbxConfig,
};
