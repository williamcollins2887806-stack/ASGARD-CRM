'use strict';

const http = require('http');
const { Pool } = require('pg');
const { config, amiConfigured } = require('./config');
const { AgiServer } = require('./agi-server');
const { getAmiClient } = require('./ami-client');
const { attachNotifyBridge } = require('./notify-bridge');
const { buildRingPlan, resolveTransferTargets, expandOperatorTargets } = require('./dial-engine');
const { lookupCaller } = require('../services/caller-lookup');
const {
  buildDialVars,
  loadDutyUserIdMsk,
  insertPbxCallHistory,
  insertCallLeg,
  markCallMissed,
  buildRingNotifyPayload,
  normalizePbxConfig,
  targetToDialPart,
} = require('./call-lifecycle');
const { finalizeRecording, finalizeOnHangup, sweepRecordings, saveVoicemail } = require('./recording');
const { runOperatorMaintenance } = require('./operator-lifecycle');
const { ensurePrompt } = require('./prompts');

let pool = null;
let agiServer = null;
let cmdServer = null;
let notifyBridge = null;
let maintenanceTimer = null;
let recordingTimer = null;
let rtpTimer = null;
/** @type {Map<string, { channel: string, pbxUid: string, userId: number }>} */
const activeChannels = new Map();

// Каскад перевода (12.10.2026): сколько звонить в браузер и на мобильный.
// Цепочка: webRTC → mobile → возврат инициатору (ret в [transfer]).
// Мобильный 28с (было 15): за 15с Хосе часто не успевал (03.12.2026 09:11).
const TRANSFER_BROWSER_SEC = Number(process.env.TRANSFER_BROWSER_SEC || 15);
const TRANSFER_MOBILE_SEC = Number(process.env.TRANSFER_MOBILE_SEC || 28);

// Rate-limit логов расхождения БД-флага и AMI-факта (правка 5).
const webrtcMismatchLogged = new Map();

function setPool(p) {
  pool = p;
}

function getPool() {
  if (!pool && config.databaseUrl) {
    pool = new Pool({ connectionString: config.databaseUrl });
  }
  return pool;
}

async function loadPbxConfig(client) {
  const { rows } = await client.query(
    `SELECT value_json FROM settings WHERE key = 'pbx_config' LIMIT 1`
  );
  let raw = rows[0]?.value_json || {};
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (_) { raw = {}; }
  }
  return normalizePbxConfig(raw);
}

async function loadOperators(client) {
  const { rows } = await client.query(
    `SELECT o.*, u.name,
            COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone
     FROM pbx_operators o
     JOIN users u ON u.id = o.user_id
     LEFT JOIN user_call_status ucs ON ucs.user_id = o.user_id
     WHERE u.is_active = true`
  );
  return rows;
}

/** РњРѕР±РёР»СЊРЅС‹Р№ РґРµР¶СѓСЂРЅРѕРіРѕ РґР»СЏ С„РѕР»Р±СЌРєР° (РєРѕРіРґР° РЅРёРєС‚Рѕ РЅРµ РЅР° Р»РёРЅРёРё). */
async function loadDutyMobile(client, dutyUserId) {
  if (!dutyUserId) return null;
  try {
    const { rows } = await client.query(
      `SELECT COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile
         FROM users u
         LEFT JOIN pbx_operators o ON o.user_id = u.id
         LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
        WHERE u.id = $1`,
      [dutyUserId]
    );
    const m = rows[0]?.mobile;
    return m ? String(m).replace(/[^\d]/g, '') : null;
  } catch (_) {
    return null;
  }
}

/**
 * Резерв после тишины первого круга (late_fallback / backups).
 * Подтягивает mobile по user_id, если в JSON только id.
 * @returns {Promise<Array<{user_id?:number, mobile:string, ring_sec:number}>>}
 */
async function resolveLateFallback(client, pbxConfig) {
  const raw = Array.isArray(pbxConfig?.late_fallback)
    ? pbxConfig.late_fallback
    : (Array.isArray(pbxConfig?.backups) ? pbxConfig.backups : []);
  const out = [];
  for (const b of raw.slice(0, 3)) {
    if (!b) continue;
    let num = String(b.mobile || b.targetAddr || '').replace(/\D/g, '');
    if (!num && b.user_id) {
      try {
        const { rows } = await client.query(
          `SELECT COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), '')) AS mobile
             FROM users u
             LEFT JOIN pbx_operators o ON o.user_id = u.id
            WHERE u.id = $1 AND u.is_active = true`,
          [b.user_id]
        );
        num = String((rows[0] && rows[0].mobile) || '').replace(/\D/g, '');
      } catch (_) { /* ignore */ }
    }
    if (!num) continue;
    out.push({
      user_id: b.user_id || null,
      mobile: num,
      ring_sec: Math.max(1, Number(b.ring_sec) || (pbxConfig?.mobile_ring_sec ?? 30)),
    });
  }
  return out;
}


async function notifyRing(client, payload) {
  if (notifyBridge) {
    await notifyBridge.notify(client, payload);
  } else {
    await client.query('SELECT pg_notify($1, $2)', [
      'pbx_call_event',
      JSON.stringify(payload),
    ]);
  }
}

/**
 * Р РµР°Р»СЊРЅС‹Р№ inbound AGI: dial string + history + legs + NOTIFY.
 * Р­РєСЃРїРѕСЂС‚РёСЂСѓРµС‚СЃСЏ РґР»СЏ integration-С‚РµСЃС‚РѕРІ.
 */
