'use strict';

const crypto = require('crypto');
const { lookupCaller, enrichCallRows } = require('../services/caller-lookup');
const { config: pbxEnv } = require('../pbx/config');
const { normalizePbxConfig } = require('../pbx/call-lifecycle');
const { minutesUntilWorkEnd, isWithinWorkHours, resolveDutyUntilMinutes, getTzParts } = require('../pbx/dial-engine');
const { runOperatorMaintenance } = require('../pbx/operator-lifecycle');
const { claimLine } = require('../pbx/line-claim');

/**
 * РўРµР»РµС„РѕРЅРёСЏ РґРѕСЃС‚СѓРїРЅР° Р»СЋР±РѕРјСѓ Р°РєС‚РёРІРЅРѕРјСѓ СЃРѕС‚СЂСѓРґРЅРёРєСѓ (РєСЂРѕРјРµ СЃР»СѓР¶РµР±РЅС‹С…),
 * С‡С‚РѕР±С‹ РєР°Р¶РґС‹Р№ РјРѕРі РїРѕР·РІРѕРЅРёС‚СЊ РёР· Р±СЂР°СѓР·РµСЂР°. Р Р°РЅРµРµ Р±С‹Р» СѓР·РєРёР№ СЃРїРёСЃРѕРє СЂРѕР»РµР№.
 * Р’С…РѕРґСЏС‰РёРµ РїСЂРё СЌС‚РѕРј РїРѕР»СѓС‡Р°СЋС‚ С‚РѕР»СЊРєРѕ С‚Рµ, РєС‚Рѕ СЏРІРЅРѕ РІСЃС‚Р°Р» РЅР° Р»РёРЅРёСЋ.
 */
const TEL_DENY_ROLES = ['BOT', 'FIELD_WORKER'];
const PBX_ADMIN_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'HEAD_TO'];

/**
 * ICE-серверы для браузера: STUN (узнать публичный адрес) + TURN (relay).
 *
 * TURN обязателен, когда NAT не пробивается напрямую: в замере SDP 10.10.2026
 * у браузера не было ни одного публичного кандидата (typ srflx = 0), поэтому
 * медиа-путь не строился и в звонке не было слышно ни одну сторону.
 *
 * Credentials — временные (coturn `use-auth-secret`):
 *   username = `<unix_expiry>:<user_id>`
 *   password = base64(HMAC-SHA1(secret, username))
 * Секрет живёт только на сервере, в браузер не уходит.
 */
function buildIceServers(userId) {
  const secret = process.env.PBX_TURN_SECRET || '';
  const host = process.env.PBX_TURN_HOST || '';
  const turnPort = process.env.PBX_TURN_PORT || '3478';
  // STUN по умолчанию — НАШ coturn (тот же host), а не stun.l.google.com.
  //
  // Инцидент 10.10.2026: PBX_STUN_URL=stun:l.google в .env, но Google STUN из
  // РФ отдаёт таймаут по RFC 5389 (7 ретрансмиссий ≈ 30-60с), а JsSIP в этой
  // сборке БЕЗ trickle ICE ждёт iceGatheringState==="complete" ДО отправки
  // INVITE → «Позвонить» висело 30-60с до первого гудка. coturn отвечает за
  // 0.00с. Google оставляем лишь как последний резерв, если TURN не задан.
  const stunDefault = host ? `stun:${host}:${turnPort}` : 'stun:stun.l.google.com:19302';
  const stun = process.env.PBX_STUN_URL || stunDefault;
  const servers = [{ urls: stun }];
  if (!secret || !host) return servers;
  try {
    const ttl = Number(process.env.PBX_TURN_TTL || 43200); // 12 часов
    const expiry = Math.floor(Date.now() / 1000) + ttl;
    const username = `${expiry}:${userId}`;
    const password = require('crypto')
      .createHmac('sha1', secret)
      .update(username)
      .digest('base64');
    const port = turnPort;
    servers.push({
      urls: [
        `turn:${host}:${port}?transport=udp`,
        `turn:${host}:${port}?transport=tcp`,
      ],
      username,
      credential: password,
    });
  } catch (_) { /* без TURN остаётся STUN */ }
  return servers;
}