async function handleInboundAgi(session) {
  const caller = session.env.agi_callerid || session.env.callerid || '';
  const uniqueId = session.env.agi_uniqueid || session.env.uniqueid || String(Date.now());
  const dnid = session.env.agi_dnid || session.env.agi_extension || session.env.extension || '';
  const channel = session.env.agi_channel || session.env.channel || null;
  const db = getPool();
  if (!db) {
    await session.verbose('PBX: DATABASE_URL not set', 1);
    await session.hangup();
    return { ok: false, reason: 'no_db' };
  }
  const client = await db.connect();
  try {
    const pbxConfig = await loadPbxConfig(client);
    const dutyUserId = await loadDutyUserIdMsk(client);
    const operators = await loadOperators(client);

    // ЗАНЯТЫЕ НЕ ЗВОНИМ (23.11.2026). Жалоба: «если один разговаривает и
    // приходит ещё звонок — ему не поступает, его пропускают». Раньше
    // buildRingPlan не знал о занятости и включал в Dial() того, кто уже
    // говорит: Asterisk пытался набрать занятого, тот получал вторую линию
    // или CHANUNAVAIL, а остальные ждали в том же Dial.
    //
    // Спрашиваем Asterisk один раз на всех (DeviceStateList), вычитаем
    // занятых из списка. Если после этого никого не осталось — план пуст,
    // и дальше срабатывает штатный фолбэк (дежурный на мобильный → почта).
    //
    // УТОЧНЕНИЕ 24.11.2026: receive_mode=mobile НЕ исключаем по DeviceState
    // PJSIP/u*. Разговор у них на телефоне, а WebRTC-эндпоинт часто врёт
    // INUSE/Unavailable → весь план становился targets=[] → duty fallback
    // (инцидент #3389: Андросов на линии mobile, план пуст, перевод 409).
    let freeOperators = operators;
    try {
      const ami = getAmiClient();
      const endpoints = operators
        .map((o) => String(o.sip_username || '').trim())
        .filter(Boolean);
      if (endpoints.length) {
        const busy = await ami.getBusyEndpoints(endpoints);
        if (busy.size) {
          const before = operators.length;
          freeOperators = operators.filter((o) => {
            const sip = String(o.sip_username || '').trim();
            if (!sip || !busy.has(sip)) return true;
            if (String(o.receive_mode || '') === 'mobile') return true;
            return false;
          });
          if (freeOperators.length !== before) {
            console.log(
              `[pbx] inbound: заняты ${[...busy].join(', ')} — ` +
              `звоним ${freeOperators.length} из ${before}`
            );
          }
        }
      }
    } catch (e) {
      // Asterisk не ответил — звоним всем, как раньше. Лучше лишний звонок,
      // чем потерянный входящий.
      console.warn('[pbx] inbound: занятость не проверить (' + e.message + ') — звоним всем');
    }

    const plan = buildRingPlan(freeOperators, dutyUserId, pbxConfig, new Date());
    const lookup = await lookupCaller({ query: (sql, p) => client.query(sql, p) }, caller);

    await client.query(
      `INSERT INTO telephony_events_log (event_type, payload)
       VALUES ('pbx_agi_inbound', $1)`,
      [JSON.stringify({ uniqueId, caller, plan, lookup })]
    );

    const hist = await insertPbxCallHistory(client, {
      pbxUid: uniqueId,
      caller,
      toNumber: dnid,
      lookup,
    });

    if (!plan.withinHours || !plan.targets.length) {
      const announce = pbxConfig.greeting_in_crm !== false;
      // РќРµС‚ СЃРІРѕР±РѕРґРЅС‹С… РѕРїРµСЂР°С‚РѕСЂРѕРІ: РЅРµ С‚РµСЂСЏРµРј РІС‹Р·РѕРІ вЂ” РїСЂРёРІРµС‚СЃС‚РІРёРµ в†’ РґРµР¶СѓСЂРЅС‹Р№ РЅР° РјРѕР±РёР»СЊРЅС‹Р№ в†’ РїРѕС‡С‚Р°.
      const dutyMobile = pbxConfig.duty_mobile_fallback !== false
        ? await loadDutyMobile(client, dutyUserId)
        : null;
      if (announce) {
        await session.answer();
        const customText = plan.withinHours ? pbxConfig.greeting_text : pbxConfig.after_hours_text;
        const fallbackFile = plan.withinHours ? 'custom/all-busy' : 'custom/after-hours';
        let played = false;
        try {
          const file = await ensurePrompt(customText);
          if (file) {
            await session.streamFile(file);
            played = true;
          }
        } catch (e) {
          console.warn('[asgard-pbx] prompt synth failed:', e.message);
        }
        if (!played) {
          for (const f of [fallbackFile, 'custom/all-busy', 'beep']) {
            try { await session.streamFile(f); played = true; break; } catch (_) { /* next */ }
          }
        }
      }
      if (dutyMobile) {
        // CRM: тихий баннер с переводом первым делом — ДО answer/greeting.
        // Если что-то ниже упадёт (AGI-ответ, приветствие), уведомление всё
        // равно уйдёт и оператор увидит карточку. Раньше notifyRing стоял
        // последним, и при сбое answer() баннер не всплывал вовсе.
        try {
          await notifyRing(client, {
            event: 'call:incoming',
            user_id: dutyUserId,
            data: {
              call_id: 'pbx_' + uniqueId,
              pbx_uid: String(uniqueId),
              channel: channel || null,
              from: caller || null,
              from_number: caller || null,
              via: 'mobile',
              is_duty: true,
              history_id: hist.id,
              fallback: 'duty_mobile',
            },
          });
        } catch (e) {
          console.warn('[pbx] duty notify failed:', e.message);
        }
        // Канал клиента нужен для перевода из браузера (как при обычном ring).
        if (channel && dutyUserId) {
          activeChannels.set(String(uniqueId), {
            channel,
            pbxUid: String(uniqueId),
            userId: dutyUserId,
          });
        }
        await session.setVariable('ASGARD_DUTY_MOBILE', dutyMobile);
        await session.setVariable('ASGARD_DUTY_MOBILE_TO', String(pbxConfig.mobile_ring_sec ?? 30));
        if (!announce) await session.answer();
        await session.verbose(`Duty mobile fallback ${dutyMobile}`, 1);
        return { ok: true, fallback: 'duty_mobile', plan, hist };
      }
      if (!announce) {
        // РџСЂРёРІРµС‚СЃС‚РІРёРµ РѕР·РІСѓС‡РёРІР°РµС‚ Mango вЂ” СЃСЂР°Р·Сѓ РІ РіРѕР»РѕСЃРѕРІСѓСЋ РїРѕС‡С‚Сѓ.
        await session.hangup();
      }
      await markCallMissed(client, uniqueId, plan.withinHours ? 'no_agents' : 'off_hours');
      await notifyRing(client, {
        event: 'call:missed',
        user_id: dutyUserId,
        data: {
          call_id: 'pbx_' + uniqueId,
          pbx_uid: uniqueId,
          reason: plan.withinHours ? 'no_agents' : 'off_hours',
          from_number: caller,
        },
      });
      await session.hangup();
      return { ok: true, missed: true, plan, hist };
    }

    // Резерв через N сек — номера из CRM (late_fallback), в каскад dialplan.
    const lateFallback = await resolveLateFallback(client, pbxConfig);
    const dialCfg = { ...pbxConfig, late_fallback: lateFallback };
    const dial = buildDialVars(plan.targets, dialCfg);
    if (!dial.dialString) {
      await session.verbose('PBX: empty dial string', 1);
      await markCallMissed(client, uniqueId, 'no_dial');
      await session.hangup();
      return { ok: false, reason: 'empty_dial', plan };
    }

    // Контракт dialplan: Dial + cascade 2..5 + дежурный + почта
    await session.setVariable('ASGARD_DIAL_STRING', dial.dialString);
    await session.setVariable('ASGARD_RING_TIMEOUT', String(dial.ringTimeout));
    // Дежурный на мобильный — последнее звено перед voicemail (c6).
    var dutyMobile = null;
    if (pbxConfig.duty_mobile_fallback !== false) {
      dutyMobile = await loadDutyMobile(client, dutyUserId);
      // Не дублируем, если номер уже в первом круге или в late_fallback-каскаде.
      const dutyTail = dutyMobile ? String(dutyMobile).replace(/[^\d]/g, '').slice(-10) : '';
      const alreadyInPlan = !!dutyTail && (
        String(dial.dialString || '').replace(/[^\d]/g, '').includes(dutyTail) ||
        dial.cascade.some((c) => String(c?.dial || '').replace(/[^\d]/g, '').endsWith(dutyTail))
      );
      if (dutyMobile && !alreadyInPlan) {
        await session.setVariable('ASGARD_DUTY_MOBILE', dutyMobile);
        await session.setVariable('ASGARD_DUTY_MOBILE_TO', String(pbxConfig.mobile_ring_sec ?? 30));
      }
    }
    await session.setVariable('ASGARD_VM_MAX_SEC', String(pbxConfig.voicemail_max_sec ?? 60));

    // РџСЂРёРІРµС‚СЃС‚РІРёРµ РёР· РЅР°СЃС‚СЂРѕРµРє (Silero в†’ 8 kHz WAV) РїРµСЂРµРґ РґРѕР·РІРѕРЅРѕРј РѕРїРµСЂР°С‚РѕСЂР°Рј.
    // greeting_in_crm=false в†’ РїСЂРёРІРµС‚СЃС‚РІРёРµ РѕР·РІСѓС‡РёРІР°РµС‚ Mango IVR, Р·РґРµСЃСЊ РјРѕР»С‡РёРј.
    if (pbxConfig.greeting_in_crm !== false && pbxConfig.greeting_text) {
      try {
        const g = await ensurePrompt(pbxConfig.greeting_text);
        if (g) {
          await session.setVariable('ASGARD_GREETING', g);
          await session.answer();
          await session.streamFile(g);
        }
      } catch (e) {
        console.warn('[asgard-pbx] greeting synth failed:', e.message);
      }
    }
    await session.setVariable('ASGARD_FALLBACK_DIAL', dial.fallbackDial || '');
    await session.setVariable('ASGARD_FALLBACK_TIMEOUT', String(dial.fallbackTimeout || 20));
    await session.setVariable('ASGARD_CASCADE_3', dial.cascade3 || '');
    await session.setVariable('ASGARD_CASCADE_3_TO', String(dial.cascade3Timeout || 20));
    await session.setVariable('ASGARD_CASCADE_4', dial.cascade4 || '');
    await session.setVariable('ASGARD_CASCADE_4_TO', String(dial.cascade4Timeout || 20));
    await session.setVariable('ASGARD_CASCADE_5', dial.cascade5 || '');
    await session.setVariable('ASGARD_CASCADE_5_TO', String(dial.cascade5Timeout || 20));
    await session.setVariable('ASGARD_RING_PLAN', JSON.stringify(plan.targets.slice(0, 8)));
    await session.setVariable('ASGARD_CALLER_JSON', JSON.stringify(lookup));
    await session.setVariable('ASGARD_PBX_UID', String(uniqueId));
    await session.setVariable('ASGARD_HISTORY_ID', String(hist.id));

    let legSeq = 1;
    for (const t of plan.targets) {
      await insertCallLeg(client, {
        callId: 'pbx_' + uniqueId,
        legSeq: legSeq++,
        userId: t.userId,
        targetType: t.targetType,
        targetAddr: t.targetAddr,
        role: 'ring',
        ringMs: (t.ringSec || dial.ringTimeout) * 1000,
        meta: { dial: targetDialHint(t) },
      });
    }

    // Уведомление КАЖДОМУ участнику обзвона (дедуп по user_id; при webrtc+mobile
    // оставляем mobile — тихий баннер). channel нужен всем для перевода.
    const notifyByUser = new Map();
    for (const t of plan.targets || []) {
      if (!t || t.userId == null) continue;
      const prev = notifyByUser.get(t.userId);
      if (!prev) { notifyByUser.set(t.userId, t); continue; }
      if (t.targetType === 'mobile' && prev.targetType !== 'mobile') {
        notifyByUser.set(t.userId, t);
      }
    }
    for (const t of notifyByUser.values()) {
      try {
        await notifyRing(client, buildRingNotifyPayload({
          pbxUid: uniqueId,
          caller,
          lookup,
          target: t,
          channel,
          callHistoryId: hist.id,
        }));
      } catch (e) {
        console.warn('[pbx] notify target failed:', t.userId, e.message);
      }
    }

    const first = dial.firstTarget;
    if (channel && first?.userId) {
      activeChannels.set(String(uniqueId), {
        channel,
        pbxUid: String(uniqueId),
        userId: first.userId,
      });
    }

    await session.verbose(`Ring dial=${dial.dialString} t=${dial.ringTimeout}`, 1);
    return {
      ok: true,
      plan,
      dial,
      hist,
      notify_user_ids: [...notifyByUser.keys()],
    };
  } finally {
    client.release();
  }
}

function targetDialHint(t) {
  try {
    const { targetToDialPart } = require('./call-lifecycle');
    return targetToDialPart(t);
  } catch (_) {
    return null;
  }
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

async function notifyTransfer(db, payload) {
  if (!db || !payload) return;
  const c = await db.connect();
  try {
    await notifyRing(c, payload);
  } finally {
    c.release();
  }
}

/**
 * РќРѕСЂРјР°Р»РёР·Р°С†РёСЏ РЅРѕРјРµСЂР° РґР»СЏ Mango trunk: 8XXXXXXXXXX в†’ 7XXXXXXXXXX, +7 в†’ 7.
 */
function normalizeOutboundNumber(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && d.startsWith('8')) d = '7' + d.slice(1);
  if (d.length === 11 && d.startsWith('7')) return d;
  return d;
}

/**
 * РЎРµСЂРІРµСЂРЅС‹Р№ РёСЃС…РѕРґСЏС‰РёР№ (РєР»РёРє-С‚Сѓ-РєРѕР»Р»): РїРѕРґРЅСЏС‚СЊ РєР°РЅР°Р» РѕРїРµСЂР°С‚РѕСЂР° Рё СЃРѕРµРґРёРЅРёС‚СЊ СЃ С‚СЂР°РЅРєРѕРј.
 * - WebRTC-РѕРїРµСЂР°С‚РѕСЂ Р·РІРѕРЅРёС‚ РёР· Р±СЂР°СѓР·РµСЂР° СЃР°Рј (JsSIP), СЃСЋРґР° РЅРµ РїРѕРїР°РґР°РµС‚.
 * - GSM-СЂРµР¶РёРј: Р·РІРѕРЅРёРј РЅР° mobile РѕРїРµСЂР°С‚РѕСЂР° С‡РµСЂРµР· Mango, РїРѕСЃР»Рµ РѕС‚РІРµС‚Р° вЂ” РЅР°Р±РёСЂР°РµРј РЅРѕРјРµСЂ
 *   РІ РєРѕРЅС‚РµРєСЃС‚Рµ outbound-crm (СЃРѕРµРґРёРЅРµРЅРёРµ СЃ РІРЅРµС€РЅРёРј РЅРѕРјРµСЂРѕРј С‡РµСЂРµР· С‚РѕС‚ Р¶Рµ С‚СЂР°РЅРє).
 */
async function originateOutbound(db, body) {
  const number = normalizeOutboundNumber(body.number || body.exten);
  if (!number) throw new Error('number required');
  if (!db) throw new Error('DATABASE_URL not set');

  const cfg = await loadPbxConfig(db);
  const line = cfg.outbound_line || '';
  const cli = line ? line.replace(/\D/g, '') : undefined;

  let channel = null;
  let op = null;
  // ЯВНЫЙ ВЫБОР КАНАЛА (22.11.2026). UI спрашивает «говорить в браузере» или
  // «сначала позвонить мне». Если сотрудник выбрал браузер, но endpoint
  // недоступен — вернём 409, иначе он останется без звонка молча.
  const explicitVia = (body.via === 'mobile' || body.via === 'webrtc') ? body.via : null;

  // УЖЕ В РАЗГОВОРЕ — ВТОРОЙ ЗВОНОК НЕ НАЧИНАЕМ (23.11.2026).
  // Жалоба: «если он звонит кому-то, то входящий ему не звонит» — и наоборот,
  // при активном разговоре нельзя инициировать второй: сотрудник не может
  // говорить в два канала, а Dial на занятый канал рвёт или вешает линию.
  // Проверяем состояние у Asterisk (DeviceState), а не в БД: БД отстаёт.
  if (body.user_id) {
    try {
      const { rows: opRows } = await db.query(
        'SELECT sip_username FROM pbx_operators WHERE user_id = $1',
        [body.user_id]
      );
      const sip = opRows[0] && opRows[0].sip_username;
      if (sip) {
        const ami0 = getAmiClient();
        const st = await ami0.getEndpointState(sip);
        if (st.inCall) {
          const err = new Error('Вы уже в разговоре — завершите текущий звонок');
          err.statusCode = 409;
          err.busy = true;
          err.state = st.raw;
          throw err;
        }
      }
    } catch (e) {
      if (e && e.statusCode === 409) throw e;    // занят — наверх
      // Asterisk не ответил — продолжаем, как раньше.
      console.warn('[pbx] outbound: занятость не проверить (' + (e && e.message) + ')');
    }
  }

  if (body.user_id) {
    const { rows } = await db.query(
      `SELECT o.sip_username, o.webrtc_registered, o.receive_mode,
              COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone
       FROM pbx_operators o
       JOIN users u ON u.id = o.user_id
       LEFT JOIN user_call_status ucs ON ucs.user_id = o.user_id
       WHERE o.user_id = $1`,
      [body.user_id]
    );
    op = rows[0] || {};
    // ПРАВКА 5 (12.10.2026): решение «браузер или мобильный» принимаем по
    // ФАКТУ доступности endpoint в Asterisk (AMI isEndpointAvailable), а НЕ по
    // БД-флагу webrtc_registered. Флаг сбрасывается applyStaleOffline (2 мин),
    // claimLine и т.п. — при этом SIP-контакт может быть жив. Тогда БД врёт
    // «не зарегистрирован» → звонок молча уходил на мобильный оператору
    // (callback), хотя браузер зарегистрирован.
    const wantsBrowser = op.receive_mode === 'browser'
      || op.receive_mode === 'both';

    // Сотрудник ЯВНО выбрал мобильный: не проверяем браузер вообще.
    // Иначе он получит 409 «иди в браузер» и останется без звонка, хотя
    // гарнитуры у него может не быть.
    const skipBrowser = explicitVia === 'mobile';

    // Сотрудник ЯВНО выбрал браузер: endpoint обязан быть доступен,
    // иначе честный 409, а не тихий уход на мобильный.
    if (explicitVia === 'webrtc' && op.sip_username) {
      const err = new Error('Оператор на WebRTC — звонок инициируется из браузера');
      err.statusCode = 409;
      err.via = 'webrtc';
      throw err;
    }

    if (!skipBrowser && wantsBrowser && op.sip_username) {
      // Факт: доступен ли контакт в Asterisk. Таймаут 500мс, чтобы не подвесить
      // исходящий звонок; при сбое/таймауте AMI — fail-safe В СТОРОНУ БРАУЗЕРА
      // (не знаем → не звоним оператору на мобильный без его выбора).
      let avail = true;
      try {
        const ami = getAmiClient();
        avail = await Promise.race([
          ami.isEndpointAvailable(op.sip_username).then((r) => !!r.available),
          new Promise((res) => setTimeout(() => res(true), 500)),
        ]);
      } catch (_) { avail = true; }
      if (avail) {
        // Расхождение БД/факта — логируем (rate-limit 1/мин на пользователя),
        // чтобы понимать, как часто флаг врёт.
        if (!op.webrtc_registered) {
          try {
            const now = Date.now();
            const last = webrtcMismatchLogged.get(body.user_id) || 0;
            if (now - last > 60000) {
              webrtcMismatchLogged.set(body.user_id, now);
              console.warn('[pbx] webrtc_flag_mismatch', JSON.stringify({
                user_id: body.user_id, sip: op.sip_username, db: false, ami: true,
              }));
            }
          } catch (_) { /* логирование не критично */ }
        }
        const err = new Error('Оператор на WebRTC — звонок инициируется из браузера');
        err.statusCode = 409;
        err.via = 'webrtc';
        throw err;
      }
      // Endpoint реально недоступен → идём на мобильный (fallback, ожидаемо).
    }
    if (op.mobile_phone) {
      channel = `PJSIP/${String(op.mobile_phone).replace(/[^\d]/g, '')}@mango-trunk`;
    }
  }
  if (!channel) {
    // Р‘РµР· user_id (РёР»Рё Р±РµР· РјРѕР±РёР»СЊРЅРѕРіРѕ) вЂ” РїСЂСЏРјРѕР№ РёСЃС…РѕРґСЏС‰РёР№ С‡РµСЂРµР· С‚СЂР°РЅРє:
    // СЃРѕС‚СЂСѓРґРЅРёРєСѓ РЅРµ РЅСѓР¶РµРЅ РЅРё WebRTC, РЅРё В«РЅР° Р»РёРЅРёРёВ», С‡С‚РѕР±С‹ РїРѕР·РІРѕРЅРёС‚СЊ РёР· CRM.
    channel = `PJSIP/${number}@mango-trunk`;
  }

  const ami = getAmiClient();
  const OriginateUniqueid = `asgard-out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await ami.originate({
    channel,
    context: 'outbound-crm',
    exten: number,
    priority: 1,
    callerId: cli || '',
    async: true,
    timeout: 45000,
    variable: `ASGARD_OUT_UID=${OriginateUniqueid}`,
  });

  // Канал на транк (`…@mango-trunk`) — это GSM-плечо; WebRTC — только `PJSIP/<sip_username>`.
  const via = /@mango-trunk$/.test(channel) ? 'gsm' : 'webrtc';
  const answerVia = explicitVia === 'mobile' ? 'mobile' : (via === 'gsm' ? 'mobile' : null);

  // СЕМЯ журнала ДО вебхуков Mango (23.11.2026).
  // Без него «сначала позвонить мне» порождает две строки: плечо на мобильный
  // оператора (ложно как «клиент») и плечо на абонента (user_id = callee).
  // Здесь фиксируем инициатора и целевой номер; вебхук потом схлопывает плечи.
  if (db && body.user_id && number) {
    try {
      const seedId = `crm_out_${OriginateUniqueid}`;
      await db.query(
        `INSERT INTO call_history (
           call_id, direction, call_type, status, source,
           to_number, client_number, called_number,
           user_id, answered_by, answer_via,
           duration, duration_seconds, started_at, timestamp, created_at, updated_at
         ) VALUES (
           $1, 'outbound', 'outbound', 'ringing', 'pbx',
           $2, $2, $2,
           $3, $3, $4,
           0, 0, NOW(), NOW(), NOW(), NOW()
         )
         ON CONFLICT (call_id) DO NOTHING`,
        [seedId, number, body.user_id, answerVia]
      );
    } catch (e) {
      console.warn('[pbx] outbound seed call_history:', e && e.message);
    }
  }

  if (db) {
    try {
      const c = await db.connect();
      try {
        await notifyRing(c, {
          event: 'call:outbound',
          user_id: body.user_id,
          data: { number, channel, direction: 'outbound' },
        });
      } finally { c.release(); }
    } catch (_) { /* ignore */ }
  }
  return { ok: true, number, channel, via, pbx_uid: OriginateUniqueid };
}

/**
 * Р РµР·РѕР»РІ С†РµР»Рё РїРµСЂРµРІРѕРґР° РІ Dial() tech/resource + return Рє РёРЅРёС†РёР°С‚РѕСЂСѓ.
 */
/**
 * Выбор каналов перевода.
 *
 * Blind-перевод обязан переносить ПЛЕЧО АБОНЕНТА, а не оператора. Иначе:
 *   • перевод «на себя» (оператор == цель) даёт Dial(PJSIP/u<id>) самому себе
 *     → busy → fail → Hangup обоим (инцидент 10.10.2026);
 *   • для коллеги абонент остаётся один в мосту и обрывается.
 *
 * Ищем канал оператора (по явному channel / pbx_uid / sip_username), затем
 * среди каналов с его Linkedid берём ПАРТНЁРА (не сам канал, не Local/).
 *
 * @param {Array} list — результат ami.coreShowChannels().List
 * @param {{channel?:string, uid?:string, sipUser?:string}} ctx
 * @returns {{operatorChannel: string|null, transferChannel: string|null, partnerChannel: string|null}}
 */
/**
 * Кто РЕАЛЬНО ответил на звонок (19.11.2026).
 *
 * При параллельном обзвоне (мобильный дежурного + браузеры) кнопку в CRM
 * может нажать один, а трубку снять другой. Единственный достоверный
 * источник — сам Asterisk: у ответившего канала состояние Up, остальные
 * уже отменены (CANCEL).
 *
 * @param {Array} channels — ответ ami.coreShowChannels().List
 * @param {Array} legs     — строки pbx_call_legs (target_type, target_addr, user_id)
 * @returns {{userId:number|null, targetType:string, targetAddr:string, viaAmi:boolean}|null}
 */
function pickAnsweredOperator(channels, legs) {
  const norm = (s) => String(s || '');
  const arr = Array.isArray(channels) ? channels : [];
  const legList = Array.isArray(legs) ? legs : [];

  // 1) По AMI: ищем канал, который поднят (Up / 6 = Up в Asterisk).
  for (const ch of arr) {
    const state = norm(ch.ChannelStateDesc || ch.ChannelState);
    const isUp = /^up$/i.test(state) || state === '6';
    if (!isUp) continue;
    const name = norm(ch.Channel);

    // Браузер: PJSIP/u<id>-xxxx
    for (const l of legList) {
      if (norm(l.target_type) !== 'webrtc') continue;
      const sip = norm(l.target_addr);
      if (sip && (name === 'PJSIP/' + sip || name.indexOf('PJSIP/' + sip + '-') === 0)) {
        return { userId: l.user_id || null, targetType: 'webrtc', targetAddr: sip, viaAmi: true };
      }
    }
    // Мобильный: канал в Asterisk выглядит ТАК ЖЕ, как плечо клиента
    // (PJSIP/mango-trunk-xxxx) — отличить по имени нельзя. Сверяем по
    // номеру: у мобильного плеча target_addr — телефон сотрудника,
    // у плеча клиента это его номер. Канал клиента имеет свой Uniqueid,
    // поэтому он сюда не попадёт (он не в legs как mobile с этим номером).
    for (const l of legList) {
      if (norm(l.target_type) === 'webrtc') continue;
      const num = norm(l.target_addr).replace(/\D/g, '').slice(-10);
      if (!num) continue;
      for (const c2 of arr) {
        const st2 = norm(c2.ChannelStateDesc || c2.ChannelState);
        const up2 = /^up$/i.test(st2) || st2 === '6';
        if (!up2) continue;
        // Сверяем с Exten (туда PJSIP кладёт набранный номер) и с самим именем.
        const exten = norm(c2.Exten).replace(/\D/g, '').slice(-10);
        const chanDigits = norm(c2.Channel).replace(/\D/g, '');
        if ((exten && exten === num) || (chanDigits && chanDigits.endsWith(num))) {
          return { userId: l.user_id || null, targetType: norm(l.target_type) || 'mobile', targetAddr: l.target_addr, viaAmi: true };
        }
      }
    }
  }

  // 2) По плечам: outcome='answered' — самый надёжный источник, когда AMI
  //    уже не видит канал (звонок завершился). Заполняется в /call/answer
  //    с 19.11.2026.
  const answeredLegs = legList.filter((l) => norm(l.outcome) === 'answered');
  if (answeredLegs.length === 1) {
    const l = answeredLegs[0];
    return {
      userId: l.user_id || null,
      targetType: norm(l.target_type),
      targetAddr: l.target_addr,
      viaAmi: false,
    };
  }

  // 3) Резерв: если в плане было ровно одно плечо — ответил его владелец.
  if (legList.length === 1 && legList[0].user_id) {
    return {
      userId: legList[0].user_id,
      targetType: norm(legList[0].target_type),
      targetAddr: legList[0].target_addr,
      viaAmi: false,
    };
  }
  return null;
}

function pickTransferChannels(list, ctx = {}) {
  const norm = (s) => String(s || '');
  const arr = Array.isArray(list) ? list : [];
  const sipUser = ctx.sipUser || '';
  const uid = ctx.uid || '';
  const isSelfSip = (name) => !!(sipUser && (name === 'PJSIP/' + sipUser || name.indexOf('PJSIP/' + sipUser + '-') === 0));
  // Транковый канал (@mango-trunk) — это ВСЕГДА внешнее плечо (абонент), а не
  // оператор. Критично для операторов в режиме 'mobile': их собственное плечо
  // тоже идёт через mango-trunk (Dial(PJSIP/<моб>@mango-trunk)), и раньше
  // путалось с плечом клиента (найдено верификатором 27.10.2026: перевод
  // переворачивался — переводился оператор, клиент рвался).
  const isTrunkLeg = (name) => /^PJSIP\/mango-trunk-/i.test(name) || /@mango-trunk/i.test(name);

  // ctx.channel: inbound → плечо АБОНЕНТА (agi_channel), outbound → оператора.
  const explicit = ctx.channel ? norm(ctx.channel) : null;
  const explicitIsTrunk = !!explicit && isTrunkLeg(explicit);

  // 1) Канал ОПЕРАТОРА.
  let operatorChannel = null;
  let operatorEntry = null;
  if (explicit && !explicitIsTrunk && isSelfSip(explicit)) {
    operatorChannel = explicit;
    operatorEntry = arr.find((ch) => norm(ch.Channel) === explicit) || null;
  }
  if (!operatorChannel && sipUser) {
    const own = arr.find((ch) => isSelfSip(norm(ch.Channel)));
    if (own) {
      operatorChannel = norm(own.Channel);
      operatorEntry = own;
    }
  }
  // Фолбэк для тестов/GSM-путей без sip_username: доверяем явному каналу, но
  // НЕ транковому (транк — это абонент, см. выше).
  if (!operatorChannel && explicit && !explicitIsTrunk) {
    operatorChannel = explicit;
    operatorEntry = arr.find((ch) => norm(ch.Channel) === explicit) || null;
  }
  // Последний фолбэк: ищем по uid (Linkedid/Uniqueid), пропуская Local/ и транк.
  if (!operatorChannel && uid) {
    for (const ch of arr) {
      const name = norm(ch.Channel);
      if (name.indexOf('Local/') === 0) continue;
      if (isTrunkLeg(name)) continue;
      if (norm(ch.Linkedid) === uid || norm(ch.Uniqueid) === uid) {
        operatorChannel = name;
        operatorEntry = ch;
        break;
      }
    }
  }

  // 2) Плечо АБОНЕНТА (far leg) — то, что реально переводим.
  let farLeg = null;
  if (explicitIsTrunk) {
    // Явный транковый канал = абонент (входящий звонок либо GSM-плечо).
    farLeg = explicit;
  } else if (explicit && explicit !== operatorChannel) {
    farLeg = explicit;
  }

  // ИСПРАВЛЕНО 19.11.2026. Звонок на МОБИЛЬНЫЙ оператора ломал перевод:
  // оба плеча идут через транк (PJSIP/mango-trunk-*), и ни одно не похоже на
  // канал оператора (PJSIP/u<id>-*). Из-за этого operatorChannel = null,
  // pickPartnerChannel(null) = null → transferChannel = null →
  // «channel required» → 409 на фронте. Жалоба: «перевод сломался,
  // раньше работал».
  //
  // Теперь: если канал оператора не опознан по sip_username, ищем его по
  // НОМЕРУ ТЕЛЕФОНА в Exten / CallerID / имени канала. Номер оператора —
  // ctx.mobile (pbx_operators.mobile_phone / users.phone).
  if (!operatorChannel && ctx.mobile) {
    const digits = String(ctx.mobile).replace(/\D/g, '').slice(-10);
    if (digits) {
      for (const ch of arr) {
        const name = norm(ch.Channel);
        if (name.indexOf('Local/') === 0) continue;
        const exten = String(ch.Exten || '').replace(/\D/g, '').slice(-10);
        const cid = String(
          ch.CallerIDNum || ch.ConnectedLineNum || ch.DestCallerIDNum || ''
        ).replace(/\D/g, '').slice(-10);
        const chanDigits = name.replace(/\D/g, '');
        if (
          (exten && exten === digits)
          || (cid && cid === digits)
          || (chanDigits && chanDigits.endsWith(digits))
        ) {
          operatorChannel = name;
          operatorEntry = ch;
          break;
        }
      }
    }
  }

  if (!farLeg) farLeg = pickPartnerChannel(arr, operatorChannel, operatorEntry);

  // Оба плеча транковые (звонок на мобильный): оператора опознали по номеру
  // в Exten — переводим ВТОРОЕ плечо, а не его.
  if (!farLeg && operatorChannel) {
    for (const ch of arr) {
      const name = norm(ch.Channel);
      if (name === operatorChannel) continue;
      if (name.indexOf('Local/') === 0) continue;
      if (norm(ch.Linkedid) !== norm(operatorEntry && operatorEntry.Linkedid)) continue;
      farLeg = name;
      break;
    }
  }

  // Если оператор не опознан, но абонент известен (транк) — оператором считаем
  // партнёра абонента: это нужно для логов/возврата, исход перевода не меняет.
  if (!operatorChannel && farLeg) {
    const farEntry = arr.find((ch) => norm(ch.Channel) === farLeg) || null;
    const partner = pickPartnerChannel(arr, farLeg, farEntry);
    if (partner && partner !== farLeg) {
      operatorChannel = partner;
      operatorEntry = arr.find((ch) => norm(ch.Channel) === partner) || null;
    }
  }

  // UNIQUEID = pbx_uid (24.11.2026, #3389).
  //
  // После answer/bridge у failopen Dial поле Exten часто ПУСТОЕ — поиск
  // оператора по mobile ломается, а uid-поиск выше ПРОПУСКАЕТ транки.
  // Фронт при mobile шлёт channel:null и только pbx_uid → 409.
  //
  // Входящий: Uniqueid транка клиента = ASGARD_PBX_UID → farLeg = этот транк.
  // Исходящий WebRTC: Uniqueid = PJSIP/u* оператора (уже найден по sip) —
  // сюда с пустым farLeg почти не попадаем; если попали — партнёр = абонент.
  if (!farLeg && uid) {
    const uidHit = arr.find((ch) => {
      const name = norm(ch.Channel);
      return name.indexOf('Local/') !== 0 && norm(ch.Uniqueid) === uid;
    });
    if (uidHit) {
      const name = norm(uidHit.Channel);
      if (isTrunkLeg(name)) {
        farLeg = name;
        if (!operatorChannel) {
          const partner = pickPartnerChannel(arr, farLeg, uidHit);
          if (partner) {
            operatorChannel = partner;
            operatorEntry = arr.find((ch) => norm(ch.Channel) === partner) || null;
          }
        }
      } else if (isSelfSip(name)) {
        if (!operatorChannel) {
          operatorChannel = name;
          operatorEntry = uidHit;
        }
        if (!farLeg) farLeg = pickPartnerChannel(arr, operatorChannel, operatorEntry);
      }
    }
  }

  return {
    operatorChannel,
    transferChannel: farLeg || operatorChannel || null,
    partnerChannel: farLeg,
  };
}

/** Партнёр в мосте: с тем же Linkedid, не сам канал, не служебный Local/. */
function pickPartnerChannel(list, operatorChannel, operatorEntry) {
  const norm = (s) => String(s || '');
  if (!operatorChannel) return null;
  const linkedId = operatorEntry ? norm(operatorEntry.Linkedid) : '';
  if (!linkedId) return null;
  for (const ch of list) {
    const name = norm(ch.Channel);
    if (name === operatorChannel) continue;
    if (name.indexOf('Local/') === 0) continue;
    if (norm(ch.Linkedid) === linkedId) return name;
  }
  return null;
}

async function resolveTransferDial(db, body) {
  const empty = {
    dial: '',
    timeout: 30,
    fallback: '',
    fallbackTimeout: 20,
    returnDial: '',
    returnTimeout: 30,
    targets: [],
  };
  if (!db || !body) return empty;
  const targetRaw = body.target;
  if (targetRaw == null || targetRaw === '') return empty;

  const client = await db.connect();
  try {
    const cfg = await loadPbxConfig(client);
    let op = null;
    const asNum = Number(targetRaw);
    // Ищем сотрудника по числовому id ТОЛЬКО если цель похожа на внутренний id,
    // а не на телефон: 11-значный номер (79199900139) не влезает в int4 и ронял
    // запрос «out of range for type integer» (найдено верификатором 16.10.2026).
    const looksLikeUserId = Number.isFinite(asNum)
      && asNum > 0
      && asNum <= 2147483647
      && String(asNum) === String(targetRaw).trim();
    if (looksLikeUserId) {
      // ИЩЕМ ОТ users, а не от pbx_operators (инцидент 16.10.2026).
      // Раньше JOIN (INNER) по pbx_operators отсекал сотрудников без строки
      // оператора (Тумаева, OFFICE_MANAGER): опознание падало, и её внутренний
      // ID «3471» уходил в Dial как НОМЕР ТЕЛЕФОНА → PJSIP/3471@mango-trunk →
      // congested → звонок рвался. LEFT JOIN даёт мобильный из users.phone /
      // user_call_status.fallback_mobile даже без записи оператора.
      const { rows } = await client.query(
        `SELECT o.*,
                u.id AS uid,
                u.phone AS user_phone,
                ucs.fallback_mobile,
                COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone
         FROM users u
         LEFT JOIN pbx_operators o ON o.user_id = u.id
         LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
         WHERE u.id = $1`,
        [asNum]
      );
      op = rows[0] || null;
    }
    if (!op) {
      const digits = String(targetRaw).replace(/\D/g, '');
      if (digits) {
        // ИЩЕМ ОТ users (LEFT JOIN) — сотрудник с телефоном, но без строки
        // оператора, всё равно должен опознаваться по номеру/sip-username.
        const { rows } = await client.query(
          `SELECT o.*,
                  u.id AS uid,
                  u.phone AS user_phone,
                  ucs.fallback_mobile,
                  COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone
           FROM users u
           LEFT JOIN pbx_operators o ON o.user_id = u.id
           LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
           WHERE o.sip_username = $1
              OR regexp_replace(COALESCE(o.mobile_phone,''), '\\D', '', 'g') = $2
              OR regexp_replace(COALESCE(u.phone,''), '\\D', '', 'g') = $2
           LIMIT 1`,
          [String(targetRaw), digits]
        );
        op = rows[0] || null;
      }
    }
    // Нормализация: у сотрудника без строки оператора o.user_id = NULL —
    // берём id из users (u.uid), иначе нога перевода запишется без владельца.
    if (op) op.user_id = op.user_id || op.uid || 0;
    // Мобильный может лежать в users.phone/fallback_mobile — подставляем,
    // чтобы каскад «браузер → мобильный» работал и без pbx_operators.mobile_phone.
    if (op && !op.mobile_phone) op.mobile_phone = op.user_phone || op.fallback_mobile || null;

    let targets = [];
    if (op) {
      // КАСКАД перевода (12.10.2026): браузер → мобильный → возврат (ret).
      // Раньше при target_mode='webrtc' и офлайн-сотруднике Dial(PJSIP/uX)
      // падал «No route to destination» и рвал звонок ОБОИМ. Теперь всегда
      // строим упорядоченную цепочку [webRTC (15с), mobile (15с)] — dialplan
      // [blind] уже умеет: Dial(TRANSFER_DIAL) → не ANSWER → Dial(TRANSFER_FALLBACK)
      // → не ANSWER → ret. Офлайн-webRTC падает моментально (CHANUNAVAIL) → сразу mobile.
      // ВАЖНО: для перевода берём ОБА канала независимо от receive_mode оператора
      // (иначе browser-mode оператор не имел бы мобильного фолбэка).
      const wantMode = body.target_mode === 'mobile' || body.target_mode === 'webrtc'
        ? body.target_mode : null;
      const webTarget = op.sip_username ? {
        userId: op.user_id,
        targetType: 'webrtc',
        targetAddr: op.sip_username,
        role: 'ring',
        ringSec: TRANSFER_BROWSER_SEC,
        sortOrder: 0,
      } : null;
      const mobTarget = op.mobile_phone ? {
        userId: op.user_id,
        targetType: 'mobile',
        targetAddr: op.mobile_phone,
        role: 'ring',
        ringSec: TRANSFER_MOBILE_SEC,
        sortOrder: 1,
      } : null;
      if (wantMode === 'mobile') {
        // Явно выбрали «На мобильный» — сразу мобильный, без попытки браузера.
        targets = [mobTarget].filter(Boolean);
      } else {
        // «В СРМ» или выбор не задан → каскад: браузер 15с → мобильный 15с.
        targets = [webTarget, mobTarget].filter(Boolean);
      }
    } else if (/^[A-Za-z0-9_.-]+$/.test(String(targetRaw)) && !/^\d+$/.test(String(targetRaw))) {
      // СЃС‹СЂРѕР№ sip username
      targets = [{
        userId: 0,
        targetType: 'webrtc',
        targetAddr: String(targetRaw),
        role: 'ring',
        ringSec: cfg.browser_ring_sec ?? 5,
        sortOrder: 0,
      }];
    } else {
      // ФОЛБЭК: транк-набор «как есть». НО (инцидент 16.10.2026) голый
      // внутренний ID сотрудника (4–5 цифр) НЕ номер телефона — раньше «3471»
      // улетал в PJSIP/3471@mango-trunk → congested → сброс. Внешний номер
      // принимаем только как правдоподобный телефон (>= 10 цифр). Иначе —
      // пусто: перевод не состоится, но звонок не оборвётся фальшивым набором.
      const digits = String(targetRaw).replace(/\D/g, '');
      if (digits && digits.length >= 10) {
        targets = [{
          userId: 0,
          targetType: 'mobile',
          targetAddr: digits,
          role: 'ring',
          ringSec: cfg.mobile_ring_sec ?? 20,
          sortOrder: 0,
        }];
      } else if (digits) {
        console.warn('[pbx] transfer target unresolved (looks like internal id, not a phone)', JSON.stringify({
          target: targetRaw, digits,
        }));
      }
    }

    // Перевод: УПОРЯДОЧЕННЫЙ каскад ЦЕЛИ (webrtc → mobile). НЕ звать
    // buildDialVars с полным cfg — он подмешивает inbound late_fallback
    // (Андросов+Олеся) в TRANSFER_FALLBACK, и при неответе цели звонок
    // уходит в резерв вместо ret к инициатору (инцидент 03.12.2026 09:11).
    const first = targets[0] || null;
    const second = targets[1] || null;
    const dial = first ? (targetToDialPart(first) || '') : '';
    const fallback = second ? (targetToDialPart(second) || '') : '';
    const ringTimeout = first
      ? (first.targetType === 'mobile' ? TRANSFER_MOBILE_SEC : TRANSFER_BROWSER_SEC)
      : TRANSFER_MOBILE_SEC;
    const fallbackTimeout = second
      ? (second.targetType === 'mobile' ? TRANSFER_MOBILE_SEC : TRANSFER_BROWSER_SEC)
      : TRANSFER_MOBILE_SEC;

    let returnDial = '';
    if (body.user_id) {
      // Инициатор перевода тоже может быть без строки pbx_operators —
      // ищем от users (LEFT JOIN), иначе возврат (ret) не построится.
      const { rows: initRows } = await client.query(
        `SELECT o.sip_username, o.webrtc_registered, o.receive_mode,
                COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone
         FROM users u
         LEFT JOIN pbx_operators o ON o.user_id = u.id
         LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
         WHERE u.id = $1`,
        [body.user_id]
      );
      const init = initRows[0];
      // Blind рвёт мост: инициатор уже вышел. Звоним ему снова.
      // Мобильный первым — WebRTC часто offline после ухода из разговора.
      const retParts = [];
      if (init?.mobile_phone) {
        const m = targetToDialPart({
          targetType: 'mobile',
          targetAddr: init.mobile_phone,
        });
        if (m) retParts.push(m);
      }
      if (init?.sip_username) retParts.push(`PJSIP/${init.sip_username}`);
      returnDial = retParts.join('&');
    }

    return {
      dial,
      timeout: ringTimeout,
      fallback,
      fallbackTimeout,
      returnDial,
      returnTimeout: Math.max(TRANSFER_MOBILE_SEC, 30),
      targets,
    };
  } finally {
    client.release();
  }
}

function createCmdServer() {
  return http.createServer(async (req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const secret = req.headers['x-pbx-secret'];
    // Hangup finalize + health: loopback-only, allow without secret вЂ”
    // Asterisk ${ENV(PBX_CMD_SECRET)} С‡Р°СЃС‚Рѕ РЅРµ РІРёРґРёС‚ pbx.env asgard-pbx.
    // РћСЃС‚Р°Р»СЊРЅС‹Рµ CMD (AMI answer/hangup/вЂ¦) вЂ” С‚РѕР»СЊРєРѕ СЃ СЃРѕРІРїР°РґРµРЅРёРµРј secret.
    const openPaths = url.pathname === '/recording/finalize' || url.pathname === '/health';
    if (!openPaths) {
      if (!config.pbxCmdSecret || secret !== config.pbxCmdSecret) {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }
    } else if (config.pbxCmdSecret && secret && secret !== config.pbxCmdSecret) {
      // If client sends a wrong secret on open path вЂ” still reject (tamper signal)
      res.writeHead(401);
      res.end('Unauthorized');
      return;
    }

    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    // Р”РёР°РіРЅРѕСЃС‚РёРєР°: РІРёРґРµС‚СЊ, РґРѕС…РѕРґСЏС‚ Р»Рё РІРЅСѓС‚СЂРµРЅРЅРёРµ РІС‹Р·РѕРІС‹ (dialplan h-curl, AMI-С…СѓРєРё).
    if (process.env.PBX_CMD_DEBUG === '1') {
      console.log(`[cmd] ${req.method} ${url.pathname} from ${remote}`);
    }

    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return send(200, {
          ok: true,
          ami: amiConfigured(),
          agi_port: config.agiPort,
        });
      }

      let body = {};
      if (req.method === 'POST' || req.method === 'PUT') {
        body = await parseBody(req);
      }

      const ami = getAmiClient();
      const db = getPool();

      if (req.method === 'POST' && url.pathname === '/call/originate') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        // РљР»РёРє-С‚Сѓ-РєРѕР»Р» РёР· CRM: { number, user_id } в†’ СЃРµСЂРІРµСЂРЅС‹Р№ originate С‡РµСЂРµР· С‚СЂР°РЅРє.
        if (!body.channel && (body.number || body.exten)) {
          const r = await originateOutbound(db, body);
          return send(200, r);
        }
        const r = await ami.originate(body);
        return send(200, { ok: true, ami: r });
      }
      if (req.method === 'POST' && url.pathname === '/call/hangup') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        // Отказ и завершение — РАЗНЫЕ операции (02.11.2026).
        // При параллельном обзвоне Dial(PJSIP/u1&PJSIP/u2) у всех плеч ОДИН
        // Linkedid (pbx_uid). Раньше отказ одного оператора сносил все каналы
        // по Linkedid — клиент слышал сброс, хотя второй ещё не взял трубку.
        // Теперь: decline — только свой канал; завершение — все плечи.
        const isDecline = body.decline === true || body.state === 'ringing';
        const uid = String(body.pbx_uid || body.call_id || '').replace(/^pbx_/, '');
        const wantChannel = String(body.channel || '');
        // WebRTC: клиент шлёт BYE сам, но если сессия зависла — снимаем плечо по
        // SIP-эндпоинту оператора (`PJSIP/<sip_username>`).
        let sipUser = '';
        if (body.user_id && db) {
          try {
            const r = await db.query('SELECT sip_username FROM pbx_operators WHERE user_id = $1', [body.user_id]);
            sipUser = String((r.rows[0] || {}).sip_username || '');
          } catch (_) { /* ignore */ }
        }
        let hung = 0;
        if (uid || wantChannel || sipUser) {
          try {
            const res = await ami.coreShowChannels();
            const channels = (res && res.List && Array.isArray(res.List)) ? res.List : [];
            for (const ch of channels) {
              const name = String(ch.Channel || '');
              const linked = String(ch.Linkedid || '');
              const unique = String(ch.Uniqueid || '');
              // Клиент шлёт dial-string («PJSIP/79…@mango-trunk»), а живой канал
              // называется с суффиксом («…-0000001») — сверяем и по префиксу.
              const byChannel = wantChannel && (name === wantChannel || name.indexOf(wantChannel + '-') === 0);
              const bySip = sipUser && (name === 'PJSIP/' + sipUser || name.indexOf('PJSIP/' + sipUser + '-') === 0);
              // При отказе Linkedid НЕ используем: он общий для всех операторов
              // параллельного обзвона, иначе отказ рвал звонок у коллеги.
              const byUid = !isDecline && uid && (linked === uid || unique === uid);
              if (byUid || byChannel || bySip) {
                try { await ami.hangup(name); hung += 1; } catch (_) { /* next */ }
              }
            }
          } catch (_) { /* fall through to single channel */ }
        }
        if (wantChannel && !hung) {
          try { await ami.hangup(wantChannel); hung += 1; } catch (_) { /* ignore */ }
        }
        if (!hung && !body.channel && !uid && !sipUser) {
          return send(200, { ok: true, skipped: true, reason: 'no_channel' });
        }
        return send(200, { ok: true, hung, decline: isDecline });
      }
      if (req.method === 'POST' && url.pathname === '/call/redirect') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        await ami.redirect(body.channel, body.context || 'transfer', body.exten || 'blind', body.priority || 1);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/call/bridge') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        // Softphone answer: bridge client channel with agent channel if both given;
        // otherwise Redirect agent session is already bridged by Dial вЂ” just ACK + mark answered.
        if (body.channel1 && body.channel2) {
          await ami.bridge(body.channel1, body.channel2);
        }
        if (body.pbx_uid && body.user_id && db) {
          const { markCallAnswered } = require('./call-lifecycle');
          const c = await db.connect();
          try {
            await markCallAnswered(c, body.pbx_uid, body.user_id);
          } finally {
            c.release();
          }
        }
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/call/answer') {
        // Alias used by CRM API
        if (body.pbx_uid && db) {
          const { markCallAnswered } = require('./call-lifecycle');

          // ИСПРАВЛЕНО 19.11.2026. Жалоба: «ответил не Андросов, а задача
          // упала мне и в журнале я».
          //
          // Причина: markCallAnswered писал body.user_id, то есть того, КТО
          // НАЖАЛ кнопку в CRM. При параллельном обзвоне (мобильный дежурного
          // + браузеры) кнопку «ответить» мог нажать один, а трубку снял
          // другой. Реальный победитель виден только в Asterisk.
          //
          // Теперь: спрашиваем AMI, чей канал ответил (answered/bridged),
          // и записываем ЕГО. body.user_id — только запасной вариант.
          let answeredBy = null;
          let answerVia = 'unknown';
          try {
            const uid = String(body.pbx_uid || body.call_id || '').replace(/^pbx_/, '');
            if (amiConfigured() && uid) {
              const res = await ami.coreShowChannels();
              const list = (res && res.List) || [];
              const dial = await db.query(
                `SELECT target_type, target_addr, user_id, outcome, talk_ms
                   FROM pbx_call_legs
                  WHERE call_id = ANY($1::text[])
                  ORDER BY leg_seq`,
                [[String(body.pbx_uid), 'pbx_' + uid, uid]]
              );
              const pick = pickAnsweredOperator(list, dial.rows || []);
              if (pick && pick.userId) answeredBy = pick.userId;
              if (pick) {
                // Где ответили: браузер или телефон (V490).
                answerVia = pick.targetType === 'webrtc' ? 'webrtc'
                  : (pick.targetType === 'mobile' ? 'mobile' : 'unknown');
              }
              if (pick) {
                console.log(`[pbx] call/answer ${uid}: реально ответил ${pick.targetType}:${pick.targetAddr}`
                  + (pick.viaAmi ? ' (по AMI)' : ' (по плечам)')
                  + (body.user_id && Number(body.user_id) !== Number(pick.userId) ? ` — кнопку нажал ${body.user_id}` : ''));
              }
            }
          } catch (e) {
            console.warn('[pbx] call/answer: определить ответившего не удалось:', e.message);
          }
          const finalUserId = answeredBy || body.user_id;
          if (!finalUserId) return send(200, { ok: true });

          const c = await db.connect();
          try {
            // answer_via: где ответили (V490). Источник — определённое плечо.
            await markCallAnswered(c, body.pbx_uid, finalUserId, { via: answerVia });

            // ОТМЕТИТЬ ПЛЕЧО ОТВЕТИВШИМ (19.11.2026).
            //
            // Требование: «чтобы talk_ms и outcome у плеч заполнялись при
            // ответе — тогда бэкфилл станет достоверным».
            //
            // Зачем: ring-плечи создаются в AGI с ring_ms, но при ответе
            // никто их не обновлял. Из-за этого нельзя было понять, кто
            // реально говорил: outcome/talk_ms пустые у всех плеч. Бэкфилл
            // answer_via опирался на answered_by, а там бывал неверный
            // сотрудник (старый баг /call/answer).
            //
            // Теперь у ответившего плеча ставим outcome='answered' и talk_ms
            // (длительность от старта плеча до текущего момента), а у
            // остальных — 'no_answer'. Кто ответил — видно однозначно.
            if (answeredBy) {
              const pbxUidStr = String(body.pbx_uid || body.call_id || '').replace(/^pbx_/, '');
              try {
                // ВАЖНО (19.11.2026): допустимые значения outcome заданы
                // constraint pbx_call_legs_outcome_check:
                //   answered | timeout | busy | rejected | no_dtmf | failed
                //   | cancelled | bridged
                // Значения 'no_answer' в списке НЕТ. Первая версия писала его,
                // UPDATE падал с violate check constraint, и плечи не
                // обновлялись вовсе (симптом: «в журнале ничего не изменилось»).
                // Для тех, кто не взял, правильно 'cancelled'.
                await c.query(
                  `UPDATE pbx_call_legs
                      SET outcome = CASE WHEN user_id = $2 THEN 'answered' ELSE 'cancelled' END,
                          talk_ms = CASE WHEN user_id = $2
                                    THEN GREATEST(0, (EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000)::int)
                                    ELSE talk_ms END,
                          ended_at = CASE WHEN user_id = $2 THEN NULL ELSE COALESCE(ended_at, NOW()) END
                    WHERE call_id = ANY($1::text[])
                      AND role = 'ring'`,
                  [[String(body.pbx_uid), 'pbx_' + pbxUidStr, pbxUidStr], Number(answeredBy)]
                );
              } catch (legErr) {
                console.warn('[pbx] call/answer: отметка плеч не удалась:', legErr.message);
              }
            }
          } finally {
            c.release();
          }
        }
        if (amiConfigured() && body.channel1 && body.channel2) {
          await ami.bridge(body.channel1, body.channel2);
        }
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/call/transfer') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        // ВАЖНО (корень сброса звонка при переводе, 10.10.2026):
        // Переводить нужно ПЛЕЧО АБОНЕНТА (клиента/собеседника), а не плечо
        // оператора. Раньше redirect вешался на канал оператора (PJSIP/u<id>),
        // и перевод «на себя» (оператор = цель) давал Dial(PJSIP/u3474) самому
        // себе → busy → fail → Hangup обоим. Для коллеги — абонент оставался
        // один в мосту и тоже обрывался.
        // Теперь: находим канал оператора по pbx_uid/Linkedid, среди каналов с
        // тем же Linkedid выбираем ПАРТНЁРА (а не сам канал и не Local/),
        // и редиректим именно его. Оператор выходит из звонка.
        const uid = String(body.pbx_uid || body.call_id || '').replace(/^pbx_/, '');
        let sipUser = '';
        // Мобильный оператора нужен, чтобы опознать его транковое плечо:
        // при звонке на телефон ОБА плеча идут через mango-trunk, и канал
        // оператора не похож на PJSIP/u<id>-* (баг перевода 19.11.2026).
        let operatorMobile = '';
        if (body.user_id && db) {
          try {
            const r = await db.query(
              `SELECT o.sip_username,
                      COALESCE(NULLIF(BTRIM(o.mobile_phone), ''),
                               NULLIF(BTRIM(u.phone), '')) AS mobile
                 FROM pbx_operators o
                 JOIN users u ON u.id = o.user_id
                WHERE o.user_id = $1`,
              [body.user_id]
            );
            sipUser = String((r.rows[0] || {}).sip_username || '');
            operatorMobile = String((r.rows[0] || {}).mobile || '');
          } catch (_) { /* ignore */ }
        }
        let operatorChannel = body.channel || null;
        let transferChannel = null;
        let amiChannelsSnap = [];
        try {
          const res = await ami.coreShowChannels();
          amiChannelsSnap = (res && res.List) || [];
          const pick = pickTransferChannels(amiChannelsSnap, {
            channel: body.channel, uid, sipUser, mobile: operatorMobile,
          });
          operatorChannel = pick.operatorChannel;
          transferChannel = pick.transferChannel;
        } catch (_) { /* ниже попробуем фолбэки */ }
        // 3) Фолбэк: явный channel от клиента (GSM-путь / тесты).
        if (!transferChannel && body.channel) transferChannel = body.channel;
        // 4) Последний фолбэк: сам канал оператора (для не-бридж-сценариев).
        if (!transferChannel) transferChannel = operatorChannel;
        if (!transferChannel) {
          try {
            console.warn('[pbx] transfer channel required', JSON.stringify({
              uid, sipUser: sipUser || null,
              has_mobile: !!operatorMobile,
              body_channel: body.channel || null,
              channels: amiChannelsSnap.slice(0, 12).map((c) => ({
                ch: c.Channel, uid: c.Uniqueid, lid: c.Linkedid, ex: c.Exten || '',
              })),
            }));
          } catch (_) { /* лог не критичен */ }
          throw new Error('channel required');
        }
        const mode = body.mode || 'blind';
        const resolved = await resolveTransferDial(db, body);

        // КАСКАД (12.10.2026): раньше здесь была БЛОКИРОВКА 409 target_offline —
        // если сотрудник офлайн, перевод запрещался. Это было неверно: нужен
        // фолбэк. Теперь офлайн-webRTC просто падает моментально (CHANUNAVAIL)
        // в [blind], и dialplan сразу переходит к мобильному (TRANSFER_FALLBACK),
        // затем к возврату инициатору (ret). Ничего не блокируем.
        // Проверку isEndpointAvailable оставляем только как подсказку в уведомлении
        // (не влияет на ход перевода).
        let targetWebrtcOffline = false;
        if (/^PJSIP\/u\d+$/i.test(String(resolved.dial || '')) && typeof ami.isEndpointAvailable === 'function') {
          try {
            const epName = String(resolved.dial).split('/')[1];
            const av = await ami.isEndpointAvailable(epName);
            targetWebrtcOffline = !av.available;
          } catch (_) { /* не смогли проверить — не влияем на перевод */ }
        }

        const xferNotify = {
          event: 'call:transfer',
          user_id: body.user_id,
          data: {
            status: 'trying',
            mode,
            target: body.target,
            target_mode: body.target_mode || null,
            dial: resolved.dial,
            return_dial: resolved.returnDial,
          },
        };
        if (mode === 'consult') {
          // Консультативный: оператора на hold, к цели — отдельное плечо.
          await ami.redirect(operatorChannel || transferChannel, 'hold', 's', 1);
          const consultChan = resolved.dial || (body.target
            ? (String(body.target).includes('/') ? body.target : `PJSIP/${body.target}`)
            : null);
          if (consultChan) {
            await ami.originate({
              channel: consultChan,
              context: 'transfer',
              exten: 'consult',
              priority: 1,
              async: true,
              variable: [
                `CONSULT_TARGET=${body.target || ''}`,
                `TRANSFER_DIAL=${resolved.dial || ''}`,
                `TRANSFER_TIMEOUT=${resolved.timeout || 30}`,
              ].join(','),
            });
          }
        } else {
          // Слепой: переносим ПЛЕЧО АБОНЕНТА на цель. Оператор выходит из звонка
          // (его канал после redirect клиента сам закончится — мост распадётся).
          await ami.setVar(transferChannel, 'TRANSFER_TARGET', body.target || '');
          await ami.setVar(transferChannel, 'TRANSFER_DIAL', resolved.dial || '');
          await ami.setVar(transferChannel, 'TRANSFER_TIMEOUT', String(resolved.timeout || 30));
          await ami.setVar(transferChannel, 'TRANSFER_FALLBACK', resolved.fallback || '');
          await ami.setVar(transferChannel, 'TRANSFER_FALLBACK_TO', String(resolved.fallbackTimeout || 20));
          // Возврат к инициатору бессмыслен для плеча абонента: если цель не
          // ответила, клиент должен услышать возврат к оператору, а не тишину.
          await ami.setVar(transferChannel, 'TRANSFER_RETURN_DIAL', resolved.returnDial || '');
          await ami.setVar(transferChannel, 'TRANSFER_RETURN_TO', String(resolved.returnTimeout || 30));
          await ami.redirect(transferChannel, 'transfer', 'blind', 1);
        }
        // Персистенция перевода (11.10.2026): «кто, на кого, когда». Раньше уходило
        // только pg_notify (SSE) — в истории не оставалось, и третьего спикера
        // (сотрудник, на кого перевели) взять было неоткуда. Пишем плечо в
        // pbx_call_legs со своим started_at (время близко к реальному моменту
        // redirect). role: transfer_blind / transfer_consult.
        try {
          if (db) {
            // call_id: pbx_uid от фронта (WebRTC исходящий) ИЛИ Linkedid канала
            // оператора (у исходящих из браузера pbx_uid не всегда приходит —
            // тогда плечо писалось с пустым call_id и не привязывалось к звонку).
            let callId = String(body.pbx_uid || body.call_id || '');
            if (!callId && operatorChannel) {
              try {
                const chs = await ami.coreShowChannels();
                const oc = ((chs && chs.List) || []).find(
                  (ch) => String(ch.Channel || '') === operatorChannel
                );
                if (oc && oc.Linkedid) callId = String(oc.Linkedid);
              } catch (_) { /* ignore */ }
            }
            const c = await db.connect();
            let legSeq = 99;
            try {
              const seqRes = await c.query(
                'SELECT COALESCE(MAX(leg_seq), 0) + 1 AS next FROM pbx_call_legs WHERE call_id = $1',
                [callId]
              );
              legSeq = seqRes.rows[0].next;
            } catch (_) { /* оставим дефолт */ }
            try {
              // ИСПРАВЛЕНО 19.11.2026. Жалоба: «перевёл на Морозова, но в
              // журнале этого не видно».
              //
              // Причина: в user_id писался body.user_id — тот, кто ПЕРЕВОДИЛ
              // (3474), а не кому перевели (3475). В итоге плечо перевода
              // оказывалось на инициаторе, и Морозов в истории не появлялся.
              //
              // Теперь: user_id — получатель перевода (target), а инициатор
              // сохраняется в meta.from_user_id для аудита «кто перевёл».
              const targetUserId = Number(body.target);
              const targetIsUser = Number.isFinite(targetUserId) && targetUserId > 0;
              // Исход 'trying' до факта ответа (03.12.2026). Раньше писали
              // 'bridged' сразу — журнал показывал «Хосе перевод» даже когда
              // он не взял (09:11). DialStatus у Mango врёт (#3334), поэтому
              // финальный answered/timeout ставят: DialEnd (подсказка) +
              // Mango summary по номеру в target_addr (источник истины).
              const firstTarget = (resolved.targets && resolved.targets[0]) || null;
              const legAddr = firstTarget?.targetAddr
                ? String(firstTarget.targetAddr)
                : String(body.target || '');
              await c.query(
                `INSERT INTO pbx_call_legs
                   (call_id, leg_seq, user_id, target_type, target_addr, role, outcome, meta, started_at)
                 VALUES ($1,$2,$3,$4,$5,$6,'trying',$7::jsonb,NOW())`,
                [
                  callId,
                  legSeq,
                  targetIsUser ? targetUserId : null,
                  firstTarget?.targetType || (body.target_mode === 'mobile' ? 'mobile' : 'webrtc'),
                  legAddr,
                  mode === 'consult' ? 'transfer_consult' : 'transfer_blind',
                  JSON.stringify({
                    to: body.target || null,
                    target_mode: body.target_mode || null,
                    from_user_id: body.user_id || null,
                    dial: resolved.dial || null,
                    operator_channel: operatorChannel || null,
                  }),
                ]
              );
              // ОДНА КАРТОЧКА НА КЛИЕНТА (инцидент 28.10.2026): перевод не должен
              // выглядеть в журнале как отдельный исходящий на номер Асгарда.
              //
              // ДВА ИСПРАВЛЕНИЯ 29.10.2026 (баг был мой):
              // 1) Строка плеча оператора создаётся С ТЕМ ЖЕ pbx_uid (передаётся
              //    в finalize), поэтому поиск «головной» строки по pbx_uid
              //    находил её саму → parent_call_id = id, и журнал прятал
              //    ХОРОШИЙ звонок (фильтр parent_call_id IS NULL). Ищем строго
              //    по direction <> 'internal'.
              // 2) У внутреннего звонка нет pbx_uid, поэтому установка не
              //    привязывалась к исходному входящему. Окно поиска 2 минуты —
              //    время разговора с клиентом до перевода.
              try {
                const parent = await c.query(
                  `SELECT id, client_number,
                          CASE WHEN direction = 'inbound' THEN from_number ELSE to_number END AS num
                     FROM call_history
                    WHERE COALESCE(direction, '') <> 'internal'
                      AND (pbx_uid = $1 OR call_id = $1 OR call_id = $2)
                    ORDER BY (pbx_uid = $1) DESC NULLS LAST, id ASC
                    LIMIT 1`,
                  [callId, 'pbx_' + callId]
                );
                const p = parent.rows[0];
                if (p && p.id) {
                  const clientNum = p.client_number
                    || (/mangosip|bitrix24|^sip:|^92\.242\.61\.184$/i.test(String(p.num || '')) ? null : p.num);
                  await c.query(
                    `UPDATE call_history
                        SET parent_call_id = COALESCE(parent_call_id, $1),
                            client_number = COALESCE(client_number, $2),
                            updated_at = NOW()
                      WHERE (pbx_uid = $3 OR call_id = $3 OR call_id = $4)
                        AND COALESCE(direction, '') <> 'internal'
                        AND id <> $1`,
                    [p.id, clientNum || null, callId, 'pbx_' + callId]
                  );
                  // Внутренняя строка (сама установка) — привязываем отдельно:
                  // у неё нет pbx_uid, ищем по номеру цели + времени.
                  await c.query(
                    `UPDATE call_history
                        SET parent_call_id = COALESCE(parent_call_id, $1),
                            client_number = COALESCE(client_number, $2),
                            updated_at = NOW()
                      WHERE id = (
                        SELECT id FROM call_history
                         WHERE direction = 'internal'
                           AND parent_call_id IS NULL
                           AND to_number = $3
                           AND ABS(EXTRACT(EPOCH FROM (created_at - NOW()))) < 150
                         ORDER BY created_at DESC
                         LIMIT 1
                      )`,
                    [p.id, clientNum || null, String(body.target || '')]
                  );
                }
              } catch (_) { /* свёртка не критична для перевода */ }
            } finally { c.release(); }
          }
        } catch (_) { /* персистенция не должна ронять перевод */ }
        try { await notifyTransfer(db, xferNotify); } catch (_) { /* ignore */ }
        return send(200, { ok: true, mode, channel: transferChannel, operator_channel: operatorChannel, transfer: resolved });
      }
      if (req.method === 'POST' && url.pathname === '/operator/maintenance') {
        if (!db) throw new Error('DATABASE_URL not set');
        const activeIds = [...activeChannels.values()].map((v) => v.userId).filter(Boolean);
        const result = await runOperatorMaintenance(db, {
          now: body.now ? new Date(body.now) : new Date(),
          activeUserIds: activeIds,
        });
        return send(200, { ok: true, ...result });
      }
      if (req.method === 'POST' && url.pathname === '/call/hold') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        if (!body.channel) {
          // GSM-СЂРµР¶РёРј: СѓРґРµСЂР¶РёРІР°С‚СЊ РІ Asterisk РЅРµС‡РµРіРѕ.
          return send(200, { ok: true, skipped: true, reason: 'no_channel' });
        }
        if (body.hold === false) {
          await ami.redirect(body.channel, 'from-mango-inbound', 's', 1);
        } else {
          await ami.redirect(body.channel, 'hold', 's', 1);
        }
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/call/setvar') {
        if (!amiConfigured()) throw new Error('AMI not configured');
        await ami.setVar(body.channel, body.variable, body.value);
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && url.pathname === '/recording/finalize') {
        const r = await finalizeOnHangup(db, body);
        if (!r.ok && r.reason === 'pending_file') {
          return send(202, r);
        }
        if (!r.ok) return send(400, r);
        return send(200, r);
      }
      if (req.method === 'POST' && url.pathname === '/recording/voicemail') {
        const r = await saveVoicemail(db, body);
        if (!r.ok) return send(400, r);
        return send(200, r);
      }
      if (req.method === 'POST' && url.pathname === '/dial/plan') {
        if (!db) throw new Error('DATABASE_URL not set');
        const client = await db.connect();
        try {
          const pbxConfig = await loadPbxConfig(client);
          const dutyUserId = await loadDutyUserIdMsk(client);
          const operators = await loadOperators(client);
          const plan = buildRingPlan(operators, dutyUserId, pbxConfig, new Date());
          const dial = buildDialVars(plan.targets, pbxConfig);
          return send(200, { ...plan, dial });
        } finally {
          client.release();
        }
      }
      if (req.method === 'POST' && url.pathname === '/operator/webrtc') {
        if (!db) throw new Error('DATABASE_URL not set');
        const userId = body.user_id;
        if (!userId) throw new Error('user_id required');
        const registered = !!body.registered;
        await db.query(
          `INSERT INTO pbx_operators (user_id, webrtc_registered, last_seen_at, updated_at)
           VALUES ($1, $2, NOW(), NOW())
           ON CONFLICT (user_id) DO UPDATE SET
             webrtc_registered = $2,
             last_seen_at = NOW(),
             updated_at = NOW()`,
          [userId, registered]
        );
        try {
          const { setOperatorOnline } = require('./ast-db-fallback');
          await setOperatorOnline(userId, registered);
        } catch (_) { /* optional when AMI down */ }
        return send(200, { ok: true, webrtc_registered: registered });
      }

      send(404, { error: 'not_found' });
    } catch (err) {
      // Отдаём статус, который выставил обработчик (напр. 409 «оператор на WebRTC —
      // звонок инициируется из браузера»). Иначе клиент видит 500 на нормальный
      // случай и фронт решает, что звонок сломан (инцидент 09.10.2026).
      send(err.statusCode || 500, { error: err.message, via: err.via || undefined });
    }
  });
}

async function start() {
  agiServer = new AgiServer(config.agiPort, handleInboundAgi);
  await agiServer.start();
  console.log(`[asgard-pbx] AGI listening 127.0.0.1:${config.agiPort}`);

  cmdServer = createCmdServer();
  await new Promise((resolve) => {
    cmdServer.listen(config.cmdPort, config.cmdHost, resolve);
  });
  console.log(`[asgard-pbx] CMD HTTP ${config.cmdHost}:${config.cmdPort}`);

  const db = getPool();
  if (db) {
    notifyBridge = attachNotifyBridge(db);
    notifyBridge.emitter.on('error', (e) => console.error('[asgard-pbx] notify', e.message));
    // Сверка asgard_globals.conf с БД при старте — иначе ручная правка файла
    // молча уедет от pbx_config. Пустой/недоступный конфиг не затираем.
    try {
      const { spawnSync } = require('child_process');
      const gen = require('path').join(__dirname, '../../tools/gen_asterisk_globals.js');
      const check = spawnSync(process.execPath, [gen, '--check'], {
        encoding: 'utf8',
        timeout: 15000,
        env: process.env,
      });
      if (check.status !== 0) {
        console.warn('[asgard-pbx] globals drift — regenerating:', (check.stderr || check.stdout || '').trim());
        const regen = spawnSync(process.execPath, [gen], {
          encoding: 'utf8',
          timeout: 20000,
          env: process.env,
        });
        if (regen.status === 0 || regen.status === 2) {
          spawnSync('asterisk', ['-rx', 'dialplan reload'], { encoding: 'utf8', timeout: 10000 });
          console.log('[asgard-pbx] globals regenerated + dialplan reload');
        } else {
          console.warn('[asgard-pbx] globals regen failed:', (regen.stderr || regen.stdout || '').trim());
        }
      }
    } catch (e) {
      console.warn('[asgard-pbx] globals sync skipped:', e.message);
    }
    // Сразу поставить дежурного на линию, не ждать первую минуту.
    try {
      await runOperatorMaintenance(db, { activeUserIds: [] });
    } catch (e) {
      console.warn('[asgard-pbx] initial maintenance:', e.message);
    }
    const tick = async () => {
      try {
        const activeIds = [...activeChannels.values()].map((v) => v.userId).filter(Boolean);
        await runOperatorMaintenance(db, { activeUserIds: activeIds });
      } catch (e) {
        console.warn('[asgard-pbx] maintenance:', e.message);
      }
    };
    maintenanceTimer = setInterval(tick, 60 * 1000);
    if (typeof maintenanceTimer.unref === 'function') maintenanceTimer.unref();

    // Р“Р°СЂР°РЅС‚РёСЂРѕРІР°РЅРЅР°СЏ РїСЂРёРІСЏР·РєР° Р·Р°РїРёСЃРµР№: h-С…СѓРє/AMI-СЃРѕР±С‹С‚РёРµ РјРѕРіСѓС‚ РЅРµ РґРѕР»РµС‚РµС‚СЊ
    // (MixMonitor СЃР±СЂР°СЃС‹РІР°РµС‚ WAV РїРѕР·Р¶Рµ, curl РёР· dialplan РЅРµ РІСЃРµРіРґР° РїСЂРѕС…РѕРґРёС‚).
    const recTick = async () => {
      try {
        const r = await sweepRecordings(db, { lookbackMinutes: 20, limit: 30 });
        if (r.attached && r.attached.length) {
          console.log('[asgard-pbx] recordings attached:', r.attached.join(','));
        }
      } catch (e) {
        console.warn('[asgard-pbx] recording sweep:', e.message);
      }
    };
    recordingTimer = setInterval(recTick, 45 * 1000);
    if (typeof recordingTimer.unref === 'function') recordingTimer.unref();
    recTick();

    // RTP-телеметрия: ловим односторонний звук ПРИ ЖИЗНИ звонка, а не только
    // по записи. Причина появления — входящий 25.11 09:10 (тишина 4 с, клиент
    // положил трубку; в записи дорожка клиента -72 dB).
    const rtpTick = async () => {
      try {
        const { sampleRtp } = require('./rtp-watch');
        await sampleRtp({ db, ami: getAmiClient(), activeChannels });
      } catch (e) {
        console.warn('[asgard-pbx] rtp telemetry:', e.message);
      }
    };
    rtpTimer = setInterval(rtpTick, 10 * 1000);
    if (typeof rtpTimer.unref === 'function') rtpTimer.unref();
  }

  if (amiConfigured()) {
    const ami = getAmiClient();
    ami
      .connect()
      .then(() => {
        console.log('[asgard-pbx] AMI connected');
        // Backup path if dialplan `h`/curl missed: Hangup в†’ finalize by Uniqueid
        ami.on('event', async (msg) => {
          // Результат перевода (03.12.2026): DialStatus → meta + осторожный
          // outcome. ANSWER → answered. NOANSWER/BUSY/… → timeout, НО только
          // если ещё не answered (Mango summary / #3334: DialStatus врёт, а
          // entry_result=1 надёжнее — его пишет telephony webhook).
          if (msg && msg.Event === 'DialEnd' && db) {
            const target = String(msg.Destination || '');
            const uid = String(msg.Linkedid || msg.Uniqueid || '');
            const dialStatus = String(msg.DialStatus || '');
            if (uid && target) {
              try {
                await db.query(
                  `UPDATE pbx_call_legs
                      SET meta = COALESCE(meta, '{}'::jsonb)
                                 || jsonb_build_object('dial_status', $3::text, 'dial_time', $4::text),
                          outcome = CASE
                            WHEN $3 = 'ANSWER' THEN 'answered'
                            WHEN $3 IN ('NOANSWER','BUSY','CANCEL','CHANUNAVAIL','CONGESTION')
                              AND outcome IS DISTINCT FROM 'answered'
                              THEN 'timeout'
                            ELSE outcome
                          END,
                          ended_at = CASE
                            WHEN $3 IN ('ANSWER','NOANSWER','BUSY','CANCEL','CHANUNAVAIL','CONGESTION')
                              THEN COALESCE(ended_at, NOW())
                            ELSE ended_at
                          END
                    WHERE (call_id = $1 OR call_id = 'pbx_' || $1)
                      AND role IN ('transfer_blind','transfer_consult')
                      AND target_addr <> ''
                      AND (target_addr = $2
                           OR target_addr = regexp_replace($2, '\\D', '', 'g')
                           OR $2 LIKE '%' || regexp_replace(target_addr, '\\D', '', 'g') || '%'
                           OR COALESCE(meta->>'dial','') LIKE '%' || regexp_replace($2, '\\D', '', 'g') || '%')
                      AND started_at > NOW() - INTERVAL '5 minutes'`,
                  [uid, target, dialStatus, String(msg.DialTime || '')]
                );
              } catch (e) {
                console.warn('[asgard-pbx] transfer dial_status:', e.message);
              }
            }
          }
          if (!msg || msg.Event !== 'Hangup') return;
          const uid = msg.Uniqueid || msg.Linkedid;
          if (!uid || !db) return;
          // ЗАКРЫТИЕ ПЛЕЧ (25.11.2026). Звонок #3393 остался в журнале с
          // outcome=NULL и ended_at=NULL: плечо навсегда «в кольце», хотя
          // разговор был и клиент положил трубку. Бэкфилл и статистика
          // опираются на outcome — без него цифры врут.
          //
          // Логика: если у этого звонка уже есть answered-плечо, то все
          // остальные ring-плечи закрываем как 'cancelled'; ответившее
          // закрываем 'answered' с talk_ms. Если ответа не было — все
          // оставшиеся 'timeout' (по ним сработал резерв/почта).
          try {
            const uidIds = [String(uid), 'pbx_' + uid];
            const { rows: answered } = await db.query(
              `SELECT id, user_id, started_at FROM pbx_call_legs
                WHERE call_id = ANY($1::text[])
                  AND role = 'ring'
                  AND outcome = 'answered'
                LIMIT 1`,
              [uidIds]
            );
            const winner = answered[0] || null;
            if (winner) {
              await db.query(
                `UPDATE pbx_call_legs
                    SET outcome = 'answered',
                        ended_at = COALESCE(ended_at, NOW()),
                        talk_ms = COALESCE(NULLIF(talk_ms, 0),
                                           GREATEST(0, (EXTRACT(EPOCH FROM (NOW() - started_at)) * 1000)::int))
                  WHERE id = $1`,
                [winner.id]
              );
              await db.query(
                `UPDATE pbx_call_legs
                    SET outcome = 'cancelled',
                        ended_at = COALESCE(ended_at, NOW())
                  WHERE call_id = ANY($1::text[])
                    AND role = 'ring'
                    AND id <> $2
                    AND outcome IS NULL`,
                [uidIds, winner.id]
              );
            } else {
              await db.query(
                `UPDATE pbx_call_legs
                    SET outcome = 'timeout',
                        ended_at = COALESCE(ended_at, NOW())
                  WHERE call_id = ANY($1::text[])
                    AND role = 'ring'
                    AND outcome IS NULL
                    AND started_at > NOW() - INTERVAL '2 hours'`,
                [uidIds]
              );
            }
          } catch (e) {
            console.warn('[asgard-pbx] hangup→legs:', e.message);
          }
          // Входящий PBX без ответа: ringing → missed (не вечный ringing).
          // Переводы и плечи не трогаем — только source=pbx inbound без answered_by.
          try {
            const { rows: missRows } = await db.query(
              `UPDATE call_history SET
                 call_type = 'missed',
                 status = 'missed',
                 outcome = COALESCE(NULLIF(outcome, ''), 'no_answer'),
                 updated_at = NOW()
               WHERE pbx_uid = $1
                 AND source = 'pbx'
                 AND direction = 'inbound'
                 AND status = 'ringing'
                 AND answered_by IS NULL
                 AND COALESCE(duration, 0) = 0
                 AND COALESCE(duration_seconds, 0) = 0
                 AND started_at > NOW() - INTERVAL '10 minutes'
               RETURNING id, from_number, answered_by`,
              [String(uid)]
            );
            if (missRows[0]) {
              await db.query(
                `SELECT pg_notify($1, $2)`,
                [
                  'pbx_call_event',
                  JSON.stringify({
                    event: 'call:missed',
                    user_id: null,
                    data: {
                      call_id: 'pbx_' + uid,
                      pbx_uid: String(uid),
                      reason: 'no_answer',
                      from_number: missRows[0].from_number || null,
                      history_id: missRows[0].id,
                    },
                  }),
                ]
              ).catch(() => {});
            }
          } catch (e) {
            console.warn('[asgard-pbx] hangup→missed:', e.message);
          }
          // Оператор и номер. dialplan-вариант `h` может не сработать (звонок
          // завершился на ответвлённом канале), тогда строка создавалась без
          // номера — в журнале «Клиент/Номер» показывал «—» (жалоба 09.10.2026).
          // Здесь перебираем активные каналы с тем же Linkedid: плечо WebRTC даёт
          // оператора (PJSIP/u<id>-…), плечо на транк — номер абонента.
          const chName = String(msg.Channel || '');
          const mop = /PJSIP\/(u\d+)-/.exec(chName);
          let operator = mop ? mop[1] : null;
          let peerNumber = null;
          try {
            const res = await ami.coreShowChannels();
            const list = (res && res.List) || [];
            for (const ch of list) {
              const nm = String(ch.Channel || '');
              if (String(ch.Linkedid || '') !== String(uid) && nm !== chName) continue;
              const u = /PJSIP\/(u\d+)-/.exec(nm);
              if (u && !operator) operator = u[1];
              const m = /PJSIP\/(\d{10,})@mango-trunk/.exec(nm);
              if (m) peerNumber = m[1];
            }
          } catch (_) { /* перебор не удался — работаем с тем, что есть */ }
          finalizeOnHangup(db, {
            pbxUid: uid,
            callId: 'pbx_' + uid,
            operator: operator,
            number: peerNumber,
            direction: 'outbound',
            callType: 'outbound',
          }).catch((e) => {
            console.warn('[asgard-pbx] hangup finalize:', e.message);
          });
        });
      })
      .catch((e) => console.warn('[asgard-pbx] AMI connect failed:', e.message));
  } else {
    console.warn('[asgard-pbx] AMI not configured вЂ” dial-engine via API only');
  }
}

async function stop() {
  if (maintenanceTimer) {
    clearInterval(maintenanceTimer);
    maintenanceTimer = null;
  }
  if (recordingTimer) {
    clearInterval(recordingTimer);
    recordingTimer = null;
  }
  if (rtpTimer) {
    clearInterval(rtpTimer);
    rtpTimer = null;
  }
  if (agiServer) await agiServer.stop();
  if (cmdServer) {
    await new Promise((r) => cmdServer.close(r));
    cmdServer = null;
  }
  if (notifyBridge) await notifyBridge.stop();
  if (pool) await pool.end();
  pool = null;
  getAmiClient().close();
}

if (require.main === module) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
  process.on('SIGINT', () => stop().then(() => process.exit(0)));
  process.on('SIGTERM', () => stop().then(() => process.exit(0)));
}

module.exports = {
  start,
  stop,
  buildRingPlan,
  getPool,
  setPool,
  handleInboundAgi,
  loadPbxConfig,
  activeChannels,
  createCmdServer,
  resolveTransferDial,
  pickTransferChannels,
  pickPartnerChannel,
  originateOutbound,
  normalizeOutboundNumber,
  runOperatorMaintenance,
  ensurePrompt,
};