/** РњРѕР¶РµС‚ Р»Рё РїРѕР»СЊР·РѕРІР°С‚РµР»СЊ РїРѕР»СЊР·РѕРІР°С‚СЊСЃСЏ С‚РµР»РµС„РѕРЅРёРµР№ (РІРєР»Р°РґРєР° + РёСЃС…РѕРґСЏС‰РёРµ). */
function canUseTelephony(user) {
  if (!user) return false;
  if (TEL_DENY_ROLES.includes(user.role)) return false;
  return true;
}


function pbxCmdBase() {
  const host = process.env.PBX_CMD_HOST || '127.0.0.1';
  const port = process.env.CMD_PORT || '4575';
  return `http://${host}:${port}`;
}

async function pbxFetch(pathname, opts = {}) {
  const secret = process.env.PBX_CMD_SECRET || pbxEnv.pbxCmdSecret;
  if (!secret) {
    const err = new Error('PBX_CMD_SECRET not configured');
    err.statusCode = 503;
    throw err;
  }
  const url = pbxCmdBase() + pathname;
  const res = await fetch(url, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      'X-PBX-Secret': secret,
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch (_) {
    body = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(body.error || `PBX command ${res.status}`);
    err.statusCode = res.status;
    // Правка 5-клиент: сохраняем via/reason из CMD-ответа PBX-сайдкара.
    if (body.via) err.via = body.via;
    if (body.reason) err.reason = body.reason;
    throw err;
  }
  return body;
}

function hashSipPassword(plain) {
  return crypto.createHash('sha256').update(String(plain)).digest('hex');
}

function genSipUsername(userId, name) {
  const slug = String(name || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 12);
  return `u${userId}${slug ? '_' + slug : ''}`;
}

module.exports = async function telephonyPbxRoutes(fastify) {
  const db = fastify.db;

  async function syncOperatorMobilePhone(userId) {
    await db.query(
      `UPDATE pbx_operators o SET
         mobile_phone = COALESCE(
           NULLIF(BTRIM(o.mobile_phone), ''),
           NULLIF(BTRIM(u.phone), ''),
           NULLIF(BTRIM(ucs.fallback_mobile), '')
         ),
         updated_at = NOW()
       FROM users u
       LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
       WHERE o.user_id = u.id AND o.user_id = $1
         AND (o.mobile_phone IS NULL OR BTRIM(o.mobile_phone) = '')`,
      [userId]
    );
  }

  async function ensureOperatorRow(userId) {
    // Новый оператор: mobile при наличии телефона, иначе browser.
    await db.query(
      `INSERT INTO pbx_operators (user_id, receive_mode)
       SELECT $1::int,
              CASE
                WHEN COALESCE(
                  NULLIF(BTRIM(u.phone), ''),
                  NULLIF(BTRIM(ucs.fallback_mobile), '')
                ) IS NOT NULL THEN 'mobile'
                ELSE 'browser'
              END
         FROM users u
         LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
        WHERE u.id = $1
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    // Если users-строки нет (тесты) — всё равно создаём browser.
    await db.query(
      `INSERT INTO pbx_operators (user_id, receive_mode) VALUES ($1, 'browser')
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
    await syncOperatorMobilePhone(userId);
  }

  async function loadPbxCfg() {
    const { rows } = await db.query(`SELECT value_json FROM settings WHERE key = 'pbx_config' LIMIT 1`);
    let raw = rows[0]?.value_json || {};
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (_) { raw = {}; }
    }
    return normalizePbxConfig(raw);
  }

  // GET/POST /operator/status
  fastify.get('/operator/status', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    await ensureOperatorRow(req.user.id);
    const { rows } = await db.query(
      `SELECT o.on_line, o.receive_mode, o.webrtc_registered, o.paused_until, o.miss_streak, o.last_seen_at,
              COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone,
              (o.sip_username IS NOT NULL AND o.sip_username <> '') AS has_sip
       FROM pbx_operators o
       JOIN users u ON u.id = o.user_id
       LEFT JOIN user_call_status ucs ON ucs.user_id = o.user_id
       WHERE o.user_id = $1`,
      [req.user.id]
    );
    const st = rows[0] || { on_line: false, receive_mode: 'browser', has_sip: false };
    const cfg = await loadPbxCfg();
    const now = new Date();
    const tz = cfg.timezone || 'Europe/Moscow';
    const minsLeft = minutesUntilWorkEnd(cfg, now, tz);
    const within = isWithinWorkHours(cfg.work_hours, now, tz);
    const parts = getTzParts(now, tz);
    const dutyUntilMin = resolveDutyUntilMinutes(cfg, parts.key);
    const hh = String(Math.floor(dutyUntilMin / 60)).padStart(2, '0');
    const mm = String(dutyUntilMin % 60).padStart(2, '0');
    const onlineCount = await db.query(
      `SELECT COUNT(*)::int AS n FROM pbx_operators WHERE on_line = true`
    );
    return {
      ...st,
      has_mobile: !!(st.mobile_phone),
      work_hours_active: within,
      minutes_to_work_end: minsLeft,
      duty_until: cfg.duty_until || `${hh}:${mm}`,
      online_count: onlineCount.rows[0]?.n || 0,
      // РЇРІРЅР°СЏ РґРѕСЃС‚РёР¶РёРјРѕСЃС‚СЊ: В«browserВ» С‚СЂРµР±СѓРµС‚ Р·Р°СЂРµРіРёСЃС‚СЂРёСЂРѕРІР°РЅРЅРѕРіРѕ SIP, РёРЅР°С‡Рµ РїР°РЅРµР»СЊ
      // РґРѕР»Р¶РЅР° РїСЂРµРґСѓРїСЂРµРґРёС‚СЊ, Р° РЅРµ РјРѕР»С‡Р° СѓР№С‚Рё РЅР° GSM.
      reachable: st.receive_mode === 'mobile'
        ? !!st.mobile_phone
        : (st.receive_mode === 'browser'
          ? !!st.webrtc_registered
          : !!(st.webrtc_registered || st.mobile_phone)),
      reachability_ok: st.receive_mode === 'browser'
        ? !st.on_line || !!st.webrtc_registered
        : (!st.on_line || !!(st.webrtc_registered || st.mobile_phone)),
    };
  });

  fastify.post('/operator/status', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    const { on_line } = req.body || {};
    let { receive_mode } = req.body || {};
    if (receive_mode != null && !['browser', 'mobile', 'both'].includes(receive_mode)) {
      receive_mode = undefined;
    }
    await ensureOperatorRow(req.user.id);
    const { rows } = await db.query(
      `UPDATE pbx_operators SET
         on_line = COALESCE($2, on_line),
         receive_mode = COALESCE($3, receive_mode),
         last_seen_at = NOW(),
         updated_at = NOW()
       WHERE user_id = $1
       RETURNING on_line, receive_mode, webrtc_registered, paused_until, miss_streak, last_seen_at`,
      [req.user.id, on_line, receive_mode]
    );
    return rows[0];
  });

  fastify.post('/operator/heartbeat', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    await ensureOperatorRow(req.user.id);
    const { rows } = await db.query(
      `UPDATE pbx_operators SET last_seen_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND on_line = true
       RETURNING on_line, last_seen_at, webrtc_registered`,
      [req.user.id]
    );
    return rows[0] || { on_line: false, skipped: true };
  });

  /** Регистрация SIP без постановки на линию: сотрудник может звонить, но входящие к нему не идут. */
  fastify.post('/softphone/register', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    await ensureOperatorRow(req.user.id);
    const registered = req.body?.registered !== false;
    const { rows } = await db.query(
      `UPDATE pbx_operators
          SET webrtc_registered = $2, last_seen_at = NOW(), updated_at = NOW()
        WHERE user_id = $1
        RETURNING on_line, receive_mode, webrtc_registered`,
      [req.user.id, registered]
    );
    return { ok: true, ...(rows[0] || {}) };
  });

  /** Взять линию (перехват): у прежнего владельца снимается on_line. */
  fastify.post('/operator/claim-line', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) return reply.code(403).send({ error: 'Forbidden' });
    const receiveMode = req.body?.receive_mode;
    try {
      const r = await claimLine(db, req.user.id, { receiveMode });
      return { ...r, on_line: true };
    } catch (e) {
      return reply.code(409).send({ error: e.message || 'line_claim_failed' });
    }
  });

  fastify.post('/operator/maintenance', { preHandler: [fastify.authenticate, fastify.requireRoles(PBX_ADMIN_ROLES)] }, async (req) => {
    const result = await runOperatorMaintenance(db, {
      now: req.body?.now ? new Date(req.body.now) : new Date(),
      activeUserIds: Array.isArray(req.body?.active_user_ids) ? req.body.active_user_ids : [],
    });
    return { ok: true, ...result };
  });

  fastify.post('/operator/toggle', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    await ensureOperatorRow(req.user.id);
    const { rows } = await db.query(
      `UPDATE pbx_operators SET on_line = NOT on_line, last_seen_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 RETURNING on_line, receive_mode`,
      [req.user.id]
    );
    return rows[0];
  });

  fastify.get('/softphone/credentials', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    await ensureOperatorRow(req.user.id);
    const u = await db.query('SELECT name FROM users WHERE id = $1', [req.user.id]);
    const name = u.rows[0]?.name;
    let { rows } = await db.query(
      'SELECT sip_username, sip_password, sip_password_hash FROM pbx_operators WHERE user_id = $1',
      [req.user.id]
    );
    let sipUsername = rows[0]?.sip_username;
    let plainPass = rows[0]?.sip_password || null;
    if (!sipUsername) {
      sipUsername = genSipUsername(req.user.id, name);
      plainPass = crypto.randomBytes(12).toString('base64url');
      await db.query(
        `UPDATE pbx_operators SET sip_username = $2, sip_password_hash = $3, sip_password = $4, updated_at = NOW() WHERE user_id = $1`,
        [req.user.id, sipUsername, hashSipPassword(plainPass), plainPass]
      );
    } else if (req.query.regenerate === '1' || !plainPass) {
      // Р’С‹РґР°РЅРЅС‹С… РїР°СЂРѕР»РµР№ РЅРµС‚ (РјРёРіСЂР°С†РёСЏ РґРѕ V374) вЂ” РІС‹РїСѓСЃС‚РёС‚СЊ РЅРѕРІС‹Р№.
      // PJSIP-СЌРЅРґРїРѕРёРЅС‚ Р·Р°РІРѕРґРёС‚СЃСЏ root-СЃРєСЂРёРїС‚РѕРј tools/provision_pjsip_operators.js.
      plainPass = crypto.randomBytes(12).toString('base64url');
      await db.query(
        `UPDATE pbx_operators SET sip_password_hash = $2, sip_password = $3, updated_at = NOW() WHERE user_id = $1`,
        [req.user.id, hashSipPassword(plainPass), plainPass]
      );
    }
    return {
      sip_username: sipUsername,
      sip_password: plainPass,
      ws_url: process.env.PBX_WS_PUBLIC_URL || '/pbx/ws',
      stun: process.env.PBX_STUN_URL || '',
      // TURN нужен, когда браузер за NAT и STUN не пробивает путь: он даёт
      // relay-адрес, который работает всегда. Credentials временные
      // (REST-схема coturn): username = <expiry>:<метка>, password =
      // base64(HMAC-SHA1(secret, username)).
      ice_servers: buildIceServers(req.user.id),
    };
  });

  /**
   * Авто-провижининг PJSIP-эндпоинта текущего сотрудника.
   * Вызывается самим сотрудником после получения credentials, чтобы не требовать
   * ручного запуска tools/provision_pjsip_operators.js. Писать в /etc/asterisk
   * может только root, поэтому при отказе возвращаем признак для админа.
   */
  fastify.post('/softphone/provision', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    await ensureOperatorRow(req.user.id);
    const { rows } = await db.query(
      `SELECT sip_username, sip_password FROM pbx_operators WHERE user_id = $1`,
      [req.user.id]
    );
    const u = rows[0];
    if (!u || !u.sip_username || !u.sip_password) {
      return { ok: false, reason: 'no_credentials' };
    }
    try {
      const { spawnSync } = require('child_process');
      // Приложение работает под ubuntu и НЕ может писать в /etc/asterisk
      // (root:owner). У ubuntu есть passwordless sudo (sudo -n). Скрипт
      // самодостаточен: под root читает /etc/asgard-crm/pbx.env и делает
      // chown asterisk:asterisk. Так эндпоинт появляется без ручных шагов.
      const asRoot = process.getuid && process.getuid() !== 0;
      const cmd = asRoot ? 'sudo' : 'node';
      const args = asRoot
        ? ['-n', 'node', 'tools/provision_pjsip_operators.js']
        : ['tools/provision_pjsip_operators.js'];
      const r = spawnSync(cmd, args, { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
      if (r.status !== 0) {
        const errText = ((r.stderr || '') + (r.stdout || '')).trim().slice(0, 300);
        // sudo без прав → понятная причина для админа, а не «provision_failed».
        const reason = /sudo:|password is required|a password is required/i.test(errText)
          ? 'sudo_required'
          : 'provision_failed';
        return { ok: false, reason, error: errText };
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: 'provision_error', error: e.message };
    }
  });

  function callCtrl(action) {
    return async (req, reply) => {
      if (!canUseTelephony(req.user)) {
        return reply.code(403).send({ error: 'Forbidden' });
      }
      try {
        return await pbxFetch(`/call/${action}`, {
          method: 'POST',
          body: JSON.stringify({ ...req.body, user_id: req.user.id }),
        });
      } catch (e) {
        // Диагностика: раньше 500 PBX-CMD уходил «слепым» — в журнале не
        // оставалось ни текста ошибки, ни действия (19× 5xx 08–09.10).
        fastify.log.error(
          { err: e, action, user_id: req.user && req.user.id, statusCode: e.statusCode || 502 },
          `[pbx] call/${action} failed`
        );
        // Правка 5-клиент: пробрасываем via/reason из CMD-ответа, иначе 409
        // «звони из браузера» придёт как обычная ошибка и фронт её покажет.
        return reply.code(e.statusCode || 502).send({
          error: e.message,
          ...(e.via ? { via: e.via } : {}),
          ...(e.reason ? { reason: e.reason } : {}),
        });
      }
    };
  }

  fastify.post('/call/answer', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) return reply.code(403).send({ error: 'Forbidden' });
    try {
      return await pbxFetch('/call/answer', {
        method: 'POST',
        body: JSON.stringify({
          ...(req.body || {}),
          user_id: req.user.id,
          pbx_uid: (req.body && (req.body.pbx_uid || req.body.call_id || '')).toString().replace(/^pbx_/, ''),
        }),
      });
    } catch (e) {
      return reply.code(e.statusCode || 502).send({ error: e.message });
    }
  });
  fastify.post('/call/hangup', { preHandler: [fastify.authenticate] }, callCtrl('hangup'));
  fastify.post('/call/hold', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) return reply.code(403).send({ error: 'Forbidden' });
    try {
      return await pbxFetch('/call/hold', {
        method: 'POST',
        body: JSON.stringify({
          channel: req.body?.channel,
          hold: req.body?.hold !== false,
        }),
      });
    } catch (e) {
      fastify.log.error({ err: e, action: 'hold', statusCode: e.statusCode || 502 }, '[pbx] call/hold failed');
      return reply.code(e.statusCode || 502).send({ error: e.message });
    }
  });
  fastify.post('/call/transfer', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) return reply.code(403).send({ error: 'Forbidden' });
    try {
      // ДИАГНОСТИКА (19.11.2026). Жалоба «перевод сломался»: 409 channel
      // required. Без логирования тела невозможно понять, пришёл ли channel
      // с фронта и какой именно — в журнале оставался только факт 409.
      fastify.log.info({
        action: 'transfer',
        user_id: req.user && req.user.id,
        has_channel: !!req.body?.channel,
        channel: req.body?.channel || null,
        pbx_uid: req.body?.pbx_uid || null,
        call_id: req.body?.call_id || null,
        target: req.body?.target || null,
        mode: req.body?.mode || 'blind',
      }, '[pbx] transfer request');
      return await pbxFetch('/call/transfer', {
        method: 'POST',
        body: JSON.stringify({
          channel: req.body?.channel,
          pbx_uid: req.body?.pbx_uid,
          call_id: req.body?.call_id,
          target: req.body?.target,
          target_mode: req.body?.target_mode,
          mode: req.body?.mode || 'blind',
          user_id: req.user.id,
        }),
      });
    } catch (e) {
      // «channel required» = нет активного канала в Asterisk (звонок шёл
      // серверным/GSM-путём). Фронт на это уже умеет уходить в GSM-перевод,
      // поэтому отдаём 409, а не 500 — иначе в консоли «ошибка сервера»
      // (инцидент 09.10.2026: «попытался перевести звонок — ошибка»).
      const isNoChannel = /channel required/i.test(e.message || '');
      if (!isNoChannel) {
        fastify.log.error({ err: e, action: 'transfer', statusCode: e.statusCode || 502 }, '[pbx] call/transfer failed');
      }
      return reply.code(isNoChannel ? 409 : (e.statusCode || 502)).send({
        error: e.message,
        via: isNoChannel ? 'gsm' : undefined,
      });
    }
  });
  fastify.post('/call/outbound', { preHandler: [fastify.authenticate] }, callCtrl('originate'));

  fastify.post('/operator/webrtc', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) return reply.code(403).send({ error: 'Forbidden' });
    try {
      return await pbxFetch('/operator/webrtc', {
        method: 'POST',
        body: JSON.stringify({
          user_id: req.user.id,
          registered: !!(req.body && req.body.registered),
        }),
      });
    } catch (e) {
      // Fallback: write DB directly if pbx CMD down
      await ensureOperatorRow(req.user.id);
      await db.query(
        `UPDATE pbx_operators SET webrtc_registered = $2, last_seen_at = NOW(), updated_at = NOW() WHERE user_id = $1`,
        [req.user.id, !!(req.body && req.body.registered)]
      );
      return { ok: true, webrtc_registered: !!(req.body && req.body.registered), fallback: true };
    }
  });

  const { normalizePbxConfig } = require('../pbx/call-lifecycle');
  const { canViewCall, hasFullCallView } = require('../lib/telephony-access');

  // Staff list for transfer UI (PM+), not only PBX admins
  fastify.get('/transfer/staff', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    // Перевод делаем только офисным сотрудникам с ЛК в CRM. Рабочие
    // (FIELD_WORKER) и служебные (BOT) исключены: у них нет софтфона и рабочего
    // места за CRM, им нельзя переводить живой вызов (требование 09.10.2026).
    //
    // ИЩЕМ ОТ users (LEFT JOIN) — иначе сотрудник без строки pbx_operators
    // вообще не появлялся в списке перевода (Тумаева, OFFICE_MANAGER;
    // инцидент 16.10.2026: «нет выбора, куда перевести»). Строку оператора
    // заводит ensureOperatorRow при заходе в софтфон, а мобильный берём из
    // users.phone / user_call_status.fallback_mobile.
    const { hide } = (() => {
      const { usersExcludeSql, shouldHideTestUsersFromLists } = require('../lib/user-filters');
      return { hide: shouldHideTestUsersFromLists(req) ? usersExcludeSql('u') : '' };
    })();
    const { rows } = await db.query(
      `SELECT u.id AS user_id, u.name, u.role, o.on_line, o.receive_mode, o.miss_streak,
              o.webrtc_registered, o.last_seen_at, o.sip_username,
              COALESCE(NULLIF(BTRIM(o.mobile_phone), ''), NULLIF(BTRIM(u.phone), ''), NULLIF(BTRIM(ucs.fallback_mobile), '')) AS mobile_phone
       FROM users u
       LEFT JOIN pbx_operators o ON o.user_id = u.id
       LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
       WHERE u.is_active = true
         AND u.role <> ALL($1::text[])
         ${hide}
       ORDER BY COALESCE(o.on_line, false) DESC, COALESCE(o.sort_order, 100), u.name`,
      [TEL_DENY_ROLES]
    );
    return { staff: rows };
  });

  fastify.get('/settings', { preHandler: [fastify.authenticate, fastify.requireRoles(PBX_ADMIN_ROLES)] }, async () => {
    const { rows } = await db.query(`SELECT value_json FROM settings WHERE key = 'pbx_config'`);
    let raw = rows[0]?.value_json || {};
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (_) { raw = {}; }
    }
    return normalizePbxConfig(raw);
  });

  fastify.put('/settings', { preHandler: [fastify.authenticate, fastify.requireRoles(PBX_ADMIN_ROLES)] }, async (req) => {
    const value = normalizePbxConfig(req.body || {});
    await db.query(
      `INSERT INTO settings (key, value_json) VALUES ('pbx_config', $1::jsonb)
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json`,
      [JSON.stringify(value)]
    );
    // Единый источник номеров → asgard_globals.conf + dialplan reload.
    // Не блокируем ответ клиенту ошибкой 500: пишем в лог.
    setImmediate(() => {
      try {
        const { spawnSync } = require('child_process');
        const path = require('path');
        const gen = path.join(process.cwd(), 'tools/gen_asterisk_globals.js');
        const asRoot = process.getuid && process.getuid() !== 0;
        const r = spawnSync(
          asRoot ? 'sudo' : process.execPath,
          asRoot
            ? ['-n', process.execPath, gen]
            : [gen],
          { cwd: process.cwd(), encoding: 'utf8', timeout: 20000, env: process.env }
        );
        if (r.status !== 0 && r.status !== 2) {
          fastify.log?.warn?.({ stderr: r.stderr, stdout: r.stdout }, 'pbx globals regen failed');
          return;
        }
        const reload = spawnSync(
          asRoot ? 'sudo' : 'asterisk',
          asRoot ? ['-n', 'asterisk', '-rx', 'dialplan reload'] : ['-rx', 'dialplan reload'],
          { encoding: 'utf8', timeout: 10000 }
        );
        if (reload.status !== 0) {
          fastify.log?.warn?.({ stderr: reload.stderr }, 'pbx dialplan reload after globals');
        }
      } catch (e) {
        fastify.log?.warn?.({ err: e }, 'pbx globals sync after settings');
      }
    });
    return value;
  });

  fastify.get('/health', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    try {
      return await pbxFetch('/health', { method: 'GET' });
    } catch (e) {
      return { ok: false, error: e.message };
    }
  });

  fastify.get('/reports/journal', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    const limit = Math.min(parseInt(req.query.limit || '50', 10), 200);
    const full = hasFullCallView(req.user);
    const { rows } = await db.query(
      full
        ? `SELECT id, pbx_uid, source, from_number, to_number, call_type, outcome, wait_seconds,
                  answered_by, user_id, recording_url, started_at, ended_at, duration_seconds, client_inn
           FROM call_history
           WHERE source = 'pbx' OR pbx_uid IS NOT NULL
           ORDER BY COALESCE(started_at, created_at) DESC
           LIMIT $1`
        : `SELECT id, pbx_uid, source, from_number, to_number, call_type, outcome, wait_seconds,
                  answered_by, user_id, recording_url, started_at, ended_at, duration_seconds, client_inn
           FROM call_history
           WHERE (source = 'pbx' OR pbx_uid IS NOT NULL)
             AND (user_id = $2 OR answered_by = $2)
           ORDER BY COALESCE(started_at, created_at) DESC
           LIMIT $1`,
      full ? [limit] : [limit, req.user.id]
    );
    // Резолв имён по справочникам CRM (коллеги/клиенты/карточки компаний).
    const items = await enrichCallRows(db, rows);
    return { items };
  });

  fastify.get('/reports/timeline/:callId', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    if (!canUseTelephony(req.user)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const callId = req.params.callId;
    const hist = await db.query(
      `SELECT * FROM call_history WHERE pbx_uid = $1 OR call_id = $1 OR call_id = $2 LIMIT 1`,
      [callId, callId.startsWith('pbx_') ? callId : 'pbx_' + callId]
    );
    if (!hist.rows[0]) return reply.code(404).send({ error: 'Call not found' });
    if (!(await canViewCall(db, req.user, hist.rows[0]))) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const legs = await db.query(
      `SELECT id, call_id, leg_seq, user_id, target_type, target_addr, role, outcome, ring_ms, talk_ms, started_at, ended_at, meta
       FROM pbx_call_legs WHERE call_id = $1 OR call_id = $2 ORDER BY leg_seq, started_at`,
      [hist.rows[0].call_id, hist.rows[0].pbx_uid]
    );
    return { call: hist.rows[0], legs: legs.rows };
  });

  fastify.get('/reports/staff', { preHandler: [fastify.authenticate, fastify.requireRoles(PBX_ADMIN_ROLES)] }, async () => {
    const { rows } = await db.query(
      `SELECT o.user_id, u.name, u.role, o.on_line, o.receive_mode, o.miss_streak, o.webrtc_registered, o.last_seen_at
       FROM pbx_operators o
       JOIN users u ON u.id = o.user_id
       ORDER BY o.sort_order, u.name`
    );
    return { staff: rows };
  });

  fastify.get('/reports/missed', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    const full = hasFullCallView(req.user);
    const { rows } = await db.query(
      full
        ? `SELECT id, from_number, wait_seconds, started_at, client_inn, missed_acknowledged,
                  user_id, answered_by, pbx_uid, call_id
           FROM call_history
           WHERE call_type = 'missed' AND (source = 'pbx' OR pbx_uid IS NOT NULL)
           ORDER BY started_at DESC NULLS LAST
           LIMIT 100`
        : `SELECT id, from_number, wait_seconds, started_at, client_inn, missed_acknowledged,
                  user_id, answered_by, pbx_uid, call_id
           FROM call_history
           WHERE call_type = 'missed' AND (source = 'pbx' OR pbx_uid IS NOT NULL)
             AND (user_id = $1 OR answered_by = $1
                  OR EXISTS (
                    SELECT 1 FROM pbx_call_legs l
                    WHERE l.user_id = $1
                      AND (l.call_id = call_history.call_id OR l.call_id = call_history.pbx_uid)
                  ))
           ORDER BY started_at DESC NULLS LAST
           LIMIT 100`,
      full ? [] : [req.user.id]
    );
    const items = await enrichCallRows(db, rows);
    return { items };
  });

  fastify.get('/lookup/:phone', { preHandler: [fastify.authenticate] }, async (req) => {
    if (!canUseTelephony(req.user)) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      throw err;
    }
    return lookupCaller(db, req.params.phone);
  });

  /**
   * РџСЂРѕРІРёР¶РёРЅРёРЅРі PJSIP-СЌРЅРґРїРѕРёРЅС‚РѕРІ РІСЃРµС… РѕРїРµСЂР°С‚РѕСЂРѕРІ СЃ РІС‹РґР°РЅРЅС‹Рј sip_password.
   * Р’С‹Р·С‹РІР°РµС‚СЃСЏ РїСЂРё РґРµРїР»РѕРµ/СЃС‚Р°СЂС‚Рµ, С‡С‚РѕР±С‹ РЅРѕРІС‹Рµ РѕРїРµСЂР°С‚РѕСЂС‹ РЅРµ С‚СЂРµР±РѕРІР°Р»Рё СЂСѓС‡РЅРѕРіРѕ С€Р°РіР°.
   * РўСЂРµР±СѓРµС‚ РїСЂР°РІ root (РїРёС€РµС‚ /etc/asterisk) вЂ” РїРѕСЌС‚РѕРјСѓ, РµСЃР»Рё РїСЂРѕС†РµСЃСЃ РЅРµ root,
   * РІРѕР·РІСЂР°С‰Р°РµРј РїРѕРґСЃРєР°Р·РєСѓ Р·Р°РїСѓСЃС‚РёС‚СЊ tools/provision_pjsip_operators.js.
   */
  fastify.post('/operator/provision-all', { preHandler: [fastify.authenticate, fastify.requireRoles(PBX_ADMIN_ROLES)] }, async () => {
    const { rows } = await db.query(
      `SELECT sip_username, sip_password FROM pbx_operators
       WHERE sip_username IS NOT NULL AND sip_username <> ''
         AND sip_password IS NOT NULL AND sip_password <> ''`
    );
    try {
      const { spawnSync } = require('child_process');
      // См. /softphone/provision: приложение под ubuntu → sudo -n до root.
      const asRoot = process.getuid && process.getuid() !== 0;
      const r = spawnSync(asRoot ? 'sudo' : 'node',
        asRoot ? ['-n', 'node', 'tools/provision_pjsip_operators.js'] : ['tools/provision_pjsip_operators.js'],
        { cwd: process.cwd(), encoding: 'utf8', timeout: 60000 });
      if (r.status !== 0) {
        return { ok: false, count: rows.length, error: (r.stderr || r.stdout || 'provision failed').trim().slice(0, 300) };
      }
      return { ok: true, count: rows.length, output: (r.stdout || '').trim().split('\n').slice(-3) };
    } catch (e) {
      return { ok: false, count: rows.length, error: e.message };
    }
  });

  // Fallback С‚РёРє (РµСЃР»Рё asgard-pbx РЅРµ Р·Р°РїСѓС‰РµРЅ): stale + work_hours offline
  const maint = setInterval(() => {
    runOperatorMaintenance(db).catch((e) => {
      fastify.log?.warn?.({ err: e }, 'pbx operator maintenance');
    });
  }, 60 * 1000);
  if (typeof maint.unref === 'function') maint.unref();
  fastify.addHook('onClose', async () => { clearInterval(maint); });
};

// Registration (parent index.js):
// fastify.register(require('./routes/telephony-pbx'), { prefix: '/api/telephony/pbx' });
