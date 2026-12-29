'use strict';

const MangoService = require('../services/mango');
const { normalizePhone, getCallDirection } = require('../services/mango');
const { enrichCallRows } = require('../services/caller-lookup');
const CallPipeline = require('../services/call-pipeline');
const { createNotification, sendIncomingCallPush } = require('../services/notify');
const https = require('https');
const {
  entryIdAliases,
  firstRecordingId,
  isRecordingComplete,
} = require('../lib/mango-entry-id');
const {
  TEL_FULL_VIEW_ROLES,
  TEL_ADMIN_ROLES: TEL_ADMIN_ROLES_LIB,
  canViewCall,
  canViewAllCalls,
  loadCallForAccess,
  resolveSafeRecordPath,
  hasFullCallView,
} = require('../lib/telephony-access');

// Роли с доступом к телефонии — через DENY-список (как canUseTelephony в
// telephony-pbx.js и phone_ui.js). Раньше здесь был whitelist, и он молча
// отсекал реальные рабочие роли (OFFICE_MANAGER у Тумаевой): сервер пускал её
// в софтфон, а офисная очередь/сводка давали 403 (инцидент 16.10.2026).
const TEL_DENY_ROLES = ['BOT', 'FIELD_WORKER'];
const canAccessTelephony = (role) => !!role && !TEL_DENY_ROLES.includes(role);
const TEL_ADMIN_ROLES = TEL_ADMIN_ROLES_LIB.length
  ? TEL_ADMIN_ROLES_LIB
  : ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
void TEL_FULL_VIEW_ROLES;

// ── Webhook Rate Limiter ──
const _webhookRateMap = new Map();
const WEBHOOK_RATE_LIMIT = 100;  // max requests per window
const WEBHOOK_RATE_WINDOW = 60000; // 1 minute window

function checkWebhookRate(ip) {
  const now = Date.now();
  const entry = _webhookRateMap.get(ip);
  if (!entry || now - entry.start > WEBHOOK_RATE_WINDOW) {
    _webhookRateMap.set(ip, { start: now, count: 1 });
    return true;
  }
  entry.count++;
  if (entry.count > WEBHOOK_RATE_LIMIT) return false;
  return true;
}

// Clean up rate limiter every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of _webhookRateMap) {
    if (now - entry.start > WEBHOOK_RATE_WINDOW * 2) _webhookRateMap.delete(ip);
  }
}, 300000);

// ── Stats Cache ──
const _statsCache = new Map();
const STATS_CACHE_TTL = 120000; // 2 minutes

function getCachedStats(key) {
  const entry = _statsCache.get(key);
  if (entry && Date.now() - entry.ts < STATS_CACHE_TTL) return entry.data;
  return null;
}

function setCachedStats(key, data) {
  _statsCache.set(key, { data, ts: Date.now() });
}


module.exports = async function telephonyRoutes(fastify, opts) {
  const db = fastify.db;
  // Mango Office sends webhooks as application/x-www-form-urlencoded
  fastify.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, function (req, body, done) {
    try {
      const parsed = Object.fromEntries(new URLSearchParams(body));
      done(null, parsed);
    } catch (e) {
      done(e);
    }
  });
  const mango = new MangoService();
  let pipeline = null;

  // Ленивая инициализация pipeline (нужен ai-provider)
  function getPipeline() {
    if (fastify.telephonyPipeline) return fastify.telephonyPipeline;
    if (!pipeline) {
      try {
        const aiProvider = require('../services/ai-provider');
        pipeline = new CallPipeline(db, aiProvider, createNotification);
      } catch (e) {
        console.error('[Telephony] Failed to init pipeline:', e.message);
      }
    }
    return pipeline;
  }

  async function assertCallAccess(request, reply, callId) {
    const row = await loadCallForAccess(db, callId);
    if (!row) {
      reply.code(404).send({ error: 'Call not found' });
      return null;
    }
    if (!(await canViewCall(db, request.user, row))) {
      reply.code(403).send({ error: 'Forbidden' });
      return null;
    }
    return row;
  }

  // SSE helper
  let sseSendToUser = null;
  let sseBroadcast = null;
  let _agiSseCache = null;
  let _agiSseCacheTime = 0;
  try {
    const sse = require('./sse');
    sseSendToUser = sse.sendToUser;
    sseBroadcast = sse.broadcast;
  } catch (e) { /* SSE not available */ }

  // ── Очередь «уточнить клиента» (V486) ──
  // Звонки, где ИИ и DaData не смогли определить контрагента.
  fastify.get('/client-review', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const limit = Math.min(200, Math.max(1, parseInt(request.query.limit || '50', 10)));
    const status = String(request.query.status || 'pending');
    const allowed = ['pending', 'resolved', 'ignored'];
    const st = allowed.includes(status) ? status : 'pending';
    // ?mine=1 — только мои (я принял звонок). Очередь адресная: у каждой
    // записи есть owner_user_id (V488), иначе она висит ни на ком.
    const mine = String(request.query.mine || '') === '1';
    const search = String(request.query.search || '').trim();
    const r = await db.query(
      `SELECT r.id, r.call_history_id, r.phone, r.suggested_name, r.status,
              r.created_at, r.owner_user_id, r.due_at,
              (r.due_at IS NOT NULL AND r.due_at < NOW()) AS overdue,
              ow.name AS owner_name,
              ch.ai_summary, ch.duration_seconds, ch.transcript_status,
              ch.created_at AS call_at,
              COALESCE(ch.client_number, ch.from_number) AS number,
              ch.call_type, ch.direction, ch.ai_is_target,
              ch.record_path IS NOT NULL OR ch.recording_id IS NOT NULL AS has_record,
              ch.client_inn,
              u.name AS employee_name
         FROM call_client_review r
         JOIN call_history ch ON ch.id = r.call_history_id
         LEFT JOIN users u ON u.id = COALESCE(ch.user_id, ch.answered_by)
         LEFT JOIN users ow ON ow.id = r.owner_user_id
        WHERE r.status = $1
          AND ($3::boolean IS NOT TRUE OR r.owner_user_id = $4)
          AND ($5::text = '' OR
               COALESCE(ch.client_number, ch.from_number, '') LIKE '%' || $5 || '%' OR
               COALESCE(ch.ai_summary, '') ILIKE '%' || $5 || '%' OR
               COALESCE(r.suggested_name, '') ILIKE '%' || $5 || '%')
        ORDER BY r.created_at DESC
        LIMIT $2`,
      [st, limit, mine, request.user.id, search.replace(/\D/g, '') || search]
    );
    // Всего в очереди (без фильтра) — чтобы видеть реальный размер.
    let total = r.rows.length;
    try {
      const t = await db.query(`SELECT COUNT(*)::int AS n FROM call_client_review WHERE status = $1`, [st]);
      total = t.rows[0].n;
    } catch (_) {}
    return reply.send({ items: r.rows, status: st, mine, total });
  });

  /**
   * Карточка звонка из очереди: транскрипт + субтитры, чтобы можно было
   * послушать и посмотреть разговор, не уходя со вкладки (14.11.2026).
   */
  fastify.get('/client-review/:id/call', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!id) return reply.code(400).send({ error: 'Invalid id' });
    const row = await db.query('SELECT call_history_id FROM call_client_review WHERE id = $1', [id]);
    if (!row.rows[0]) return reply.code(404).send({ error: 'Строка не найдена' });
    const callId = row.rows[0].call_history_id;
    const c = await db.query(
      `SELECT ch.id, ch.transcript, ch.transcript_segments, ch.transcript_status,
              ch.ai_summary, ch.ai_lead_data, ch.duration_seconds, ch.call_type,
              ch.record_path IS NOT NULL OR ch.recording_id IS NOT NULL AS has_record,
              COALESCE(ch.client_number, ch.from_number) AS number,
              COALESCE(ch.started_at, ch.created_at) AS at,
              u.name AS employee_name,
              cust.inn AS customer_inn, cust.name AS customer_name
         FROM call_history ch
         LEFT JOIN users u ON u.id = COALESCE(ch.user_id, ch.answered_by)
         LEFT JOIN customers cust ON cust.inn = ch.client_inn
        WHERE ch.id = $1`,
      [callId]
    );
    if (!c.rows[0]) return reply.code(404).send({ error: 'Звонок не найден' });
    return reply.send({ call: c.rows[0] });
  });

  /**
   * Поиск контрагента для привязки: по названию, ИНН или номеру телефона.
   *
   * УТОЧНЕНИЕ 16.11.2026. Жалоба: «ввожу ИНН фирмы — пишет что не найдено,
   * хотя они существуют, в Москве находятся».
   *
   * Причина: искали ТОЛЬКО в нашей таблице customers. Компании, которой ещё
   * нет в CRM, для нас «не существовало», хотя она есть в ЕГРЮЛ.
   *
   * Теперь: сначала ищем у себя, а если пусто — идём в DaData/ЕГРЮЛ и отдаём
   * найденное как внешний кандидат (external: true). Фронт по такому
   * кандидату может сразу создать карточку с полными реквизитами.
   */
  fastify.get('/client-review/customers', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const q = String(request.query.q || '').trim();
    if (q.length < 2) return reply.send({ items: [], external: [] });
    const digits = q.replace(/\D/g, '');
    const phone10 = digits.length >= 10 ? digits.slice(-10) : '';

    // ВАЖНО: поиск по названию делаем ТОЛЬКО для нецифрового запроса.
    // Иначе `name ILIKE '%7707083893%'` возвращает пусто и мы зря идём в ЕГРЮЛ,
    // а `ILIKE '%%'` при пустом q совпал бы со всеми записями.
    const looksLikeInn = digits.length === 10 || digits.length === 12;
    const nameQuery = looksLikeInn ? '' : q;

    let r = { rows: [] };
    try {
      r = await db.query(
        `SELECT c.inn, c.name, c.phone, c.city,
                (SELECT COUNT(*)::int FROM call_history ch WHERE ch.client_inn = c.inn) AS calls
           FROM customers c
          WHERE ($1 <> '' AND c.name ILIKE '%' || $1 || '%')
             OR ($2 <> '' AND c.inn LIKE '%' || $2 || '%')
             OR ($3 <> '' AND (
                   right(regexp_replace(coalesce(c.phone,''), '\\D','','g'), 10) = $3
                   OR EXISTS (
                     SELECT 1 FROM jsonb_array_elements(
                       CASE WHEN jsonb_typeof(c.contacts) = 'array' THEN c.contacts ELSE '[]'::jsonb END
                     ) ct
                      WHERE right(regexp_replace(coalesce(ct->>'phone',''), '\\D','','g'), 10) = $3
                         OR right(regexp_replace(coalesce(ct->>'phone2',''), '\\D','','g'), 10) = $3
                   )
                ))
          ORDER BY (SELECT COUNT(*) FROM call_history ch WHERE ch.client_inn = c.inn) DESC, c.name
          LIMIT 12`,
        [nameQuery, digits, phone10]
      );
    } catch (e) {
      request.log.warn('[client-review/customers] sql: ' + e.message);
    }

    // Нашли у себя — внешний поиск не нужен.
    if (r.rows.length) {
      return reply.send({ items: r.rows, external: [] });
    }

    // Не нашли — ищем в ЕГРЮЛ.
    let external = [];
    try {
      const dadata = require('../services/dadata');
      if (digits.length === 10 || digits.length === 12) {
        // Точный ИНН — самый надёжный путь.
        const org = await dadata.resolveByInn(digits);
        if (org && org.name) {
          external.push({
            inn: org.inn,
            name: org.name,
            full_name: org.full_name || '',
            kpp: org.kpp || '',
            ogrn: org.ogrn || '',
            address: org.address || '',
            phone: org.phone || '',
            external: true,
            calls: 0,
          });
        }
      } else {
        // По названию — подсказки DaData (до 5 штук).
        const list = await dadata.suggestList(q, 5);
        for (const org of Array.isArray(list) ? list : []) {
          if (!org || !org.inn) continue;
          external.push({
            inn: org.inn,
            name: org.name,
            full_name: org.full_name || '',
            kpp: org.kpp || '',
            ogrn: org.ogrn || '',
            address: org.address || '',
            phone: org.phone || '',
            external: true,
            calls: 0,
          });
        }
      }
    } catch (e) {
      request.log.warn('[client-review/customers] ЕГРЮЛ: ' + e.message);
    }

    return reply.send({ items: r.rows, external });
  });

  /**
   * ЕГРЮЛ-подсказка для свободного поиска (название или ИНН).
   * Используется в карточке контрагента, чтобы не заставлять жать «ЕГРЮЛ».
   */
  fastify.get('/client-review/egrul', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const q = String(request.query.q || '').trim();
    if (q.length < 3) return reply.send({ items: [] });
    const digits = q.replace(/\D/g, '');
    try {
      const dadata = require('../services/dadata');
      if (digits.length === 10 || digits.length === 12) {
        const org = await dadata.resolveByInn(digits);
        return reply.send({ items: org && org.name ? [org] : [] });
      }
      const list = await dadata.suggestList(q, 5);
      return reply.send({ items: Array.isArray(list) ? list : [] });
    } catch (e) {
      request.log.warn('[client-review/egrul] ' + e.message);
      return reply.send({ items: [] });
    }
  });

  /**
   * Создать карточку из ЕГРЮЛ и сразу связать с ней звонок из очереди.
   * Нужно, когда контрагента ещё нет в CRM, а звонок надо привязать сейчас.
   */
  fastify.post('/client-review/:id/create-from-egrul', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const inn = String((request.body || {}).inn || '').replace(/\D/g, '');
    if (!id) return reply.code(400).send({ error: 'Invalid id' });
    if (inn.length !== 10 && inn.length !== 12) {
      return reply.code(400).send({ error: 'Нужен ИНН: 10 или 12 цифр' });
    }
    const row = await db.query('SELECT * FROM call_client_review WHERE id = $1', [id]);
    if (!row.rows[0]) return reply.code(404).send({ error: 'Строка не найдена' });

    let org = null;
    try {
      const dadata = require('../services/dadata');
      org = await dadata.resolveByInn(inn);
    } catch (e) {
      request.log.warn('[create-from-egrul] ' + e.message);
    }
    if (!org || !org.name) {
      return reply.code(404).send({ error: 'Организация не найдена в ЕГРЮЛ' });
    }

    // Полные реквизиты — чтобы не заставлять пользователя жать «ЕГРЮЛ».
    try {
      await db.query(
        `INSERT INTO customers (inn, name, full_name, kpp, ogrn, address, phone, city, contacts, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'[]'::jsonb,NOW(),NOW())
         ON CONFLICT (inn) WHERE inn IS NOT NULL AND inn <> '' DO UPDATE
           SET full_name = COALESCE(NULLIF(customers.full_name,''), EXCLUDED.full_name),
               kpp       = COALESCE(NULLIF(customers.kpp,''),       EXCLUDED.kpp),
               ogrn      = COALESCE(NULLIF(customers.ogrn,''),      EXCLUDED.ogrn),
               address   = COALESCE(NULLIF(customers.address,''),   EXCLUDED.address),
               updated_at = NOW()`,
        [org.inn, org.name, org.full_name || null, org.kpp || null,
          org.ogrn || null, org.address || null, org.phone || null, null]
      );
    } catch (e) {
      request.log.warn('[create-from-egrul] insert: ' + e.message);
      return reply.code(500).send({ error: 'Не удалось создать карточку: ' + e.message });
    }

    // Связываем звонок (и все звонки с этого номера).
    const phone = row.rows[0].phone;
    if (phone) {
      await db.query(
        `UPDATE call_history SET client_inn = $1, updated_at = NOW()
          WHERE right(regexp_replace(COALESCE(client_number, from_number, ''), '\\D', '', 'g'), 10) = $2`,
        [org.inn, phone]
      );
    }
    await db.query(
      `UPDATE call_client_review
          SET status = 'resolved', resolved_inn = $2, resolved_by = $3,
              resolved_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [id, org.inn, request.user.id]
    );
    return reply.send({ ok: true, inn: org.inn, name: org.name });
  });

  /** Связать звонок из очереди с контрагентом по ИНН. */
  fastify.post('/client-review/:id/resolve', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    const inn = String((request.body || {}).inn || '').replace(/\D/g, '');
    if (!id) return reply.code(400).send({ error: 'Invalid id' });
    if (inn.length !== 10 && inn.length !== 12) {
      return reply.code(400).send({ error: 'Нужен ИНН: 10 или 12 цифр' });
    }
    const row = await db.query('SELECT * FROM call_client_review WHERE id = $1', [id]);
    if (!row.rows[0]) return reply.code(404).send({ error: 'Строка не найдена' });
    const cust = await db.query('SELECT inn FROM customers WHERE inn = $1 LIMIT 1', [inn]);
    if (!cust.rows[0]) return reply.code(404).send({ error: 'Контрагент с таким ИНН не найден' });

    // Связываем текущий и все прошлые звонки этого номера.
    const phone = row.rows[0].phone;
    if (phone) {
      await db.query(
        `UPDATE call_history SET client_inn = $1, updated_at = NOW()
          WHERE right(regexp_replace(COALESCE(client_number, from_number, ''), '\\D', '', 'g'), 10) = $2`,
        [inn, phone]
      );
    } else {
      await db.query('UPDATE call_history SET client_inn = $1, updated_at = NOW() WHERE id = $2',
        [inn, row.rows[0].call_history_id]);
    }
    await db.query(
      `UPDATE call_client_review
          SET status = 'resolved', resolved_inn = $2, resolved_by = $3,
              resolved_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [id, inn, request.user.id]
    );
    return reply.send({ ok: true, inn });
  });

  /** Пометить «это не клиент» — убрать из очереди без создания карточки. */
  fastify.post('/client-review/:id/ignore', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!id) return reply.code(400).send({ error: 'Invalid id' });
    await db.query(
      `UPDATE call_client_review
          SET status = 'ignored', resolved_by = $2, resolved_at = NOW(), updated_at = NOW(),
              notes = COALESCE(NULLIF(notes,'') || ' | ', '') || 'не клиент'
        WHERE id = $1`,
      [id, request.user.id]
    );
    return reply.send({ ok: true });
  });

  /**
   * Убрать из очереди как МУСОР (14.11.2026).
   *
   * Отличие от «не клиент»: там звонок осмысленный, но не наш клиент (например,
   * поставщик). Здесь — технический шум: проверка связи, автоответчик, гудок.
   * Такие звонки не должны занимать очередь и напоминания.
   *
   * Дополнительно снимаем признак цели, если ИИ ошибся: 34 из 43 записей были
   * именно таким шумом.
   */
  fastify.post('/client-review/:id/junk', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!id) return reply.code(400).send({ error: 'Invalid id' });
    const row = await db.query('SELECT call_history_id FROM call_client_review WHERE id = $1', [id]);
    if (!row.rows[0]) return reply.code(404).send({ error: 'Строка не найдена' });

    await db.query(
      `UPDATE call_client_review
          SET status = 'ignored', resolved_by = $2, resolved_at = NOW(), updated_at = NOW(),
              notes = COALESCE(NULLIF(notes,'') || ' | ', '') || 'мусор (технический звонок)'
        WHERE id = $1`,
      [id, request.user.id]
    );
    // Помечаем звонок нецелевым, чтобы он не всплыл снова.
    await db.query(
      `UPDATE call_history SET ai_is_target = false, updated_at = NOW() WHERE id = $1`,
      [row.rows[0].call_history_id]
    );
    return reply.send({ ok: true });
  });

  // ── GET /status — сводка состояния телефонии для мобильного виджета ──
  fastify.get('/status', { preHandler: [fastify.authenticate] }, async (req, reply) => {
    const configured = mango.isConfigured();
    if (!configured) {
      return { connected: false, status: 'not_configured' };
    }

    try {
      const missedRes = await db.query(
        `SELECT COUNT(*)::int AS cnt FROM call_history
         WHERE (call_type = 'missed' OR status = 'missed')
           AND COALESCE(missed_acknowledged, false) = false
           AND created_at >= NOW() - INTERVAL '24 hours'`
      );
      const lastCallRes = await db.query(
        `SELECT created_at FROM call_history ORDER BY created_at DESC LIMIT 1`
      );

      return {
        connected: true,
        status: 'online',
        last_call: lastCallRes.rows[0]?.created_at || null,
        missed_count: missedRes.rows[0]?.cnt || 0
      };
    } catch (e) {
      return { connected: true, status: 'online', last_call: null, missed_count: 0 };
    }
  });

  // ========================================
  //  WEBHOOK ENDPOINTS (публичные, без JWT)
  // ========================================

  // Проверка подписи Mango
  function verifyMangoSignature(request, reply) {
    if (!mango.isConfigured()) {
      reply.code(503).send({ error: 'Telephony not configured' });
      return false;
    }
    const { vpbx_api_key, sign, json } = request.body || {};
    if (!vpbx_api_key || !sign || !json) {
      reply.code(400).send({ error: 'Missing required fields' });
      return false;
    }
    try {
      if (!mango.verifyWebhook(vpbx_api_key, sign, json)) {
        reply.code(403).send({ error: 'Invalid signature' });
        return false;
      }
    } catch (e) {
      reply.code(403).send({ error: 'Signature verification failed' });
      return false;
    }
    return true;
  }

  // Логирование события
  async function logEvent(eventType, payload) {
    try {
      await db.query(
        'INSERT INTO telephony_events_log (event_type, mango_call_id, mango_entry_id, payload) VALUES ($1, $2, $3, $4)',
        [eventType, payload.call_id || null, payload.entry_id || null, JSON.stringify(payload)]
      );
    } catch (e) {
      console.error('[Telephony] Event log error:', e.message);
    }
  }

  async function findCallByEntryId(entryId) {
    const aliases = entryIdAliases(entryId);
    if (!aliases.length) return null;
    const r = await db.query(
      `SELECT id, recording_id FROM call_history
       WHERE mango_entry_id = ANY($1::text[])
       ORDER BY updated_at DESC NULLS LAST, id DESC
       LIMIT 1`,
      [aliases]
    );
    return r.rows[0] || null;
  }

  /**
   * Найти уже созданную PBX-строку (source='pbx', pbx_uid) для того же звонка,
   * чтобы summary от Mango ОБНОВИЛ её, а не создал вторую запись в журнале.
   *
   * Связь по номерам + узкое окно времени: Mango не сообщает Asterisk UNIQUEID,
   * поэтому иных надёжных ключей нет. Окно сознательно короткое (5 мин),
   * чтобы не склеить два разных звонка с теми же номерами.
   */
  async function findPbxCallByNumbers({ fromNum, toNum, createTime }) {
    const fromTail = (fromNum || '').replace(/\D/g, '').slice(-10);
    const toTail = (toNum || '').replace(/\D/g, '').slice(-10);
    if (!fromTail && !toTail) return null;
    try {
      // Два ключа:
      //  1) классика — from+to у PBX-строки;
      //  2) семя CRM outbound (23.11.2026) — from пуст, client_number/to = абонент.
      const r = await db.query(
        `SELECT id, recording_id FROM call_history
          WHERE source = 'pbx'
            AND (mango_entry_id IS NULL OR mango_entry_id = '')
            AND started_at > COALESCE($3::timestamptz, NOW()) - interval '5 minutes'
            AND started_at < COALESCE($3::timestamptz, NOW()) + interval '5 minutes'
            AND (
              (
                $1 <> ''
                AND right(regexp_replace(COALESCE(from_number, ''), '\\D', '', 'g'), 10) = $1
                AND ($2 = '' OR right(regexp_replace(COALESCE(to_number, ''), '\\D', '', 'g'), 10) = $2)
              )
              OR (
                $2 <> ''
                AND COALESCE(from_number, '') = ''
                AND right(regexp_replace(COALESCE(client_number, to_number, ''), '\\D', '', 'g'), 10) = $2
              )
            )
          ORDER BY started_at DESC
          LIMIT 1`,
        [fromTail, toTail, createTime || null]
      );
      return r.rows[0] || null;
    } catch (_) {
      return null;
    }
  }

  /** Служебный from у GSM-плеча на мобильный оператора (Mango summary). */
  function isServiceFromNumber(num) {
    const raw = String(num || '').trim();
    if (!raw) return false;
    if (raw === '92.242.61.184') return true;
    if (/mangosip\.ru|bitrix24|^sip:/i.test(raw)) return true;
    return false;
  }

  /**
   * ГДЕ ОТВЕТИЛИ В MANGO-КОНТУРЕ (19.11.2026).
   *
   * В событии Connected поле to.number содержит номер, на котором приняли.
   * Сравниваем его с данными сотрудников:
   *   • совпал с мобильным (users.phone / pbx_operators.mobile_phone /
   *     user_call_status.fallback_mobile) → 'mobile';
   *   • совпал с рабочим номером или добавочным → 'webrtc';
   *   • не совпал ни с чем → 'unknown'.
   *
   * Возвращает null, если определить невозможно (нет номера в событии) —
   * тогда метку не ставим, чтобы не писать ложное значение.
   */
  async function resolveMangoAnswerVia(dbc, { toNumber, toExtension, callId }) {
    const ext = String(toExtension || '').trim();
    const num = String(toNumber || '').trim();
    const digits = num.replace(/\D/g, '').slice(-10);
    if (!digits && !ext) return null;

    // 1) Мобильный сотрудника — самый однозначный признак «ответил с телефона».
    if (digits.length === 10) {
      const mob = await dbc.query(
        `SELECT 1 FROM users WHERE is_active = true
            AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
         UNION ALL
         SELECT 1 FROM pbx_operators
          WHERE right(regexp_replace(COALESCE(mobile_phone, ''), '\\D', '', 'g'), 10) = $1
         UNION ALL
         SELECT 1 FROM user_call_status
          WHERE right(regexp_replace(COALESCE(fallback_mobile, ''), '\\D', '', 'g'), 10) = $1
         LIMIT 1`,
        [digits]
      );
      if (mob.rows.length) return 'mobile';
    }

    // 2) Рабочий номер (наша линия/офис) — ответили через рабочее место/браузер.
    // 2) Наша рабочая линия (офисный номер) — ответили через рабочее место.
    // Берём outbound_line и номера из pbx_config напрямую, без LIKE по всему
    // JSON (тот мог совпасть случайно).
    if (digits.length >= 6) {
      try {
        const cfg = await dbc.query(
          "SELECT value_json FROM settings WHERE key = 'pbx_config' LIMIT 1"
        );
        const raw = cfg.rows[0] && cfg.rows[0].value_json;
        if (raw) {
          const cfgObj = typeof raw === 'string' ? JSON.parse(raw) : raw;
          const lines = [
            cfgObj.outbound_line,
            cfgObj.public_line,
            cfgObj.office_line,
            ...(Array.isArray(cfgObj.lines) ? cfgObj.lines : []),
          ]
            .filter(Boolean)
            .map((v) => String(v).replace(/\D/g, '').slice(-10));
          if (lines.includes(digits)) return 'webrtc';
        }
      } catch (_) { /* конфиг битый — не критично */ }
      // Совпадение с добавочным: звонок пришёл на рабочее место.
      if (ext && /^\d{2,5}$/.test(ext)) return 'webrtc';
    }

    // 3) Номер есть, но не наш — звонок принят на стороне (переадресация).
    if (digits.length === 10) return 'unknown';
    return null;
  }

  async function resolveUserIdByPhone(num) {
    if (!num || String(num).startsWith('sip:')) return null;
    const digits = normalizePhone(num).replace(/\D/g, '').slice(-10);
    if (digits.length < 10) return null;
    try {
      const byOp = await db.query(
        `SELECT user_id FROM pbx_operators
          WHERE right(regexp_replace(COALESCE(mobile_phone, ''), '\\D', '', 'g'), 10) = $1
          LIMIT 1`,
        [digits]
      );
      if (byOp.rows[0]?.user_id) return byOp.rows[0].user_id;
      const byStatus = await db.query(
        `SELECT user_id FROM user_call_status
          WHERE right(regexp_replace(COALESCE(fallback_mobile, ''), '\\D', '', 'g'), 10) = $1
          LIMIT 1`,
        [digits]
      );
      if (byStatus.rows[0]?.user_id) return byStatus.rows[0].user_id;
      const byUser = await db.query(
        `SELECT id FROM users
          WHERE is_active = true
            AND right(regexp_replace(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $1
          LIMIT 1`,
        [digits]
      );
      return byUser.rows[0]?.id || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Головной входящий рядом по времени (GSM-плечо Mango не несёт pbx_uid).
   * Окно ±3 мин — create_time плеча обычно совпадает со started_at входящего.
   */
  async function findInboundParentForShoulder({ createTime, lineNumber }) {
    try {
      const r = await db.query(
        `SELECT id, user_id, answered_by, duration_seconds,
                pbx_uid, call_id, client_number, from_number, line_number
           FROM call_history
          WHERE parent_call_id IS NULL
            AND COALESCE(direction, call_type) = 'inbound'
            AND source = 'pbx'
            AND started_at > COALESCE($1::timestamptz, NOW()) - interval '3 minutes'
            AND started_at < COALESCE($1::timestamptz, NOW()) + interval '3 minutes'
            AND (
              $2::text IS NULL OR $2 = ''
              OR line_number = $2
              OR right(regexp_replace(COALESCE(to_number, ''), '\\D', '', 'g'), 10)
                 = right(regexp_replace($2, '\\D', '', 'g'), 10)
            )
          ORDER BY ABS(EXTRACT(EPOCH FROM (started_at - COALESCE($1::timestamptz, NOW())))) ASC
          LIMIT 1`,
        [createTime || null, lineNumber || null]
      );
      return r.rows[0] || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Родитель для исходящего «сначала позвонить мне» (23.11.2026).
   *
   * CRM кладёт семя (call_history) с user_id=инициатор и client_number=абонент.
   * Mango шлёт два outbound-summary: сначала на мобильный оператора, потом
   * на клиента. Оба надо схлопнуть в семя, иначе в журнале:
   *   • «клиент СВЕЗА» = личный номер оператора (попал в customers.phone);
   *   • «сотрудник Путков» на звонке Путкову (user_id = callee по телефону).
   */
  async function findMobileOutboundParent({ shoulderOpUserId, toNum, createTime }) {
    const tail = String(toNum || '').replace(/\D/g, '').slice(-10);
    if (!tail && !shoulderOpUserId) return null;
    try {
      // 1) Плечо на КЛИЕНТА — совпал номер с семенем.
      if (tail.length === 10) {
        const byClient = await db.query(
          `SELECT id, user_id, answered_by, duration_seconds, call_id, client_number
             FROM call_history
            WHERE parent_call_id IS NULL
              AND COALESCE(direction, call_type) = 'outbound'
              AND source = 'pbx'
              AND right(regexp_replace(COALESCE(client_number, to_number, ''), '\\D', '', 'g'), 10) = $1
              AND started_at > COALESCE($2::timestamptz, NOW()) - interval '5 minutes'
              AND started_at < COALESCE($2::timestamptz, NOW()) + interval '2 minutes'
            ORDER BY started_at DESC
            LIMIT 1`,
          [tail, createTime || null]
        );
        if (byClient.rows[0]) return byClient.rows[0];
      }
      // 2) Плечо на МОБИЛЬНЫЙ ОПЕРАТОРА — семя того же user_id, номер клиента ДРУГОЙ.
      if (shoulderOpUserId) {
        const byOp = await db.query(
          `SELECT id, user_id, answered_by, duration_seconds, call_id, client_number
             FROM call_history
            WHERE parent_call_id IS NULL
              AND COALESCE(direction, call_type) = 'outbound'
              AND source = 'pbx'
              AND user_id = $1
              AND COALESCE(answer_via, '') = 'mobile'
              AND (
                $2::text IS NULL OR $2 = ''
                OR right(regexp_replace(COALESCE(client_number, to_number, ''), '\\D', '', 'g'), 10)
                   IS DISTINCT FROM $2
              )
              AND started_at > COALESCE($3::timestamptz, NOW()) - interval '5 minutes'
              AND started_at < COALESCE($3::timestamptz, NOW()) + interval '2 minutes'
            ORDER BY started_at DESC
            LIMIT 1`,
          [shoulderOpUserId, tail || null, createTime || null]
        );
        if (byOp.rows[0]) return byOp.rows[0];
      }
      return null;
    } catch (_) {
      return null;
    }
  }

  async function recordingIdFromLog(entryId) {
    const aliases = entryIdAliases(entryId);
    if (!aliases.length) return null;
    const r = await db.query(
      `SELECT payload FROM telephony_events_log
       WHERE event_type = 'recording'
         AND mango_entry_id = ANY($1::text[])
       ORDER BY id DESC LIMIT 8`,
      [aliases]
    );
    for (const row of r.rows) {
      let payload = row.payload;
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch (_) { continue; }
      }
      if (!payload || !isRecordingComplete(payload)) continue;
      const id = firstRecordingId(payload.recording_id);
      if (id) return id;
    }
    return null;
  }

  async function attachRecordingId(callHistoryId, recordingId) {
    if (!callHistoryId || !recordingId) return false;
    const r = await db.query(
      `UPDATE call_history
          SET recording_id = $1, updated_at = NOW()
        WHERE id = $2
          AND (recording_id IS NULL OR recording_id = '')
        RETURNING id`,
      [recordingId, callHistoryId]
    );
    return r.rowCount > 0;
  }

  function enqueueCallProcess(callHistoryId) {
    const p = getPipeline();
    if (!p || !callHistoryId) return;
    setImmediate(() => p.processCall(callHistoryId).catch(e =>
      console.error('[Telephony] Pipeline error:', e.message)
    ));
  }

  // --- events/call ---
  fastify.post('/webhook/events/call', {
    config: { rawBody: true }
  }, async (request, reply) => {
    if (!checkWebhookRate(request.ip)) {
      return reply.code(429).send({ error: 'Too many requests' });
    }
    if (!verifyMangoSignature(request, reply)) return;

    const event = typeof request.body.json === "string" ? JSON.parse(request.body.json) : request.body.json;
    await logEvent('call', event);

    const callState = event.call_state;
    const location = event.location;
    const callId = event.call_id;
    const entryId = event.entry_id;
    const fromNumber = event.from && event.from.number;
    const toNumber = event.to && event.to.number;
    const toExtension = event.to && event.to.extension;

    console.log(`[Telephony] Call event: state=${callState} location=${location} from=${fromNumber} to=${toNumber}`);

    // Входящий звонок — появился у сотрудника (ringing)
    if (callState === 'Appeared' && location === 'abonent') {
      // Ищем пользователя по extension
      const userRes = await db.query(
        'SELECT ucs.user_id, u.name, u.role FROM user_call_status ucs JOIN users u ON u.id = ucs.user_id WHERE ucs.mango_extension = $1',
        [toExtension]
      );
      const assignedUserId = userRes.rows.length ? userRes.rows[0].user_id : null;
      const assignedUserName = userRes.rows.length ? userRes.rows[0].name : null;

      // Ищем клиента
      const normalized = normalizePhone(fromNumber);
      const customerRes = await db.query(
        'SELECT inn, name, contact_person FROM customers WHERE phone LIKE $1 OR phone LIKE $2 LIMIT 1',
        ['%' + (fromNumber || '').slice(-10), '%' + normalized.slice(-10)]
      );
      const client = customerRes.rows[0] || null;

      // Создаём/обновляем active_calls
      await db.query(
        `INSERT INTO active_calls (mango_call_id, mango_entry_id, direction, from_number, to_number,
          caller_name, caller_company, client_inn, assigned_user_id, call_state, started_at)
        VALUES ($1,$2,'inbound',$3,$4,$5,$6,$7,$8,'ringing',NOW())
        ON CONFLICT (mango_call_id) DO UPDATE SET
          call_state = 'ringing', assigned_user_id = $8`,
        [
          callId, entryId, fromNumber, toNumber,
          client ? client.contact_person : null,
          client ? client.name : null,
          client ? client.inn : null,
          assignedUserId
        ]
      );

      // PBX-контур — единственный драйвер панели «Телефон».
      // Mango-webhook ведёт только историю (active_calls/call_history) и обогащение;
      // SSE call:incoming и push отсюда больше НЕ шлём, чтобы не было двойного звонка
      // (второй источник — asgard-pbx AGI → pg NOTIFY → SSE).
      void assignedUserName;
      void sseSendToUser;
      void sendIncomingCallPush;

      // Дозвон на МОБИЛЬНЫЙ сотрудника (фолбэк дежурного).
      //
      // ИНЦИДЕНТ 13.11.2026: звонки шли через Mango на телефон, а баннер ждали
      // от Asterisk-контура. Но там plan.targets=0 (никого на линии), и событие
      // call:incoming уходило в пустоту: фронт ждал PBX, фактический дозвон
      // делал Mango, а Mango молчал намеренно. Оператор не видел ничего.
      //
      // Теперь: если Mango звонит на мобильный СОТРУДНИКА (from = наш сервер/транк,
      // to = его mobile_phone) — отправляем тихий баннер именно ему.
      try {
        if (sseSendToUser && isServiceFromNumber(fromNumber)) {
          const opUserId = await resolveUserIdByPhone(toNumber);
          if (opUserId) {
            const parent = await findInboundParentForShoulder({ createTime: null, lineNumber: null });
            const pbxUid = parent?.pbx_uid || parent?.call_id || callId;
            sseSendToUser(opUserId, 'call:incoming', {
              call_id: parent ? ('pbx_' + (parent.pbx_uid || '')) : ('mango_' + callId),
              pbx_uid: parent?.pbx_uid || null,
              channel: null,
              from: parent?.client_number || parent?.from_number || fromNumber || null,
              from_number: parent?.client_number || parent?.from_number || fromNumber || null,
              via: 'mobile',
              is_duty: true,
              history_id: parent?.id || null,
              source: 'mango',
            });
            console.log(`[Telephony] mobile ring banner → user #${opUserId} (${toNumber})`);
          }
        }
      } catch (e) {
        console.warn('[Telephony] mobile ring banner failed:', e.message);
      }

      // DaData обогащение (async — не блокируем ответ)
      if (fromNumber) {
        setImmediate(() => enrichPhoneData(fromNumber, callId).catch(e =>
          console.error('[Telephony] DaData enrichment error:', e.message)
        ));
      }
    }

    // Звонок принят
    if (callState === 'Connected') {
      await db.query(
        "UPDATE active_calls SET call_state = 'connected', connected_at = NOW() WHERE mango_call_id = $1",
        [callId]
      );

      // ГДЕ ОТВЕТИЛИ В MANGO-КОНТУРЕ (19.11.2026).
      //
      // Требование: «для Mango-звонков тоже нужна метка».
      // Ранее я полагал, что Mango этого не сообщает. Оказалось — сообщает
      // косвенно: в событии Connected поле to.number содержит НОМЕР, на
      // котором приняли. Сравниваем:
      //   to совпал с мобильным сотрудника  → mobile (ответили с телефона);
      //   to совпал с рабочим/добавочным    → webrtc (ответили в браузере);
      //   не совпало ни с чем               → unknown.
      //
      // Так метка появляется и для звонков, идущих мимо Asterisk.
      try {
        const via = await resolveMangoAnswerVia(db, { toNumber, toExtension, callId });
        if (via) {
          // ИСПРАВЛЕНО 19.11.2026. UPDATE искал запись по call_id = mango_call_id,
          // но у звонков, пришедших через Asterisk-контур, ключ другой:
          // pbx_<pbx_uid> (например pbx_1795096675.298). Из-за этого лог писал
          // «answer_via=webrtc», а в базе оставалось NULL — метки в журнале
          // не было (жалоба на 7 звонков Александра).
          //
          // Теперь ищем по всем вариантам: mango-ключ, pbx_<...>, и по времени
          // (тот же номер + окно ±3 мин) как последний резерв.
          const upd = await db.query(
            `UPDATE call_history
                SET answer_via = COALESCE(answer_via, $2), updated_at = NOW()
              WHERE (call_id = $1 OR call_id = 'pbx_' || $1 OR pbx_uid = $1)
                 OR id = (
                      SELECT id FROM call_history
                       WHERE answer_via IS NULL
                         AND created_at >= NOW() - INTERVAL '3 minutes'
                         AND COALESCE(client_number, from_number, '') LIKE '%' || right(regexp_replace(COALESCE($3, ''), '\\D', '', 'g'), 10) || '%'
                       ORDER BY created_at DESC LIMIT 1
                    )`,
            [callId, via, toNumber || '']
          );
          console.log(`[Telephony] Mango answer_via=${via} for ${callId} (to=${toNumber || toExtension || '—'}) → строк: ${upd.rowCount}`);
        }
      } catch (e) {
        console.warn('[Telephony] answer_via (mango) failed:', e.message);
      }

      // Запускаем запись звонка через Mango API
      if (mango.isConfigured()) {
        mango.startRecording(callId, fromNumber).then(() => {
          console.log('[Telephony] Recording started for call ' + callId);
        }).catch(e => {
          const msg = String(e && e.message || e);
          // 3103 = запись отключена на стороне Mango VPBX. Без неё звонки не расшифровываются:
          // включите запись в ЛК Mango (или пришлите рабочий ключ с правом на запись).
          if (/3103/.test(msg)) {
            if (!global.__mangoRecWarned) {
              global.__mangoRecWarned = true;
              console.error('[Telephony] Mango отказывает в записи (код 3103): запись отключена в ЛК Mango. '
                + 'Расшифровка звонков работать не будет, пока запись не включат на стороне Mango.');
            }
          } else {
            console.warn('[Telephony] startRecording failed:', msg);
          }
        });
      }

      const ac = await db.query('SELECT assigned_user_id FROM active_calls WHERE mango_call_id = $1', [callId]);
      // call:connected/ended из Mango-контура не шлём: панель ведёт PBX (asgard-pbx).
      void ac;
    }

    // Звонок завершён
    if (callState === 'Disconnected') {
      const ac = await db.query('SELECT assigned_user_id, to_number, direction FROM active_calls WHERE mango_call_id = $1', [callId]);
      const row = ac.rows[0] || null;
      await db.query("DELETE FROM active_calls WHERE mango_call_id = $1", [callId]);

      // БАННЕР ЗВОНКА НА МОБИЛЬНЫЙ (16.11.2026).
      //
      // Жалоба: «после того как я завершил звонок, баннер не ушёл — пришлось
      // нажимать "Я ответил" и "Завершить"».
      //
      // Причина: баннер на мобильный шлётся из двух мест, и оба молчали о конце:
      //  · Asterisk-контур (duty_mobile) отдаёт звонок в Mango и выходит из AGI
      //    (return в handleInboundAgi) — call:ended оттуда НЕ приходит;
      //  · Mango-вебхук завершение видел, но намеренно молчал: в коде стояло
      //    «единственный источник — PBX».
      // Итог: для мобильных звонков источника окончания не оставалось вовсе.
      //
      // Теперь: если завершилось плечо на мобильный сотрудника — закрываем
      // баннер адресно. Для браузерных звонков PBX по-прежнему единственный
      // источник, здесь ничего не шлём.
      //
      // ИСПРАВЛЕНО 16.11.2026 (повторная жалоба: «прошёл входящий, но баннер
      // сам не ушёл»). Здесь стояло `row.direction === 'outbound'`, а входящий
      // звонок пишется как `'inbound'` (см. INSERT выше) — условие не совпадало
      // НИКОГДА, и закрытие не отправлялось вовсе. Теперь проверяем те же
      // признаки, что и при ПОКАЗЕ баннера: звонок от сервисного номера
      // (Mango/транк) на мобильный сотрудника. Симметрия важнее направления:
      // показ и закрытие обязаны опираться на одно условие.
      try {
        const opUserId = (isServiceFromNumber(fromNumber) || isServiceFromNumber(toNumber))
          ? await resolveUserIdByPhone(isServiceFromNumber(fromNumber) ? toNumber : fromNumber)
          : null;
        if (opUserId && sseSendToUser) {
          // Ищем родителя (входящий), чтобы закрыть баннер по тому же ключу.
          const parent = await findInboundParentForShoulder({ createTime: null, lineNumber: null });
          const parentUid = parent?.pbx_uid || parent?.call_id || null;
          sseSendToUser(opUserId, 'call:ended', {
            call_id: parentUid ? ('pbx_' + parentUid) : ('mango_' + callId),
            pbx_uid: parentUid,
            via: 'mobile',
            is_duty: true,
            history_id: parent?.id || null,
            source: 'mango',
            reason: 'mobile_hangup',
          });
          console.log(`[Telephony] mobile banner closed → user #${opUserId} (${toNumber})`);
        }
      } catch (e) {
        console.warn('[Telephony] mobile banner close failed:', e.message);
      }
    }

    // D-307: `return` обязателен — иначе ответ уходит дважды (onSend-хуки + send).
    return reply.send({ status: 'ok' });
  });

  // --- events/summary ---
  fastify.post('/webhook/events/summary', {
    config: { rawBody: true }
  }, async (request, reply) => {
    if (!checkWebhookRate(request.ip)) {
      return reply.code(429).send({ error: 'Too many requests' });
    }
    if (!verifyMangoSignature(request, reply)) return;

    const event = typeof request.body.json === "string" ? JSON.parse(request.body.json) : request.body.json;
    await logEvent('summary', event);

    const entryId = event.entry_id;
    const direction = getCallDirection(event.call_direction);
    const fromNum = event.from && (event.from.number || event.from.extension);
    const toNum = event.to && (event.to.number || event.to.extension);
    const rawTalkTime = parseInt(event.talk_time || '0', 10);
    const rawEndTime = parseInt(event.end_time || '0', 10);
    const talkTime = (rawTalkTime > 1000000000 && rawEndTime > 1000000000) ? (rawEndTime - rawTalkTime) : rawTalkTime;
    const createTime = event.create_time ? new Date(parseInt(event.create_time, 10) * 1000) : new Date();
    const endTime = event.end_time ? new Date(parseInt(event.end_time, 10) * 1000) : new Date();
    const recordingId = firstRecordingId(event.recording_id);
    const lineNumber = event.line_number || null;
    const disconnectReason = event.disconnect_reason || null;

    // Определяем тип
    let callType = direction;
    if (direction === 'inbound' && talkTime === 0) {
      callType = 'missed';
    }

    // Ищем пользователя по extension
    const ext = direction === 'inbound' ? (event.to && event.to.extension) : (event.from && event.from.extension);
    let userId = null;
    if (ext) {
      const u = await db.query('SELECT user_id FROM user_call_status WHERE mango_extension = $1', [ext]);
      if (u.rows.length) userId = u.rows[0].user_id;
    }

    // Fallback: ищем по номеру телефона (для переводов через SIP-транк на мобильный)
    if (!userId) {
      const managerNumber = direction === 'inbound' ? toNum : fromNum;
      if (managerNumber) {
        const normMgr = normalizePhone(managerNumber);
        const phoneSearch = await db.query(
          `SELECT user_id FROM user_call_status WHERE replace(replace(fallback_mobile, '+', ''), '-', '') LIKE $1 LIMIT 1`,
          ['%' + normMgr.slice(-10)]
        );
        if (phoneSearch.rows.length) userId = phoneSearch.rows[0].user_id;
      }
    }

    // Fallback 2: поиск по users.phone (если fallback_mobile не сработал)
    if (!userId) {
      const mgNum = direction === 'inbound' ? toNum : fromNum;
      if (mgNum && !mgNum.startsWith('sip:')) {
        const normMg = normalizePhone(mgNum);
        const u2 = await db.query(
          `SELECT id FROM users WHERE is_active = true
           AND replace(replace(COALESCE(phone,''), '+', ''), '-', '') LIKE $1 LIMIT 1`,
          ['%' + normMg.slice(-10)]
        );
        if (u2.rows.length) userId = u2.rows[0].id;
      }
    }

    // Fallback 3: check AGI log for matching call
    if (!userId) {
      try {
        const agiLog = await db.query(
          `SELECT payload FROM telephony_events_log
           WHERE event_type = 'agi_call'
           AND created_at >= NOW() - interval '10 minutes'
           AND payload::text LIKE $1
           ORDER BY created_at DESC LIMIT 1`,
          ['%' + (fromNum || '').slice(-10) + '%']
        );
        if (agiLog.rows.length) {
          const agiPayload = typeof agiLog.rows[0].payload === 'string' ? JSON.parse(agiLog.rows[0].payload) : agiLog.rows[0].payload;
          if (agiPayload.route_to) {
            const routeNorm = normalizePhone(agiPayload.route_to);
            const u3 = await db.query(
              `SELECT user_id FROM user_call_status WHERE replace(replace(fallback_mobile, '+', ''), '-', '') LIKE $1 LIMIT 1`,
              ['%' + routeNorm.slice(-10)]
            );
            if (u3.rows.length) userId = u3.rows[0].user_id;
          }
        }
      } catch (e) { /* non-critical */ }
    }

    // Fallback 4: для inbound на SIP-транк ищем из active_calls (кто принял)
    if (!userId && direction === 'inbound' && toNum && toNum.startsWith('sip:')) {
      try {
        const acAliases = entryIdAliases(entryId);
        if (acAliases.length) {
          const ac = await db.query(
            `SELECT assigned_user_id FROM active_calls
             WHERE mango_entry_id = ANY($1::text[]) AND assigned_user_id IS NOT NULL LIMIT 1`,
            [acAliases]
          );
          if (ac.rows.length) userId = ac.rows[0].assigned_user_id;
        }
      } catch (e) { /* non-critical */ }
    }

    // GSM-плечо на мобильный оператора (receive_mode=mobile):
    // Mango шлёт отдельный summary outbound from=IP сервера → to=мобильный.
    // Без свёртки это «Неизвестный» в отчёте + дубль к реальному входящему
    // (инцидент 05.11.2026: 3 клиента → 6 строк, 5 «Неизвестный»).
    //
    // Тот же признак — плечи исходящего «сначала позвонить мне» (23.11.2026):
    // сначала to=мобильный инициатора, потом to=клиент. Родитель ищем среди
    // исходящих семян CRM (findMobileOutboundParent), не только inbound.
    // Плечо на мобильный оператора: outbound (GSM из PBX) ИЛИ internal
    // (Asterisk Local/PJSIP плечо), from=служебный номер → to=мобильный.
    // Иначе плечо висит отдельной строкой (#3392).
    const shoulderOpUserId = (
      (direction === 'outbound' || direction === 'internal') &&
      isServiceFromNumber(fromNum)
    )
      ? (await resolveUserIdByPhone(toNum))
      : null;
    if (shoulderOpUserId) {
      let parent = await findInboundParentForShoulder({ createTime, lineNumber });
      if (!parent) {
        parent = await findMobileOutboundParent({
          shoulderOpUserId,
          toNum,
          createTime,
        });
      }
      // Инициатор — из семени CRM / входящего родителя, НЕ callee по toNum.
      // Иначе исходящий на Путкова помечался user_id=Путков (инцидент #3378).
      if (parent && parent.user_id) {
        userId = parent.user_id;
      } else if (!userId) {
        userId = shoulderOpUserId;
      }
      if (parent) {
        // WHO ANSWERED ≠ WHO WAS CALLED (30.11.2026).
        //
        // Здесь стояло `answered_by = COALESCE(answered_by, $1)`, где $1 —
        // сотрудник, на чей МОБИЛЬНЫЙ шло плечо. Mango присылает summary
        // КАЖДОГО плеча, поэтому первым «ответившим» записывался тот, чьё
        // плечо обработалось раньше — обычно дежурный (Андросов).
        //
        // Факты (30.11.2026 12:33, uid 1796031185.207): плечи Андросова
        // (12:33:11) и Олеси (12:33:11) пришли с disconnect_reason 1120 —
        // это «не ответил». Через минуту пришли ответившие плечи:
        //   to=79168888934 extension=10 entry_result=1 talk=65с  ← Хосе
        //   to=74993223062              entry_result=1 talk=65с  ← линия
        // Но answered_by уже был занят Андросовым → журнал показывал его.
        // Так же 27.11 15:12: ответил Баринов (user_id=3467), а в журнале
        // стояла Гущина (4704) — её плечо обработалось раньше.
        //
        // Теперь: плечо на мобильный — это только «кому звонили». Оно НЕ
        // заполняет answered_by. Реального собеседника определяет
        // markCallAnswered (кнопка в CRM) или backfillAnsweredFromRing,
        // который знает, какое плечо реально ответило.
        //
        // Заодно сохраняем ПРИЗНАК ОТВЕТА в мету плеча (entry_result /
        // talk_time / disconnect_reason). Раньше мета содержала только dial,
        // из-за чего постфактум нельзя было понять, кто снял трубку.
        const entryResult = event.entry_result != null ? Number(event.entry_result) : null;
        const legMeta = {
          entry_result: entryResult,
          talk_time: talkTime || 0,
          disconnect_reason: disconnectReason || null,
          summary_at: new Date().toISOString(),
        };
        await db.query(
          `UPDATE pbx_call_legs
              SET meta = COALESCE(meta, '{}'::jsonb) || $2::jsonb,
                  outcome = CASE
                    WHEN $3::int = 1 THEN 'answered'
                    WHEN $3::int = 0 AND COALESCE(meta->>'entry_result','') = '' THEN 'timeout'
                    ELSE outcome
                  END,
                  talk_ms = CASE WHEN $4::int > 0 THEN $4::int ELSE talk_ms END,
                  ended_at = CASE WHEN NULLIF($3::int, NULL) IS NOT NULL THEN COALESCE(ended_at, NOW()) ELSE ended_at END
            WHERE call_id = ANY($1::text[])
              AND target_addr IS NOT NULL
              AND (
                right(regexp_replace(target_addr, '\\D', '', 'g'), 10) = $5
                OR right(regexp_replace(COALESCE(meta->>'dial',''), '\\D', '', 'g'), 10) = $5
              )`,
          [[String(parent.pbx_uid || ''), 'pbx_' + (parent.pbx_uid || ''), String(parent.call_id || '')],
            JSON.stringify(legMeta),
            entryResult,
            (talkTime || 0) * 1000,
            String(toNum || '').replace(/\D/g, '').slice(-10)]
        ).catch((e) => console.warn('[Telephony] shoulder leg meta:', e.message));

        await db.query(
          `UPDATE call_history SET
             user_id = COALESCE(user_id, $1),
             duration_seconds = COALESCE(NULLIF(duration_seconds, 0), $2),
             duration = COALESCE(NULLIF(duration, 0), $2),
             ended_at = COALESCE(ended_at, $3),
             status = CASE
               WHEN $2 > 0 AND status IN ('ringing', 'missed') THEN 'answered'
               ELSE status
             END,
             outcome = CASE
               WHEN $2 > 0 AND (outcome IS NULL OR outcome IN ('no_answer', 'ringing'))
                 THEN 'answered'
               ELSE outcome
             END,
             updated_at = NOW()
           WHERE id = $4`,
          [shoulderOpUserId, talkTime || 0, endTime || null, parent.id]
        ).catch((e) => console.warn('[Telephony] shoulder→parent attr:', e.message));

        // Теперь, когда признак ответа известен, выбираем фактического
        // собеседника по ВСЕМ плечам звонка (а не по порядку вебхуков).
        if (parent.pbx_uid && entryResult === 1) {
          try {
            const { backfillAnsweredFromRing } = require('../pbx/call-lifecycle');
            const bf = await backfillAnsweredFromRing(db, parent.pbx_uid);
            if (bf) {
              console.log(`[Telephony] answered_by=${bf.userId} via=${bf.via} `
                + `(uid ${parent.pbx_uid}${bf.corrected ? ', исправлен' : ''})`);
            }
          } catch (e) {
            console.warn('[Telephony] answered backfill:', e.message);
          }
        }

        let existingShoulder = await findCallByEntryId(entryId);
        if (existingShoulder) {
          await db.query(
            `UPDATE call_history SET
               parent_call_id = COALESCE(parent_call_id, $1),
               user_id = COALESCE(user_id, $2),
               answered_by = COALESCE(answered_by, $2),
               duration_seconds = COALESCE(NULLIF(duration_seconds, 0), $3),
               duration = COALESCE(NULLIF(duration, 0), $3),
               webhook_payload = $4,
               updated_at = NOW()
             WHERE id = $5`,
            [parent.id, shoulderOpUserId, talkTime || 0, JSON.stringify(event), existingShoulder.id]
          ).catch(() => {});
        } else {
          const callIdStr = entryId || ('shoulder_' + Date.now());
          // D-587: один параметр $6 стоял и в started_at (timestamptz), и в
          // timestamp (timestamp без зоны) → Postgres не мог вывести тип:
          // 42P08 «inconsistent types deduced for parameter $6», плечо GSM
          // молча не писалось в журнал (65 раз за неделю). Кастуем явно;
          // timestamp — московское wall-clock, как в остальных INSERT'ах.
          await db.query(
            `INSERT INTO call_history (
               call_id, mango_entry_id, direction, call_type, status,
               from_number, to_number, caller_number, called_number,
               duration, duration_seconds, started_at, ended_at, timestamp,
               user_id, answered_by, parent_call_id, line_number,
               disconnect_reason, webhook_payload, created_at, updated_at
             ) VALUES (
               $1,$2,'outbound','outbound','completed',
               $3,$4,$3,$4,
               $5,$5,$6::timestamptz,$7::timestamptz,$6::timestamptz::timestamp,
               $8,$8,$9,$10,
               $11,$12,NOW(),NOW()
             )
             ON CONFLICT (call_id) DO UPDATE SET
               parent_call_id = COALESCE(call_history.parent_call_id, EXCLUDED.parent_call_id),
               user_id = COALESCE(call_history.user_id, EXCLUDED.user_id),
               answered_by = COALESCE(call_history.answered_by, EXCLUDED.answered_by),
               updated_at = NOW()`,
            [
              callIdStr, entryId, fromNum, toNum,
              talkTime || 0, createTime, endTime,
              shoulderOpUserId, parent.id, lineNumber,
              disconnectReason, JSON.stringify(event),
            ]
          ).catch((e) => console.warn('[Telephony] shoulder insert:', e.message));
        }

        if (userId) {
          await db.query(
            'UPDATE user_call_status SET last_call_at = NOW(), updated_at = NOW() WHERE user_id = $1',
            [userId]
          ).catch(() => {});
        }
        console.log(`[Telephony] GSM shoulder folded into inbound #${parent.id} (op=#${shoulderOpUserId})`);
        return reply.send({ status: 'ok', folded_into: parent.id });
      }
    }

    // Ищем клиента
    const clientNumber = direction === 'inbound' ? fromNum : toNum;
    // client_number для журнала: только реальный абонент, без служебных плеч.
    // Внешние плечи Mango приходят как sip:bitrix24@...mangosip.ru, наши — как
    // 92.242.61.184 (адрес сервера). Такие значения клиентом не считаем
    // (инцидент 28.10.2026: в журнале вместо номера клиента стоял номер Асгарда).
    //
    // Номер СОТРУДНИКА тоже не клиент (23.11.2026): исходящее плечо
    // «сначала мне» на 79160614809 попало в customers.phone СВЕЗА-ЛЕС →
    // в журнале «клиент СВЕЗА», хотя это мобильный Андросова.
    let ownClientNumber = false;
    try {
      const { isOwnNumber } = require('../services/call-client-link');
      ownClientNumber = await isOwnNumber(db, clientNumber);
    } catch (_) { ownClientNumber = false; }
    const journalClientNumber = (() => {
      if (ownClientNumber) return null;
      const raw = String(clientNumber || '').trim();
      if (!raw) return null;
      if (/mangosip\.ru|bitrix24|^sip:/i.test(raw)) return null;
      if (raw === '92.242.61.184') return null;
      return raw.replace(/[^\d+]/g, '') || null;
    })();
    const normalized = normalizePhone(clientNumber);
    let clientInn = null;
    if (!ownClientNumber) {
      const cust = await db.query(
        'SELECT inn FROM customers WHERE phone LIKE $1 OR phone LIKE $2 LIMIT 1',
        ['%' + (clientNumber || '').slice(-10), '%' + normalized.slice(-10)]
      );
      if (cust.rows.length) clientInn = cust.rows[0].inn;
    }

    // Upsert в call_history (entry_id: raw и numeric/base64 alias)
    let existing = await findCallByEntryId(entryId);
    if (!existing) {
      // Тот же звонок уже создан PBX-контуром (source='pbx') — обновляем его,
      // а не плодим дубль в журнале.
      existing = await findPbxCallByNumbers({ fromNum, toNum, createTime });
    }
    const recFromLog = recordingId || await recordingIdFromLog(entryId);

    let callHistoryId;

    if (existing) {
      callHistoryId = existing.id;
      // D-308: mango_entry_id — varchar, а $14 — integer (call_history.id).
      // Один и тот же параметр стоял и в COALESCE, и в WHERE id=$14, поэтому
      // Postgres не мог вывести тип: 42804 «COALESCE types character varying and
      // integer cannot be matched» (5 раз 16.10.2026, Mango-вебхук events/call).
      // Нужен отдельный параметр $15 — исходный entry_id из вебхука.
      await db.query(
        `UPDATE call_history SET
          mango_entry_id = COALESCE(mango_entry_id, $15::text),
          direction = $1, call_type = $2, from_number = $3, to_number = $4,
          client_number = COALESCE(NULLIF($16, ''), client_number),
          duration = $5, duration_seconds = $5, started_at = $6, ended_at = $7,
          recording_id = COALESCE(NULLIF($8, ''), recording_id),
          user_id = $9, client_inn = $10,
          line_number = $11, disconnect_reason = $12,
          webhook_payload = $13, updated_at = NOW()
        WHERE id = $14`,
        [direction, callType, fromNum, toNum, talkTime, createTime, endTime,
         recFromLog, userId, clientInn, lineNumber, disconnectReason,
         JSON.stringify(event), callHistoryId, entryId || null,
         journalClientNumber || null]
      );
    } else {
      const callIdStr = entryId || ('gen_' + Date.now());
      const res = await db.query(
        `INSERT INTO call_history (
          call_id, mango_entry_id, direction, call_type,
          caller_number, called_number, from_number, to_number, client_number,
          duration, duration_seconds, started_at, ended_at, timestamp,
          recording_id, user_id, client_inn, customer_id,
          line_number, disconnect_reason, status, webhook_payload, created_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$22,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,NOW())
        RETURNING id`,
        [callIdStr, entryId, direction, callType,
         fromNum, toNum, fromNum, toNum,
         talkTime, talkTime, createTime, endTime, createTime,
         recFromLog, userId, clientInn, clientInn,
         lineNumber, disconnectReason, callType === 'missed' ? 'missed' : 'completed',
         JSON.stringify(event), journalClientNumber || null]
      );
      callHistoryId = res.rows[0].id;
    }

    // Metadata-based quality score (до транскрипции)
    if (callType !== 'missed' && talkTime > 0) {
      let metaScore;
      if (talkTime < 15) metaScore = 3;
      else if (talkTime < 30) metaScore = 4;
      else if (talkTime < 60) metaScore = 5;
      else if (talkTime < 180) metaScore = 6;
      else metaScore = 7;
      await db.query(
        'UPDATE call_history SET ai_quality_score = COALESCE(ai_quality_score, $1) WHERE id = $2',
        [metaScore, callHistoryId]
      ).catch(() => {});
    }

    // Удаляем из active_calls
    if (event.call_id) {
      const aliases = entryIdAliases(entryId);
      if (aliases.length) {
        await db.query('DELETE FROM active_calls WHERE mango_entry_id = ANY($1::text[])', [aliases]).catch(() => {});
      } else {
        await db.query('DELETE FROM active_calls WHERE mango_entry_id = $1', [entryId]).catch(() => {});
      }
    }

    if (recFromLog && callType !== 'missed' && talkTime > 0) {
      enqueueCallProcess(callHistoryId);
    }

    // Обработка пропущенных
    if (callType === 'missed') {
      const p = getPipeline();
      if (p) {
        setImmediate(() => p.handleMissedCall(callHistoryId).catch(e =>
          console.error('[Telephony] Missed call handling error:', e.message)
        ));
      }
    }

    // DaData enrichment
    const clientNum = direction === "inbound" ? fromNum : toNum;
    if (clientNum) {
      setImmediate(() => enrichPhoneData(clientNum, callHistoryId).catch(e =>
        console.error("[Telephony] DaData enrichment error:", e.message)
      ));
    }

    // Обновляем last_call_at пользователя
    if (userId) {
      await db.query('UPDATE user_call_status SET last_call_at = NOW(), updated_at = NOW() WHERE user_id = $1', [userId]).catch(() => {});
    }

    return reply.send({ status: 'ok' });
  });

  // --- events/recording ---
  fastify.post('/webhook/events/recording', {
    config: { rawBody: true }
  }, async (request, reply) => {
    if (!checkWebhookRate(request.ip)) {
      return reply.code(429).send({ error: 'Too many requests' });
    }
    if (!verifyMangoSignature(request, reply)) return;

    const event = typeof request.body.json === "string" ? JSON.parse(request.body.json) : request.body.json;
    await logEvent('recording', event);

    const recordingId = firstRecordingId(event.recording_id);
    if (recordingId && isRecordingComplete(event)) {
      let call = event.entry_id ? await findCallByEntryId(event.entry_id) : null;
      if (!call) {
        const byRec = await db.query(
          'SELECT id, recording_id FROM call_history WHERE recording_id = $1 ORDER BY id DESC LIMIT 1',
          [recordingId]
        );
        call = byRec.rows[0] || null;
      }
      if (call) {
        await attachRecordingId(call.id, recordingId);
        enqueueCallProcess(call.id);
      } else {
        console.info('[Telephony] recording webhook before summary, entry_id=' + (event.entry_id || ''));
      }
    }

    return reply.send({ status: 'ok' });
  });

  // --- SMS delivery status (shared handler) ---
  // Canonical: /webhook/events/sms
  // Alias:    /webhook/result/sms  — Mango Office often posts here (was 404 in nginx logs)
  //
  // Поля (по докам Mango «3.1.3 Уведомление о результате отправки SMS»):
  //   command_id, timestamp, reason  <-- КЛЮЧЕВОЕ. Раньше парсились только
  //   sms_status/status/delivery_status/state, которых Mango НЕ шлёт, поэтому
  //   статус доставки не записывался никогда (в логах вечное «matched=0»).
  //   reason — числовой код результата:
  //     1000/0        — доставлено;
  //     43xx          — ошибка доставки (4300 не отправлено, 4301 устарело,
  //                     4391 утеряно, 4392 отклонено, 4393 отменено);
  //     313x          — ошибки номера/оператора (3131 не поддержан провайдером,
  //                     3132 номер не поддержан оператором, 3134/3135 и т.п.).
  async function handleSmsDeliveryWebhook(request, reply) {
    if (!checkWebhookRate(request.ip)) {
      return reply.code(429).send({ error: 'Too many requests' });
    }
    if (!verifyMangoSignature(request, reply)) return;

    const event = typeof request.body?.json === 'string'
      ? JSON.parse(request.body.json)
      : (request.body?.json || request.body || {});
    await logEvent('sms', event);

    try {
      const commandId = event.command_id || event.message_id || null;
      const hasDeliveryField = event.reason != null || event.sms_status != null ||
        event.delivery_status != null || event.state != null || event.status != null;
      const rawStatus = event.reason ?? event.sms_status ?? event.delivery_status ?? event.state ?? event.status ?? null;
      const statusStr = rawStatus != null ? String(rawStatus).toLowerCase() : null;

      // Mango request/result code 1000 means the command was accepted, not delivered.
      // Only a delivery callback (reason/status) can move an SMS to "delivered".
      let normalized = 'unknown';
      if (statusStr) {
        const num = Number(statusStr);
        if (Number.isFinite(num)) {
          if (num === 1000 || num === 0) normalized = 'delivered';
          else if (num === 4300 || num === 4391 || num === 4392 || num === 4393) normalized = 'not_delivered';
          else if (num === 4301) normalized = 'expired';
          else if (num >= 3100 && num < 3200) normalized = 'rejected';
          else normalized = 'error_' + num;
        } else if (['delivered', 'read', 'success', 'ok'].includes(statusStr)) normalized = 'delivered';
        else if (['not_delivered', 'failed', 'fail', 'undelivered'].includes(statusStr)) normalized = 'not_delivered';
        else if (['expired', 'timeout'].includes(statusStr)) normalized = 'expired';
        else if (['rejected', 'blocked', 'denied'].includes(statusStr)) normalized = 'rejected';
        else if (['sent', 'accepted', 'queued'].includes(statusStr)) normalized = 'sent';
        else normalized = statusStr.slice(0, 32);
      } else if (event.result != null) {
        const resultStr = String(event.result).trim().toLowerCase();
        normalized = ['1000', '0', 'ok', 'accepted'].includes(resultStr) ? 'accepted' : 'rejected';
      }

      if (commandId) {
        const { rowCount } = await db.query(
          `UPDATE field_sms_log
             SET delivery_status = $1::text,
                 delivered_at = CASE WHEN $1::text = 'delivered' THEN NOW() ELSE delivered_at END,
                 delivery_payload = $2
           WHERE command_id::text = $3::text`,
          [normalized, JSON.stringify({ command_id: String(commandId), status: normalized, has_delivery_field: hasDeliveryField }) , String(commandId)]
        );
        const loginStatus = normalized === 'delivered'
          ? 'delivered'
          : (['sent', 'accepted'].includes(normalized) ? 'accepted'
            : (normalized === 'unknown' ? null : 'failed'));
        if (loginStatus) {
          await db.query(
            `UPDATE huginn_login_codes
                SET delivery_status = CASE
                      WHEN delivery_status = 'delivered' THEN 'delivered'
                      WHEN delivery_status = 'failed' THEN 'failed'
                      WHEN $1 = 'delivered' THEN 'delivered'
                      WHEN $1 = 'failed' THEN 'failed'
                      ELSE 'accepted'
                    END,
                    delivery_error = CASE WHEN $1 = 'failed' THEN 'sms_delivery_failed' ELSE delivery_error END,
                    delivery_updated_at = NOW(),
                    used = CASE WHEN $1 = 'failed' THEN true ELSE used END
              WHERE kind = 'sms'
                AND delivery_channel = 'sms'
                AND provider_message_id = $2`,
            [loginStatus, String(commandId)]
          );
        }
        fastify.log.info(`[telephony] SMS status processed: status=${normalized} matched=${rowCount}`);
      } else {
        fastify.log.warn('[telephony] SMS webhook ignored: missing command id');
      }
    } catch (e) {
      fastify.log.error(`[telephony] SMS webhook error: ${e.message}`);
    }

    return reply.send({ status: 'ok' });
  }

  fastify.post('/webhook/events/sms', { config: { rawBody: true } }, handleSmsDeliveryWebhook);
  // Alias for Mango "result/sms" URL (do not remove — prod traffic hits this path)
  fastify.post('/webhook/result/sms', { config: { rawBody: true } }, handleSmsDeliveryWebhook);

  // --- events/dtmf ---
  fastify.post('/webhook/events/dtmf', {
    config: { rawBody: true }
  }, async (request, reply) => {
    if (!checkWebhookRate(request.ip)) {
      return reply.code(429).send({ error: 'Too many requests' });
    }
    if (!verifyMangoSignature(request, reply)) return;
    const event = typeof request.body.json === "string" ? JSON.parse(request.body.json) : request.body.json;
    await logEvent('dtmf', event);
    return reply.send({ status: 'ok' });
  });

  // --- result/stat (Mango sends this for call statistics — acknowledge silently) ---
  fastify.post('/webhook/result/stat', async (request, reply) => {
    return reply.send({ status: 'ok' });
  });

  // --- ping ---
  fastify.post('/webhook/ping', async (request, reply) => {
    if (!checkWebhookRate(request.ip)) {
      return reply.code(429).send({ error: 'Too many requests' });
    }
    return reply.send({ status: 'ok' });
  });

  // ========================================
  //  PROTECTED API ENDPOINTS
  // ========================================

  // --- DIAGNOSTIC: test endpoint ---
  fastify.get('/ping', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return reply.send({ ok: true, ts: Date.now(), user: request.user.id });
  });

  // --- Журнал звонков ---
  fastify.get('/calls', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const {
      date_from, date_to,
      direction, call_type, user_id: filterUserId,
      client_inn, has_transcript, is_target, search, sort = 'created_at', order = 'desc'
    } = request.query;

    const page = Math.max(1, parseInt(request.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(request.query.limit) || 20));
    const offset = (page - 1) * limit;
    const params = [];
    const conditions = [];
    let paramIdx = 1;

    // Менеджеры видят только свои звонки; руководство, РП и старшие РП — все.
    if (String(request.query.scope) === 'mine') {
      // «Свои» = где я инициатор ИЛИ где я ответил (legs/answered_by).
      conditions.push(`(ch.user_id = $${paramIdx} OR ch.answered_by = $${paramIdx})`);
      params.push(user.id);
      paramIdx++;
    } else if (!canViewAllCalls(user)) {
      conditions.push(`ch.user_id = $${paramIdx++}`);
      params.push(user.id);
    }

    // Скрываем «сироты» — служебные плечи Mango без нашей записи и транскрипта
    // (перевод через транк порождает отдельные строки-плечи, incident 11.10.2026).
    // НЕ трогаем: пропущенные, строки с записью/транскриптом, инициированные в CRM.
    conditions.push(`(
      ch.call_type = 'missed'
      OR COALESCE(ch.recording_url, '') <> ''
      OR COALESCE(ch.record_path, '') <> ''
      OR ch.transcript_status IN ('done', 'processing', 'pending')
      OR COALESCE(ch.pbx_uid, '') <> ''
    )`);

    // ОДНА КАРТОЧКА НА КЛИЕНТА (инцидент 28.10.2026): строка, привязанная к
    // головному звонку через parent_call_id, — это плечо/перевод, а не отдельный
    // звонок. В списке её не показываем (иначе «14:45 03:29» и перевод «02:47»
    // выглядели двумя исходящими на номер Асгарда). В карточке звонка перевод
    // по-прежнему виден — он берётся из pbx_call_legs.
    conditions.push('ch.parent_call_id IS NULL');

    // СИРОТСКИЕ GSM-ПЛЕЧИ (исправлено 22.11.2026).
    //
    // Было: прятали ВСЕ исходящие, у которых from_number — наш IP/транк.
    // Под это правило попадали и нормальные исходящие, когда сотрудник
    // звонил со своего мобильного: плечо входящего на телефон + плечо
    // клиенту, оба с from_number = 92.242.61.184. В журнале их не было —
    // жалоба «позвонил 20 минут назад, звонка не вижу» (звонок #3355).
    // За всё время правило спрятало 1491 звонок, из них десятки с записью
    // и расшифровкой.
    //
    // Теперь прячем ТОЛЬКО настоящих сирот: без записи, без расшифровки,
    // без pbx_uid и без длительности. Если у звонка есть хоть один признак
    // реального разговора — он в журнале.
    conditions.push(`NOT (
      COALESCE(ch.direction, ch.call_type) = 'outbound'
      AND (ch.from_number = '92.242.61.184' OR ch.from_number ~* 'mangosip\\.ru|bitrix24|^sip:')
      AND COALESCE(ch.recording_url, '') = ''
      AND COALESCE(ch.record_path, '') = ''
      AND COALESCE(ch.transcript_status, 'none') = 'none'
      AND COALESCE(ch.pbx_uid, '') = ''
      AND COALESCE(ch.duration_seconds, 0) = 0
    )`);

    // ПЛЕЧО «СНАЧАЛА ПОЗВОНИТЬ МНЕ» (23.11.2026): исходящий на СВОЙ же
    // мобильный (to_number = users.phone инициатора). Это не клиентский
    // звонок — в журнале был «СВЕЗА-ЛЕС» из-за чужого customers.phone.
    conditions.push(`NOT (
      COALESCE(ch.direction, ch.call_type) = 'outbound'
      AND ch.user_id IS NOT NULL
      AND right(regexp_replace(COALESCE(ch.to_number, ''), '\\D', '', 'g'), 10)
          = (
            SELECT right(regexp_replace(COALESCE(u.phone, ''), '\\D', '', 'g'), 10)
              FROM users u WHERE u.id = ch.user_id
          )
      AND (
        COALESCE(ch.client_number, '') = ''
        OR right(regexp_replace(ch.client_number, '\\D', '', 'g'), 10)
             = right(regexp_replace(COALESCE(ch.to_number, ''), '\\D', '', 'g'), 10)
      )
    )`);

    if (date_from) { conditions.push(`ch.created_at >= $${paramIdx++}`); params.push(date_from); }
    if (date_to) { conditions.push(`ch.created_at <= $${paramIdx++}`); params.push(date_to + 'T23:59:59'); }
    if (direction) { conditions.push(`ch.direction = $${paramIdx++}`); params.push(direction); }
    if (call_type) { conditions.push(`ch.call_type = $${paramIdx++}`); params.push(call_type); }
    if (filterUserId) { conditions.push(`ch.user_id = $${paramIdx++}`); params.push(parseInt(filterUserId)); }
    if (client_inn) { conditions.push(`ch.client_inn = $${paramIdx++}`); params.push(client_inn); }
    if (has_transcript === 'true') { conditions.push("ch.transcript_status = 'done'"); }
    if (is_target === 'true') { conditions.push('ch.ai_is_target = true'); }
    if (is_target === 'false') { conditions.push('(ch.ai_is_target = false OR ch.ai_is_target IS NULL)'); }
    if (search) {
      conditions.push(`(ch.from_number ILIKE $${paramIdx} OR ch.to_number ILIKE $${paramIdx} OR ch.caller_number ILIKE $${paramIdx} OR c.name ILIKE $${paramIdx} OR c.contact_person ILIKE $${paramIdx})`);
      params.push('%' + search + '%');
      paramIdx++;
    }

    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const allowedSort = ['created_at', 'duration_seconds', 'call_type'];
    const sortCol = allowedSort.includes(sort) ? sort : 'created_at';
    const sortOrder = order === 'asc' ? 'ASC' : 'DESC';

    const countRes = await db.query(
      `SELECT COUNT(*) FROM call_history ch LEFT JOIN customers c ON c.inn = ch.client_inn ${where}`,
      params
    );
    const total = parseInt(countRes.rows[0].count);

    const rows = await db.query(
      `SELECT ch.*, c.name as client_name, c.contact_person as client_contact,
              u.name as manager_name,
              -- Сотрудник = кто наш: answered_by (кто снял/позвонил), не user_id
              -- как dial-target на исходящих (#3370: в журнале был Путков-клиент).
              -- Карточка уже так (talker); список догоняем 23.11.2026.
              COALESCE(ch.answered_by, ch.user_id) AS operator_id,
              pt.id AS pre_tender_ref, pt.status AS pre_tender_status,
              pt.assigned_to AS pre_tender_assigned_to,
              pa.name AS pre_tender_assignee_name,
              t.id AS task_ref, t.status AS task_status,
              COALESCE(t.assignee_id, t.creator_id) AS task_assignee_id,
              ta.name AS task_assignee_name,
              -- КОМУ ПЕРЕВЕЛИ (19.11.2026). Жалоба: «в журнале Андросов, а
              -- разговаривал Морозов». answered_by — тот, кто ПЕРВЫМ снял
              -- трубку; при переводе разговор продолжал другой сотрудник,
              -- и в журнале должен быть он.
              tr.user_id AS transfer_to_id,
              tr.name AS transfer_to_name,
              tr.target_type AS transfer_to_mode
       FROM call_history ch
       LEFT JOIN customers c ON c.inn = ch.client_inn
       LEFT JOIN users u ON u.id = COALESCE(ch.answered_by, ch.user_id)
       LEFT JOIN pre_tender_requests pt ON pt.id = ch.pre_tender_id
       LEFT JOIN users pa ON pa.id = pt.assigned_to
       LEFT JOIN tasks t ON t.id = ch.task_id
       LEFT JOIN users ta ON ta.id = COALESCE(t.assignee_id, t.creator_id)
       -- КОМУ ПЕРЕВЕЛИ (19.11.2026). Жалоба: «в журнале Андросов, а
       -- разговаривал Морозов». answered_by — тот, кто ПЕРВЫМ снял трубку.
       --
       -- Состоявшийся перевод (03.12.2026): только answered, либо legacy
       -- bridged с доказательством ответа. 'trying'/'timeout' в журнале
       -- как «говорил Хосе» не показываем (инцидент 09:11 — не взял).
       LEFT JOIN LATERAL (
         SELECT l.user_id, uu.name, l.target_type
           FROM pbx_call_legs l
           LEFT JOIN users uu ON uu.id = l.user_id
          WHERE (l.call_id = ch.call_id OR l.call_id = ch.pbx_uid OR l.call_id = 'pbx_' || ch.pbx_uid)
            AND l.role IN ('transfer_blind', 'transfer_consult')
            AND l.user_id IS NOT NULL
            AND (
              l.outcome = 'answered'
              OR (
                l.outcome = 'bridged'
                AND (
                  COALESCE((l.meta->>'entry_result')::int, 0) = 1
                  OR COALESCE(l.talk_ms, 0) > 0
                  OR COALESCE(l.meta->>'dial_status', '') = 'ANSWER'
                )
              )
            )
          ORDER BY l.started_at DESC, l.leg_seq DESC
          LIMIT 1
       ) tr ON TRUE
       ${where}
       ORDER BY ch.${sortCol} ${sortOrder}
       LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      [...params, limit, offset]
    );

    return reply.send({
      items: await enrichCallRows(db, rows.rows.map(r => ({
        ...r,
        transcript: undefined, // Не отправляем полный транскрипт в списке
        webhook_payload: undefined,
        transcript_preview: r.transcript ? r.transcript.slice(0, 150) + '...' : null
      }))),
      total,
      page,
      limit,
      pages: Math.ceil(total / limit)
    });
  });

  // --- Детали звонка ---
  fastify.get('/calls/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const id = parseInt(request.params.id);
    if (!id || id < 1 || isNaN(id)) return reply.code(400).send({ error: 'Invalid call ID' });
    const accessRow = await loadCallForAccess(db, id);
    if (!accessRow) return reply.code(404).send({ error: 'Call not found' });
    if (!(await canViewCall(db, request.user, accessRow))) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const res = await db.query(
      `SELECT ch.*, c.name as client_name, c.contact_person as client_contact,
        c.phone as client_phone, c.email as client_email,
        u.name as manager_name,
        -- КТО ВЁЛ РАЗГОВОР — отдельно от «кому звонили» (23.11.2026).
        -- Инцидент #3355: Андросов звонил Дарье из браузера. user_id = 4700
        -- (Дарья — вызываемая сторона), answered_by = 3474 (Андросов — кто
        -- звонил). COALESCE брал user_id первым, и в субтитрах говорил
        -- «Дарья» с обеих сторон, а в строке «Менеджер» стояла Дарья.
        talker.name AS talker_name,
        COALESCE(pt.work_title, t.tender_title) as lead_title,
        COALESCE(pt.status, t.status) as lead_status,
        pt.id AS pre_tender_id_joined
       FROM call_history ch
       LEFT JOIN customers c ON c.inn = ch.client_inn
       -- ВАЖНО (19.11.2026): было ch.user_id, а у звонков, принятых на
       -- мобильный, user_id пуст и заполнен только answered_by. Из-за этого
       -- карточка показывала «Менеджер: Сотрудник #3474» вместо ФИО.
       LEFT JOIN users u ON u.id = COALESCE(ch.user_id, ch.answered_by)
       -- Второй join: кто реально говорил (23.11.2026).
       --
       -- Инцидент #3355: Андросов звонил Дарье из браузера. user_id = 4700
       -- (Дарья — вызываемая сторона), answered_by = 3474 (Андросов). Для
       -- ИСХОДЯЩЕГО ведущий — answered_by.
       --
       -- Инцидент #3173: Андросов звонил Ивановой на рабочую линию, она
       -- переводила на Морозова. Здесь direction='inbound' (звонок пришёл на
       -- нашу линию), user_id = 3475 (Морозов — кому перевели), answered_by =
       -- 3461 (Иванова — кто отвечал). Ведущий — answered_by.
       --
       -- Вывод: приоритет ВСЕГДА answered_by, если он заполнен; user_id —
       -- только запасной вариант (бывает, что вебхук дал одного, а ответа
       -- не было). Раньше стоял COALESCE(user_id, answered_by), и user_id
       -- перебивал реального собеседника.
       LEFT JOIN users talker ON talker.id = COALESCE(ch.answered_by, ch.user_id)
       LEFT JOIN tenders t ON t.id = ch.lead_id
       LEFT JOIN pre_tender_requests pt ON pt.id = ch.pre_tender_id
       WHERE ch.id = $1`,
      [id]
    );

    if (!res.rows.length) {
      return reply.code(404).send({ error: 'Call not found' });
    }

    const call = res.rows[0];
    delete call.webhook_payload; // Не отдаём сырые данные клиенту

    // Другие звонки клиента по той же заявке маркетплейса (история обращений).
    // Один клиент может звонить несколько раз — РП должен видеть все контакты.
    try {
      if (call.pre_tender_id) {
        const sib = await db.query(
          `SELECT ch.id, ch.call_type, ch.direction, ch.duration_seconds,
                  ch.started_at, ch.created_at,
                  COALESCE(ch.ai_summary, ch.transcript) AS summary,
                  ch.ai_lead_data,
                  u.name AS employee_name
             FROM call_history ch
             LEFT JOIN users u ON u.id = COALESCE(ch.user_id, ch.answered_by)
            WHERE ch.pre_tender_id = $1
              AND ch.id <> $2
              AND ch.parent_call_id IS NULL
            ORDER BY ch.created_at ASC
            LIMIT 50`,
          [call.pre_tender_id, call.id]
        );
        call.sibling_calls = sib.rows || [];
      } else {
        call.sibling_calls = [];
      }
    } catch (_) { call.sibling_calls = []; }

    // СВОДКА ПО ОБРАЩЕНИЮ (12.11.2026): вся история звонков по заявке одной
    // лентой — «когда → что было → чем закончилось». Раньше в карточке был
    // только резюме текущего звонка, и контекст прошлых разговоров терялся.
    try {
      if (call.pre_tender_id) {
        const all = await db.query(
          `SELECT ch.id, ch.started_at, ch.created_at, ch.duration_seconds,
                  COALESCE(ch.ai_summary, ch.transcript) AS summary,
                  ch.ai_lead_data, ch.ai_sentiment, ch.ai_quality_score,
                  u.name AS employee_name
             FROM call_history ch
             LEFT JOIN users u ON u.id = COALESCE(ch.user_id, ch.answered_by)
            WHERE ch.pre_tender_id = $1
            ORDER BY COALESCE(ch.started_at, ch.created_at) ASC
            LIMIT 50`,
          [call.pre_tender_id]
        );
        const items = (all.rows || []).map((r) => {
          let ld = {};
          try { ld = typeof r.ai_lead_data === 'string' ? JSON.parse(r.ai_lead_data) : (r.ai_lead_data || {}); } catch (_) { ld = {}; }
          return {
            id: r.id,
            at: r.started_at || r.created_at,
            duration_seconds: r.duration_seconds,
            employee: r.employee_name || null,
            summary: r.summary || null,
            sentiment: r.ai_sentiment || null,
            quality: r.ai_quality_score != null ? r.ai_quality_score : (ld.quality_score != null ? ld.quality_score : null),
            next_steps: Array.isArray(ld.next_steps) ? ld.next_steps : [],
            object: ld.object_description || (ld.object && ld.object.name) || null,
            location: ld.location || null,
          };
        });
        // Дедуп одинаковых резюме (плечи/повторы транскрипта) — в ленте это шум.
        const seen = new Set();
        const uniq = [];
        for (const it of items) {
          const key = String(it.summary || '').slice(0, 120).toLowerCase();
          if (it.summary && seen.has(key)) continue;
          if (it.summary) seen.add(key);
          uniq.push(it);
        }
        call.history_timeline = uniq;
        call.history_count = uniq.length;
        const first = uniq[0] || null;
        const last = uniq[uniq.length - 1] || null;
        call.history_span = first && last && first.at && last.at
          ? {
              from: first.at,
              to: last.at,
              days: Math.max(0, Math.round((new Date(last.at) - new Date(first.at)) / 86400000)),
            }
          : null;
      } else {
        call.history_timeline = [];
        call.history_count = 0;
      }
    } catch (e) {
      console.warn('[Telephony] history timeline:', e.message);
      call.history_timeline = [];
      call.history_count = 0;
    }

    // Идентификация СТОРОН по данным звонка (не по индексу спикера):
    // клиент — по номеру (входящий: from_number, исходящий: to_number),
    // оператор — user_id/answered_by. Имена нужны субтитрам для подписей.
    try {
      const enriched = await enrichCallRows(db, [call]);
      const e = enriched[0] || call;
      call.caller_name = e.caller_name || null;
      call.caller_company = e.caller_company || null;
      call.caller_type = e.caller_type || null;
    } catch (_) { /* идентификация не критична для карточки */ }

    // ВЕДУЩИЙ РАЗГОВОРА (23.11.2026). В ИСХОДЯЩЕМ звонке «менеджер» — тот, кто
    // звонил (answered_by), а не абонент, которому звонили (user_id).
    // Инцидент #3355: Андросов звонил Дарье из браузера; в субтитрах говорила
    // «Дарья» с обеих сторон, хотя реплики оператора — Андросова.
    if (call.talker_name) call.manager_name = call.talker_name;

    // Переводы звонка (кто/на кого/когда) — для третьего спикера в субтитрах.
    // Источник: pbx_call_legs с role transfer_* (пишется в /call/transfer).
    //
    // ВАЖНО (инцидент 28.10.2026): получатель перевода лежит в meta->>'to'
    // (внутренний id сотрудника, например 3460), а l.user_id — ИНИЦИАТОР
    // (кто переводил). Раньше карточка показывала инициатора как получателя:
    // «перевод на Хосе» выглядел переводом на самого оператора.
    try {
      const tr = await db.query(
        `SELECT l.started_at, l.meta->>'to' AS to_target,
                l.meta->>'target_mode' AS target_mode,
                l.meta->>'from_user_id' AS meta_from_id,
                l.user_id AS to_user_id,
                l.outcome AS leg_outcome,
                tu.name AS to_name,
                fu.name AS from_name
           FROM pbx_call_legs l
           LEFT JOIN users tu ON tu.id = l.user_id
           LEFT JOIN users fu
                  ON fu.id = CASE
                       WHEN (l.meta->>'from_user_id') ~ '^[0-9]{1,10}$'
                            AND (l.meta->>'from_user_id')::bigint <= 2147483647
                       THEN (l.meta->>'from_user_id')::int
                     END
          WHERE l.role IN ('transfer_blind','transfer_consult')
            AND (l.call_id = $1
                 OR l.call_id = ('pbx_' || COALESCE($2,''))
                 OR l.call_id = COALESCE($2,''))
          ORDER BY l.started_at ASC`,
        [call.call_id || '', call.pbx_uid || '']
      );
      call.transfers = tr.rows.map((r) => ({
        at: r.started_at,
        from_user_id: r.meta_from_id ? parseInt(r.meta_from_id, 10) : null,
        from_name: r.from_name || null,
        // user_id плеча = КОМУ перевели (после исправления 19.11.2026).
        to_user_id: r.to_user_id || null,
        to_name: r.to_name || null,
        to_target: r.to_target || null,
        target_mode: r.target_mode || null,
        // Результат перевода: разговор состоялся или цель не взяла трубку.
        // Без него карточка утверждала, что сотрудник говорил с клиентом,
        // хотя на #3334 CDR показал NO ANSWER.
        outcome: r.leg_outcome || 'bridged',
      }));
    } catch (_) { call.transfers = []; }

    return reply.send(call);
  });

  // --- Аудиозапись ---
  fastify.get('/calls/:id/record', {
    preHandler: [
      async (request, reply) => {
        if (!request.headers.authorization && request.query.token) {
          request.headers.authorization = 'Bearer ' + request.query.token;
        }
      },
      fastify.authenticate
    ]
  }, async (request, reply) => {
    const { id } = request.params;
    const accessRow = await loadCallForAccess(db, id);
    if (!accessRow) return reply.code(404).send({ error: 'Call not found' });
    if (!(await canViewCall(db, request.user, accessRow))) {
      return reply.code(403).send({ error: 'Forbidden' });
    }

    const call = accessRow;

    // Если файл есть локально — только внутри whitelist-корня (D-252a LFI)
    const safePath = resolveSafeRecordPath(call.record_path);
    if (safePath) {
      const fs = require('fs');
      if (fs.existsSync(safePath)) {
        const stat = fs.statSync(safePath);
        const ext = safePath.split('.').pop();
        // Запись звонка: расширение берём от ИМЕНИ ФАЙЛА, а не от доверенного серверного поля,
        // поэтому тип обязан проходить политику (D-223/D-224). Аудио-типы заданы ЛИТЕРАЛАМИ
        // (доказуемо), всё прочее — через safeContentType (исполняемое → octet-stream).
        const { safeContentType } = require('../lib/upload-ext');
        const e = String(ext).toLowerCase();
        const mimeType = e === 'wav' ? 'audio/wav'
          : e === 'ogg' ? 'audio/ogg'
            : e === 'mp3' ? 'audio/mpeg'
              : e === 'm4a' ? 'audio/mp4'
                : e === 'aac' ? 'audio/aac'
                  : e === 'opus' ? 'audio/opus'
                    : e === 'webm' ? 'audio/webm'
                      : safeContentType('.' + e, null);
        reply.header('X-Content-Type-Options', 'nosniff');

        // Поддержка Range requests для seek
        const range = request.headers.range;
        if (range) {
          const parts = range.replace(/bytes=/, '').split('-');
          const start = parseInt(parts[0], 10);
          const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
          const chunkSize = end - start + 1;

          reply.code(206).headers({
            'Content-Range': `bytes ${start}-${end}/${stat.size}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': chunkSize,
            'Content-Type': mimeType
          });
          return reply.send(fs.createReadStream(safePath, { start, end }));
        }

        reply.headers({
          'Content-Type': mimeType,
          'Content-Length': stat.size,
          'Accept-Ranges': 'bytes',
          'Content-Disposition': `inline; filename="call_${id}.${ext}"`
        });
        return reply.send(fs.createReadStream(safePath));
      }
    }

    // Если нет локально — проксируем из Mango
    if (call.recording_id && mango.isConfigured()) {
      try {
        const linkRes = await mango.getRecordingLink(call.recording_id, 600);
        if (linkRes.recording) {
          return reply.redirect(302, linkRes.recording);
        }
      } catch (e) {
        console.error('[Telephony] Recording proxy error:', e.message);
      }
    }

    reply.code(404).send({ error: 'Recording not available' });
  });

  // --- Перезапуск транскрибации ---
  fastify.post('/calls/:id/transcribe', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const callId = parseInt(request.params.id);
    if (!callId || callId < 1) return reply.code(400).send({ error: 'Invalid call ID' });
    const access = await assertCallAccess(request, reply, callId);
    if (!access) return;
    const call = (await db.query('SELECT id,record_path,recording_id FROM call_history WHERE id=$1', [callId])).rows[0];
    if (!call) return reply.code(404).send({ error: 'Call not found' });
    const { getSpeechKitService } = require('../services/speechkit');
    // D-588: основной STT — RouterAI (SpeechKit-ключ 401); проверяем, что
    // настроен ХОТЯ БЫ ОДИН провайдер, иначе отдаём 503 даже при живом RouterAI.
    let routeraiStt = false;
    try { routeraiStt = await require('../services/transcribe-routerai').isConfiguredAsync(); } catch (_) {}
    if (!getSpeechKitService().isConfigured() && !routeraiStt) return reply.code(503).send({ error: 'Транскрибация недоступна — настройте API ключ' });
    if (!call.record_path && !call.recording_id) return reply.code(400).send({ error: 'Нет записи для транскрибации' });
    await db.query("UPDATE call_history SET transcript_status='none',transcript=NULL,transcript_segments=NULL,updated_at=NOW() WHERE id=$1", [callId]);
    const p = getPipeline();
    if (p) setImmediate(() => p.processCall(callId).catch(e => console.error('[Telephony] Transcribe err:',e.message)));
    return reply.send({ status: 'queued', message: 'Транскрибация запущена' });
  });

  // --- Перезапуск ИИ-анализа ---
  fastify.post('/calls/:id/analyze', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const callId = parseInt(request.params.id);
    if (!callId || callId < 1) return reply.code(400).send({ error: 'Invalid call ID' });
    const access = await assertCallAccess(request, reply, callId);
    if (!access) return;
    const call = (await db.query('SELECT id,transcript,transcript_status FROM call_history WHERE id=$1', [callId])).rows[0];
    if (!call) return reply.code(404).send({ error: 'Call not found' });
    if (call.transcript_status !== 'done') return reply.code(400).send({ error: 'Транскрипт не готов' });
    const tr = String(call.transcript || '').trim();
    if (!tr) {
      return reply.code(400).send({
        error: 'В записи нет распознанной речи. Повторите расшифровку или проверьте запись — анализ не из чего строить'
      });
    }
    // Сброс ai_attempts обязателен: иначе после error_final первая же json_parse
    // сразу снова ставит error_final и jobQueue не ретраит (err.retryable=false).
    await db.query(
      `UPDATE call_history SET
         ai_summary=NULL, ai_is_target=NULL, ai_lead_data=NULL, ai_sentiment=NULL,
         ai_quality_score=NULL,
         ai_analysis_status='pending', ai_last_error=NULL, ai_last_error_at=NULL,
         ai_attempts=0,
         updated_at=NOW()
       WHERE id=$1`,
      [callId]
    );
    const p = getPipeline();
    if (p) setImmediate(() => p.processCall(callId).catch(e => console.error('[Telephony] Analyze err:',e.message)));
    return reply.send({ status: 'queued', message: 'ИИ-анализ запущен' });
  });

  // --- Создать заявку из звонка ---
  fastify.post('/calls/:id/create-lead', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { id } = request.params;
    const access = await assertCallAccess(request, reply, id);
    if (!access) return;
    const call = (await db.query('SELECT * FROM call_history WHERE id = $1', [id])).rows[0];
    if (!call) return reply.code(404).send({ error: 'Call not found' });
    if (call.pre_tender_id) {
      return reply.code(400).send({ error: 'Lead already exists', pre_tender_id: call.pre_tender_id, lead_id: call.pre_tender_id });
    }
    if (call.lead_id) return reply.code(400).send({ error: 'Lead already exists', lead_id: call.lead_id });

    const analysis = call.ai_lead_data ? (typeof call.ai_lead_data === 'string' ? JSON.parse(call.ai_lead_data) : call.ai_lead_data) : {};
    const overrides = request.body || {};

    // Мержим ИИ-данные с пользовательскими правками; ручная кнопка всегда lead
    const merged = { ...analysis, ...overrides };
    merged.is_target = true;
    merged.outcome_kind = 'lead';

    const p = getPipeline();
    if (p) {
      const ptId = await p.analyzer.createDraftLead(merged, parseInt(id), request.user.id);
      if (ptId) {
        return reply.send({ pre_tender_id: ptId, lead_id: ptId, task_id: call.task_id || null });
      }
    }
    reply.code(500).send({ error: 'Failed to create lead' });
  });

  // E-2: добавить/обновить заметку к звонку. Используется CallDetailModal.
  fastify.post('/calls/:id/note', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { id } = request.params;
    const access = await assertCallAccess(request, reply, id);
    if (!access) return;
    const { note } = request.body || {};
    if (note != null && typeof note !== 'string') {
      return reply.code(400).send({ error: 'note должен быть строкой или null' });
    }
    const r = await db.query(
      'UPDATE call_history SET note = $1 WHERE id = $2 RETURNING id, note',
      [note || null, id]
    );
    if (!r.rows[0]) return reply.code(404).send({ error: 'Call not found' });
    return { ok: true, call: r.rows[0] };
  });

  // E-2: установить/снять тег звонка (rating, mark, etc.)
  fastify.post('/calls/:id/tag', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { id } = request.params;
    const access = await assertCallAccess(request, reply, id);
    if (!access) return;
    const { tag } = request.body || {};
    if (tag != null && (typeof tag !== 'string' || tag.length > 50)) {
      return reply.code(400).send({ error: 'tag — строка ≤ 50 символов или null' });
    }
    const r = await db.query(
      'UPDATE call_history SET tag = $1 WHERE id = $2 RETURNING id, tag',
      [tag || null, id]
    );
    if (!r.rows[0]) return reply.code(404).send({ error: 'Call not found' });
    return { ok: true, call: r.rows[0] };
  });

  // --- Исходящий звонок (Click-to-Call) ---
  fastify.post('/call/start', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!mango.isConfigured()) {
      return reply.code(503).send({ success: false, error: 'Телефония не настроена. Обратитесь к администратору.' });
    }

    const { to_number, line_number } = request.body || {};
    if (!to_number) {
      return reply.code(400).send({ success: false, error: 'Не указан номер для звонка' });
    }

    const cleanNumber = normalizePhone(to_number);
    if (!cleanNumber || cleanNumber.replace(/[^\d]/g, '').length < 6) {
      return reply.code(400).send({ success: false, error: 'Некорректный номер телефона' });
    }

    const ucs = await db.query('SELECT mango_extension, fallback_mobile FROM user_call_status WHERE user_id = $1', [request.user.id]);
    const userExt = ucs.rows.length ? ucs.rows[0].mango_extension : null;
    // D-252f: нельзя подменить from_extension чужим внутренним номером
    const ext = userExt;

    if (!ext) {
      return reply.code(400).send({ success: false, error: 'У вас не настроен внутренний номер (extension) в Mango Office. Обратитесь к администратору.' });
    }

    const commandId = 'crm_cb_' + request.user.id + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);

    let clientInn = null;
    let clientName = null;
    try {
      const normalized = normalizePhone(cleanNumber);
      const digits = normalized.replace(/[^\d]/g, '').slice(-10);
      if (digits.length >= 6) {
        const cust = await db.query('SELECT inn, name, contact_person FROM customers WHERE phone LIKE $1 OR phone LIKE $2 LIMIT 1', ['%' + digits, '%' + normalized.replace(/[^\d]/g, '').slice(-10)]);
        if (cust.rows.length) { clientInn = cust.rows[0].inn; clientName = cust.rows[0].contact_person || cust.rows[0].name; }
      }
    } catch (e) { /* non-critical */ }

    try {
      const result = await mango.callback(ext, cleanNumber, line_number || null, commandId);
      const callIdStr = 'crm_out_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
      let callHistoryId = null;
      try {
        const histRes = await db.query(
          `INSERT INTO call_history (call_id, direction, call_type, caller_number, called_number, from_number, to_number, duration, duration_seconds, started_at, timestamp, user_id, client_inn, customer_id, status, line_number, created_at) VALUES ($1, 'outbound', 'outbound', $2, $3, $2, $3, 0, 0, NOW(), NOW(), $4, $5, $5, 'initiated', $6, NOW()) RETURNING id`,
          [callIdStr, ext, cleanNumber, request.user.id, clientInn, line_number || null]
        );
        callHistoryId = histRes.rows[0].id;
      } catch (e) { console.error('[Telephony] Failed to log outbound call:', e.message); }

      await logEvent('crm_outbound_call', { command_id: commandId, from_extension: ext, to_number: cleanNumber, user_id: request.user.id, user_name: request.user.name || request.user.full_name || '', client_inn: clientInn, client_name: clientName, call_history_id: callHistoryId, mango_result: result });
      await db.query('UPDATE user_call_status SET last_call_at = NOW(), updated_at = NOW() WHERE user_id = $1', [request.user.id]).catch(() => {});
      console.log('[Telephony] Outbound call initiated: user=' + request.user.id + ' ext=' + ext + ' to=' + cleanNumber);

      return reply.send({ success: true, call_id: callHistoryId, command_id: commandId, extension: ext, to_number: cleanNumber, client_name: clientName, message: 'Звонок инициирован. Ожидайте соединения на вашем телефоне.' });
    } catch (err) {
      console.error('[Telephony] Outbound call error:', err.message, 'code:', err.code);
      await logEvent('crm_outbound_call_error', { command_id: commandId, from_extension: ext, to_number: cleanNumber, user_id: request.user.id, error: err.message, error_code: err.code });

      let errorMsg = 'Не удалось инициировать звонок';
      if (err.code === 1001) errorMsg = 'Неверный API-ключ Mango Office';
      else if (err.code === 1002) errorMsg = 'Неверная подпись запроса';
      else if (err.code === 2001) errorMsg = 'Внутренний номер не найден в Mango Office';
      else if (err.code === 2002) errorMsg = 'Недостаточно средств на балансе Mango Office';
      else if (err.code === 2003) errorMsg = 'Превышен лимит одновременных звонков';
      else if (err.message && err.message.includes('timeout')) errorMsg = 'Mango Office не отвечает. Попробуйте позже.';
      else if (err.message) errorMsg += ': ' + err.message;

      reply.code(500).send({ success: false, error: errorMsg });
    }
  });

  // --- Пропущенные ---
  fastify.get('/missed', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const user = request.user;
    const { page = 1, limit = 50, acknowledged } = request.query;
    const offset = (Math.max(1, parseInt(page)) - 1) * parseInt(limit);

    const conditions = ["ch.call_type = 'missed'"];
    const params = [];
    let paramIdx = 1;

    const scope = String(request.query.scope || '');
    if (scope === 'office') {
      // Очередь непрочитанных офисных (user_id IS NULL) — видна всем с доступом к телефонии.
      // Полный офисный журнал без фильтра — только full-view (ниже по UI «Все»).
      if (!canAccessTelephony(user.role)) {
        return reply.code(403).send({ error: 'Forbidden' });
      }
      conditions.push('ch.user_id IS NULL');
    } else if (scope === 'mine' || !TEL_ADMIN_ROLES.includes(user.role)) {
      conditions.push(`ch.user_id = $${paramIdx++}`);
      params.push(user.id);
    }
    if (acknowledged === 'false') {
      conditions.push('ch.missed_acknowledged = false');
    }

    const where = 'WHERE ' + conditions.join(' AND ');

    const countRes = await db.query(`SELECT COUNT(*) FROM call_history ch ${where}`, params);
    const total = parseInt(countRes.rows[0].count);

    // Группируем повторные звонки с одного номера
    const rows = await db.query(
      `SELECT ch.*, c.name as client_name, c.contact_person as client_contact, u.name as manager_name,
        t.status as task_status
       FROM call_history ch
       LEFT JOIN customers c ON c.inn = ch.client_inn
       LEFT JOIN users u ON u.id = ch.user_id
       LEFT JOIN tasks t ON t.id = ch.missed_task_id
       ${where}
       ORDER BY ch.created_at DESC
       LIMIT $${paramIdx++} OFFSET $${paramIdx}`,
      [...params, limit, offset]
    );

    // Счётчик непросмотренных
    const unackParams = [];
    let unackWhere = "WHERE ch.call_type = 'missed' AND ch.missed_acknowledged = false";
    if (scope === 'office') {
      unackWhere += ' AND ch.user_id IS NULL';
    } else if (scope === 'mine' || !TEL_ADMIN_ROLES.includes(user.role)) {
      unackWhere += ' AND ch.user_id = $1';
      unackParams.push(user.id);
    }
    const unackRes = await db.query(`SELECT COUNT(*) FROM call_history ch ${unackWhere}`, unackParams);

    return reply.send({
      items: rows.rows,
      total,
      unacknowledged: parseInt(unackRes.rows[0].count),
      page: parseInt(page),
      limit: parseInt(limit)
    });
  });

  // --- Отметить пропущенный как просмотренный ---
  fastify.post('/missed/:id/acknowledge', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const access = await assertCallAccess(request, reply, request.params.id);
    if (!access) return;
    await db.query(
      'UPDATE call_history SET missed_acknowledged = true, updated_at = NOW() WHERE id = $1',
      [request.params.id]
    );
    return reply.send({ status: 'ok' });
  });

  // --- Сводка для мобильной телефонии (только свои) ---
  fastify.get('/me/summary', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!canAccessTelephony(request.user.role)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    const uid = request.user.id;
    const missed = await db.query(
      `SELECT COUNT(*)::int AS n FROM call_history
       WHERE call_type = 'missed' AND user_id = $1 AND COALESCE(missed_acknowledged, false) = false
         AND created_at >= (timezone('Europe/Moscow', now()))::date`,
      [uid]
    );
    const todayTotal = await db.query(
      `SELECT COUNT(*)::int AS n FROM call_history
       WHERE user_id = $1
         AND created_at >= (timezone('Europe/Moscow', now()))::date`,
      [uid]
    );
    let officeUnack = 0;
    // Офисная очередь пропущенных нужна операторам на линии (не только директорам)
    if (canAccessTelephony(request.user.role)) {
      const off = await db.query(
        `SELECT COUNT(*)::int AS n FROM call_history
         WHERE call_type = 'missed' AND user_id IS NULL AND COALESCE(missed_acknowledged, false) = false
           AND created_at >= (timezone('Europe/Moscow', now()))::date`
      );
      officeUnack = off.rows[0].n;
    }
    const recent = await db.query(
      `SELECT ch.id, ch.call_type, ch.direction, ch.from_number, ch.to_number, ch.duration_seconds,
              ch.created_at, ch.ai_summary, ch.source, ch.outcome, c.name as client_name
       FROM call_history ch
       LEFT JOIN customers c ON c.inn = ch.client_inn
       WHERE (
         ch.user_id = $1
          OR ch.answered_by = $1
          OR EXISTS (
               SELECT 1 FROM pbx_call_legs l
               WHERE l.user_id = $1
                 AND (
                   l.call_id = ch.call_id
                   OR l.call_id = ch.pbx_uid
                   OR l.call_id = ('pbx_' || NULLIF(ch.pbx_uid, ''))
                 )
             )
       )
       -- Скрываем «сироты» — служебные плечи Mango (перевод через транк создаёт
       -- отдельные строки без нашей записи/транскрипта; инцидент 11.10.2026).
       -- Не трогаем: пропущенные, строки с записью/транскриптом, инициированные PBX.
       AND (
         ch.call_type = 'missed'
         OR COALESCE(ch.recording_url, '') <> ''
         OR COALESCE(ch.record_path, '') <> ''
         OR ch.transcript_status IN ('done', 'processing', 'pending')
         OR COALESCE(ch.pbx_uid, '') <> ''
         OR ch.source = 'pbx'
       )
       ORDER BY ch.created_at DESC
       LIMIT 50`,
      [uid]
    );
    // Резолв имён по ВСЕМ справочникам (коллеги, клиенты, карточки компаний, заявки):
    // в журнале показываем имя, а не «сырой» номер (напр. +7 916 061-48-09 → Андросов Н.А.).
    const recentRows = await enrichCallRows(db, recent.rows);
    const spark = await db.query(
      `SELECT (timezone('Europe/Moscow', gs))::date AS d, COUNT(ch.id)::int AS n
       FROM generate_series(
         (timezone('Europe/Moscow', now()))::date - 6,
         (timezone('Europe/Moscow', now()))::date,
         interval '1 day'
       ) gs
       LEFT JOIN call_history ch
         ON ch.user_id = $1
        AND (timezone('Europe/Moscow', ch.created_at))::date = (timezone('Europe/Moscow', gs))::date
       GROUP BY 1
       ORDER BY 1`,
      [uid]
    );
    return reply.send({
      missed_unack: missed.rows[0].n,
      today_total: todayTotal.rows[0].n,
      office_unack: officeUnack,
      week_spark: spark.rows.map((r) => r.n),
      can_see_office: canAccessTelephony(request.user.role),
      recent: recentRows,
    });
  });

  // --- Статистика ---
  fastify.get('/stats', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { date_from, date_to, group_by = 'day' } = request.query;
    const from = date_from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = date_to || new Date().toISOString().slice(0, 10);

    // Check stats cache
    const cacheKey = `stats:${from}:${to}:${group_by}`;
    const cached = getCachedStats(cacheKey);
    if (cached) return reply.send(cached);

    // Общие метрики (без GSM-плеч и parent-строк — как в ежедневном отчёте)
    const statsHeadFilter = `
      created_at >= $1 AND created_at <= $2::date + interval '1 day'
      AND parent_call_id IS NULL
      AND NOT (
        COALESCE(direction, call_type) = 'outbound'
        AND (from_number = '92.242.61.184' OR from_number ~* 'mangosip\\.ru|bitrix24|^sip:')
      )`;
    const totals = await db.query(
      `SELECT
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE call_type = 'inbound') as inbound,
        COUNT(*) FILTER (WHERE call_type = 'outbound') as outbound,
        COUNT(*) FILTER (WHERE call_type = 'missed') as missed,
        ROUND(AVG(duration_seconds) FILTER (WHERE duration_seconds > 0)) as avg_duration,
        COUNT(*) FILTER (WHERE ai_is_target = true) as target_calls,
        COUNT(*) FILTER (WHERE lead_id IS NOT NULL OR pre_tender_id IS NOT NULL) as converted_to_leads
      FROM call_history
      WHERE ${statsHeadFilter}`,
      [from, to]
    );

    // По дням
    const dateFormat = group_by === 'week' ? 'YYYY-IW' : group_by === 'month' ? 'YYYY-MM' : 'YYYY-MM-DD';
    const byPeriod = await db.query(
      `SELECT TO_CHAR(created_at, $3) as period,
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE call_type = 'inbound') as inbound,
        COUNT(*) FILTER (WHERE call_type = 'outbound') as outbound,
        COUNT(*) FILTER (WHERE call_type = 'missed') as missed
      FROM call_history
      WHERE created_at >= $1 AND created_at <= $2::date + interval '1 day'
        AND parent_call_id IS NULL
        AND NOT (
          COALESCE(direction, call_type) = 'outbound'
          AND (from_number = '92.242.61.184' OR from_number ~* 'mangosip\\.ru|bitrix24|^sip:')
        )
      GROUP BY period ORDER BY period`,
      [from, to, dateFormat]
    );

    const statsResult = {
      period: { from, to },
      totals: totals.rows[0],
      by_period: byPeriod.rows
    };
    setCachedStats(cacheKey, statsResult);
    return reply.send(statsResult);
  });

  // --- Статистика по менеджерам ---
  fastify.get('/stats/managers', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { date_from, date_to } = request.query;
    const from = date_from || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = date_to || new Date().toISOString().slice(0, 10);

    // Check stats cache
    const mgrCacheKey = `stats_managers:${from}:${to}`;
    const mgrCached = getCachedStats(mgrCacheKey);
    if (mgrCached) return reply.send(mgrCached);

    const stats = await db.query(
      `SELECT u.id, u.name,
        COUNT(*) as total_calls,
        COUNT(*) FILTER (WHERE ch.call_type = 'inbound') as inbound,
        COUNT(*) FILTER (WHERE ch.call_type = 'outbound') as outbound,
        COUNT(*) FILTER (WHERE ch.call_type = 'missed') as missed,
        ROUND(AVG(ch.duration_seconds) FILTER (WHERE ch.duration_seconds > 0)) as avg_duration,
        COUNT(*) FILTER (WHERE ch.lead_id IS NOT NULL OR ch.pre_tender_id IS NOT NULL) as converted
      FROM call_history ch
      JOIN users u ON u.id = COALESCE(ch.user_id, ch.answered_by)
      WHERE ch.created_at >= $1 AND ch.created_at <= $2::date + interval '1 day'
        AND ch.parent_call_id IS NULL
        AND NOT (
          COALESCE(ch.direction, ch.call_type) = 'outbound'
          AND (ch.from_number = '92.242.61.184' OR ch.from_number ~* 'mangosip\\.ru|bitrix24|^sip:')
        )
      GROUP BY u.id, u.name
      ORDER BY total_calls DESC`,
      [from, to]
    );

    const mgrResult = { managers: stats.rows };
    setCachedStats(mgrCacheKey, mgrResult);
    return reply.send(mgrResult);
  });

  // --- Правила маршрутизации (CRUD) ---
  fastify.get('/routing', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const rules = await db.query(
      'SELECT r.*, u.name as created_by_name FROM call_routing_rules r LEFT JOIN users u ON u.id = r.created_by ORDER BY r.priority DESC, r.id'
    );
    return reply.send({ rules: rules.rows });
  });

  fastify.post('/routing', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Admin access required' });
    }
    const { name, description, priority, condition_type, condition_value, action_type, action_value, is_active } = request.body;
    if (!name || !condition_type || !action_type) {
      return reply.code(400).send({ error: 'name, condition_type, action_type required' });
    }

    const res = await db.query(
      `INSERT INTO call_routing_rules (name, description, priority, condition_type, condition_value, action_type, action_value, is_active, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [name, description || null, priority || 0, condition_type, JSON.stringify(condition_value || {}),
       action_type, JSON.stringify(action_value || {}), is_active !== false, request.user.id]
    );
    return reply.send(res.rows[0]);
  });

  fastify.put('/routing/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Admin access required' });
    }
    const { id } = request.params;
    const fields = request.body;
    const allowed = ['name', 'description', 'priority', 'condition_type', 'condition_value', 'action_type', 'action_value', 'is_active'];
    const sets = [];
    const params = [];
    let idx = 1;

    for (const key of allowed) {
      if (fields[key] !== undefined) {
        const val = (key === 'condition_value' || key === 'action_value') ? JSON.stringify(fields[key]) : fields[key];
        sets.push(`${key} = $${idx++}`);
        params.push(val);
      }
    }
    if (!sets.length) return reply.code(400).send({ error: 'No fields to update' });

    sets.push('updated_at = NOW()');
    params.push(id);

    const res = await db.query(
      `UPDATE call_routing_rules SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`,
      params
    );
    if (!res.rows.length) return reply.code(404).send({ error: 'Rule not found' });
    return reply.send(res.rows[0]);
  });

  fastify.delete('/routing/:id', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Admin access required' });
    }
    const res = await db.query('DELETE FROM call_routing_rules WHERE id = $1 RETURNING id', [request.params.id]);
    if (!res.rows.length) return reply.code(404).send({ error: 'Rule not found' });
    return reply.send({ status: 'deleted' });
  });

  // --- Внутренние номера ---
  fastify.get('/extensions', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const res = await db.query(
      `SELECT ucs.*, u.name, u.role FROM user_call_status ucs
       JOIN users u ON u.id = ucs.user_id
       ORDER BY u.name`
    );
    return reply.send({ extensions: res.rows });
  });

  fastify.post('/extensions', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Admin access required' });
    }
    const { user_id, mango_extension, fallback_user_id, fallback_mobile, work_schedule, is_duty } = request.body;
    if (!user_id || !mango_extension) {
      return reply.code(400).send({ error: 'user_id and mango_extension required' });
    }

    const res = await db.query(
      `INSERT INTO user_call_status (user_id, mango_extension, fallback_user_id, fallback_mobile, work_schedule, is_duty, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         mango_extension = $2, fallback_user_id = $3, fallback_mobile = $4,
         work_schedule = COALESCE($5, user_call_status.work_schedule),
         is_duty = COALESCE($6, user_call_status.is_duty),
         updated_at = NOW()
       RETURNING *`,
      [user_id, mango_extension, fallback_user_id || null, fallback_mobile || null,
       work_schedule ? JSON.stringify(work_schedule) : null, is_duty]
    );
    return reply.send(res.rows[0]);
  });

  // --- Синхронизация extensions из Mango Office ---
  fastify.post('/extensions/sync-mango', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Admin access required' });
    }
    if (!mango.isConfigured()) {
      return reply.code(503).send({ error: 'Mango не настроен' });
    }

    let mangoUsers;
    try {
      const res = await mango.getUsers();
      mangoUsers = res.vpbx_users || res.users || res.response || res || [];
      if (!Array.isArray(mangoUsers)) {
        return reply.code(502).send({ error: 'Неожиданный формат ответа Mango', raw: res });
      }
    } catch (e) {
      return reply.code(502).send({ error: 'Ошибка запроса к Mango API: ' + e.message });
    }

    const synced = [];
    const unmatched = [];

    function digits10(s) {
      const d = String(s || '').replace(/\D/g, '');
      return d.length >= 10 ? d.slice(-10) : '';
    }

    function parseMangoUser(mu) {
      const gen = mu.general || {};
      const tel = mu.telephony || {};
      const ext = mu.ext || mu.extension || tel.extension || gen.work_num || mu.work_num || null;
      const email = mu.email || gen.email || null;
      const mangoName = mu.name || gen.name || null;
      const nums = Array.isArray(tel.numbers) ? tel.numbers : [];
      const telMobile = nums.find((n) => n && n.protocol === 'tel' && (n.number_normalized || n.number));
      const mobile = mu.mobile || mu.phone || gen.mobile
        || (telMobile && (telMobile.number_normalized || telMobile.number))
        || null;
      return { ext: ext ? String(ext) : null, email, mangoName, mobile };
    }

    for (const mu of mangoUsers) {
      const { ext, email, mangoName, mobile } = parseMangoUser(mu);
      if (!ext) continue;
      // Служебные учётки Mango (Битрикс, пустой admin) в CRM не привязываем
      const skipName = String(mangoName || '');
      if (/битрикс|bitrix|^admin$/i.test(skipName)) {
        unmatched.push({ ext, name: mangoName, email, mobile, skip: 'service' });
        continue;
      }

      let crmUser = null;
      if (email) {
        const r = await db.query(
          `SELECT id, name FROM users WHERE is_active = true
           AND (LOWER(login) = LOWER($1) OR LOWER(COALESCE(email,'')) = LOWER($1))
           LIMIT 1`,
          [email]
        );
        if (r.rows.length) crmUser = r.rows[0];
      }
      const mob10 = digits10(mobile);
      if (!crmUser && mob10) {
        const r = await db.query(
          `SELECT id, name FROM users WHERE is_active = true
           AND RIGHT(REGEXP_REPLACE(COALESCE(phone,''), '[^0-9]', '', 'g'), 10) = $1
           LIMIT 1`,
          [mob10]
        );
        if (r.rows.length) crmUser = r.rows[0];
      }
      if (!crmUser && mangoName) {
        const exact = await db.query(
          `SELECT id, name FROM users WHERE is_active = true AND LOWER(name) = LOWER($1)`,
          [mangoName]
        );
        if (exact.rows.length === 1) crmUser = exact.rows[0];
        if (!crmUser) {
          const fuzzy = await db.query(
            `SELECT id, name FROM users WHERE is_active = true AND LOWER(name) LIKE LOWER($1)`,
            ['%' + mangoName + '%']
          );
          if (fuzzy.rows.length === 1) crmUser = fuzzy.rows[0];
        }
      }

      if (crmUser) {
        await db.query(
          `INSERT INTO user_call_status (user_id, mango_extension, fallback_mobile, updated_at)
           VALUES ($1, $2, $3, NOW())
           ON CONFLICT (user_id) DO UPDATE SET
             mango_extension = $2,
             fallback_mobile = COALESCE($3, user_call_status.fallback_mobile),
             updated_at = NOW()`,
          [crmUser.id, ext, mobile || null]
        );
        synced.push({ crm_id: crmUser.id, crm_name: crmUser.name, ext, email, mobile });
      } else {
        unmatched.push({ ext, name: mangoName, email, mobile });
      }
    }

    return reply.send({
      status: 'ok',
      synced_count: synced.length,
      unmatched_count: unmatched.length,
      synced,
      unmatched,
      total_mango_users: mangoUsers.length
    });
  });

  // --- Активные звонки ---
  fastify.get('/active', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const res = await db.query(
      `SELECT ac.*, u.name as assigned_name
       FROM active_calls ac
       LEFT JOIN users u ON u.id = ac.assigned_user_id
       ORDER BY ac.started_at DESC`
    );
    // PBX-звонки (Asterisk/AGI) в active_calls НЕ попадают — они живут только
    // в call_history. Без этого рестарт сервиса или реконнект SSE «терял»
    // входящий: notifyRing уходил в пустоту, и оператор не видел ни баннера,
    // ни строки (инцидент 12.11.2026).
    //
    // ВАЖНО: status='ringing' живёт недолго — summary от Mango быстро ставит
    // 'answered'. Поэтому признак «ещё актуален» — СВЕЖЕСТЬ и отсутствие
    // ended_at: если звонок начался меньше 2 минут назад и не завершён,
    // значит он ещё идёт (звонит или только что ответили).
    let pbxRing = [];
    try {
      const r = await db.query(
        `SELECT ch.id, ch.pbx_uid, ch.call_id, ch.direction, ch.call_type,
                ch.status, ch.from_number, ch.client_number, ch.started_at,
                COALESCE(ch.user_id, ch.answered_by) AS assigned_user_id
           FROM call_history ch
          WHERE ch.source = 'pbx'
            AND ch.parent_call_id IS NULL
            AND ch.ended_at IS NULL
            AND COALESCE(ch.started_at, ch.created_at) > NOW() - INTERVAL '2 minutes'
          ORDER BY ch.started_at DESC
          LIMIT 20`
      );
      pbxRing = r.rows || [];
    } catch (_) { /* схема без ended_at */ }
    return reply.send({ calls: res.rows, pbx: pbxRing });
  });

  // --- Route/Transfer через API (D-252c: только админы телефонии; предпочтителен PBX API) ---
  fastify.post('/call/route', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!mango.isConfigured()) return reply.code(503).send({ error: 'Telephony not configured' });
    const { call_id, to_number } = request.body || {};
    if (!call_id || !to_number) return reply.code(400).send({ error: 'call_id and to_number required' });

    try {
      const result = await mango.route(call_id, to_number);
      return reply.send({ status: 'routed', result });
    } catch (err) {
      return reply.code(500).send({ error: err.message });
    }
  });

  fastify.post('/call/transfer', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!mango.isConfigured()) return reply.code(503).send({ error: 'Telephony not configured' });
    const { call_id, to_number, method = 'blind' } = request.body || {};
    if (!call_id || !to_number) return reply.code(400).send({ error: 'call_id and to_number required' });

    const ucs = await db.query('SELECT mango_extension FROM user_call_status WHERE user_id = $1', [request.user.id]);
    const initiator = ucs.rows.length ? ucs.rows[0].mango_extension : '';

    try {
      const result = await mango.transfer(call_id, method, to_number, initiator);
      return reply.send({ status: 'transferred', result });
    } catch (err) {
      return reply.code(500).send({ error: err.message });
    }
  });

  fastify.post('/call/hangup', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    if (!TEL_ADMIN_ROLES.includes(request.user.role)) {
      return reply.code(403).send({ error: 'Forbidden' });
    }
    if (!mango.isConfigured()) return reply.code(503).send({ error: 'Telephony not configured' });
    const { call_id } = request.body || {};
    if (!call_id) return reply.code(400).send({ error: 'call_id required' });

    try {
      const result = await mango.hangup(call_id);
      return reply.send({ status: 'hangup', result });
    } catch (err) {
      return reply.code(500).send({ error: err.message });
    }
  });

  // ========================================
  //  HELPERS
  // ========================================

  async function enrichPhoneData(phoneNumber, callId) {
    const token = process.env.DADATA_TOKEN;
    if (!token) return;

    try {
      const body = JSON.stringify([phoneNumber]);
      const data = await new Promise((resolve, reject) => {
        const req = https.request({
          hostname: 'cleaner.dadata.ru',
          path: '/api/v1/clean/phone',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Token ' + token,
            'X-Secret': process.env.DADATA_SECRET_KEY || ''
          },
          timeout: 5000
        }, (res) => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => {
            try { resolve(JSON.parse(d)); } catch (e) { reject(e); }
          });
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        req.write(body);
        req.end();
      });

      if (Array.isArray(data) && data.length > 0) {
        const info = data[0];
        // Обновляем ВСЕ звонки с этим номером (через entry_id или call_id)
        const normalized = normalizePhone(phoneNumber);
        await db.query(
          `UPDATE call_history SET
            dadata_region = $1, dadata_operator = $2, dadata_city = $3, updated_at = NOW()
          WHERE from_number = $4 OR from_number = $5 OR caller_number = $4 OR caller_number = $5`,
          [info.region || null, info.provider || null, info.city || info.timezone || null, phoneNumber, normalized]
        );
      }
    } catch (e) {
      // DaData enrichment is non-critical
    }
  }


  // --- Список менеджеров (для фильтра) ---
  fastify.get('/managers', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const res = await db.query(
      `SELECT u.id, u.name, u.role FROM users u
       WHERE u.is_active = true
       AND u.role IN ('PM','HEAD_PM','TO','HEAD_TO','BUH','PROC','CHIEF_ENGINEER','OFFICE_MANAGER','WAREHOUSE')
       ORDER BY u.name`
    );
    return reply.send({ managers: res.rows });
  });

  // D-252a: AGI-event endpoint removed (LFI via recordingPath + fake localhost behind nginx).
  // New PBX events go through asgard-pbx NOTIFY → CRM SSE bridge.
  fastify.post('/internal/agi-event', async (request, reply) => {
    return reply.code(410).send({ error: 'gone', message: 'AGI event endpoint removed. Use asgard-pbx.' });
  });

  // --- Настройки мониторинга звонков ---
  fastify.get('/call-control/settings', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const dispatcher = await db.query(
      `SELECT ucs.user_id, u.name FROM user_call_status ucs
       JOIN users u ON u.id = ucs.user_id
       WHERE ucs.is_call_dispatcher = true LIMIT 1`
    );
    const mySettings = await db.query(
      'SELECT receive_call_push, is_call_dispatcher FROM user_call_status WHERE user_id = $1',
      [request.user.id]
    );
    const isMe = dispatcher.rows.length && dispatcher.rows[0].user_id === request.user.id;
    return reply.send({
      active_dispatcher: dispatcher.rows.length ? { user_id: dispatcher.rows[0].user_id, name: dispatcher.rows[0].name } : null,
      current_dispatcher_name: dispatcher.rows.length ? dispatcher.rows[0].name : null,
      is_dispatcher: isMe,
      my_settings: mySettings.rows.length ? mySettings.rows[0] : { receive_call_push: false, is_call_dispatcher: false }
    });
  });

  // --- Активация/деактивация диспетчера (D-252h: ИИ-диспетчер отключён) ---
  fastify.post('/call-control/toggle-dispatcher', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    return reply.code(410).send({
      error: 'gone',
      message: 'ИИ-диспетчер отключён. Используйте кнопку «Телефон» / PBX on-line.'
    });
  });

  // --- Список сотрудников для перевода ---
  fastify.get('/employees', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const res = await db.query(
      `SELECT u.id, u.name, u.role, ucs.fallback_mobile
       FROM users u
       LEFT JOIN user_call_status ucs ON ucs.user_id = u.id
       WHERE u.is_active = true AND u.role NOT IN ('ADMIN','HR','HR_MANAGER')
       ORDER BY u.name`
    );
    const employees = res.rows.map(e => ({
      id: e.id,
      name: e.name,
      full_name: e.name,
      role: e.role,
      phone: e.fallback_mobile || '',
      internal_phone: e.fallback_mobile || ''
    }));
    return reply.send({ employees });
  });

  // --- AMI helper для управления звонками через Asterisk ---
  const net = require('net');
  // G-18 SECURITY FIX: AMI credentials берутся из env. Hardcoded secret в коде =
  // прямой взлом всей телефонии (Originate/Redirect/Monitor права в Asterisk).
  const AMI_HOST = process.env.AMI_HOST || '127.0.0.1';
  const AMI_PORT = parseInt(process.env.AMI_PORT, 10) || 5038;
  const AMI_USER = process.env.AMI_USER || 'asgard';
  const AMI_SECRET = process.env.AMI_SECRET || '';
  if (!AMI_SECRET) {
    fastify.log.error('[Telephony] AMI_SECRET env var не задан — AMI операции работать не будут. Установите AMI_SECRET в .env');
  }

  function sendAMI(actions) {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: AMI_HOST, port: AMI_PORT }, () => {
        let buf = '';
        sock.on('data', (d) => { buf += d.toString(); });

        // Login
        sock.write('Action: Login\r\nUsername: ' + AMI_USER + '\r\nSecret: ' + AMI_SECRET + '\r\n\r\n');

        setTimeout(() => {
          if (!buf.includes('Success')) {
            sock.end();
            return reject(new Error('AMI login failed'));
          }
          // Send action
          let cmd = '';
          for (const [k, v] of Object.entries(actions)) {
            cmd += k + ': ' + v + '\r\n';
          }
          cmd += '\r\n';
          sock.write(cmd);

          setTimeout(() => {
            sock.write('Action: Logoff\r\n\r\n');
            setTimeout(() => { sock.end(); resolve(buf); }, 200);
          }, 1000);
        }, 500);
      });
      sock.on('error', (e) => reject(e));
      sock.setTimeout(5000, () => { sock.end(); reject(new Error('AMI timeout')); });
    });
  }

  // Найти активный канал по номеру звонящего
  async function findActiveChannel(callerNumber) {
    try {
      const result = await sendAMI({ Action: 'CoreShowChannels' });
      const norm = callerNumber.replace(/[^0-9]/g, '').slice(-10);
      const lines = result.split('\r\n');
      for (const line of lines) {
        if (line.includes(norm)) {
          const match = line.match(/Channel:\s*(\S+)/);
          if (match) return match[1];
        }
      }
      // Fallback: check channels listing
      const chanMatch = result.match(/Channel:\s*(SIP\/[^\r\n]+)/g);
      if (chanMatch) {
        for (const ch of chanMatch) {
          const channel = ch.replace('Channel: ', '');
          if (channel.includes(norm)) return channel;
        }
      }
    } catch (e) {
      console.error('[Telephony] AMI findChannel error:', e.message);
    }

    // Fallback: check recent AGI log for channel
    try {
      const norm = callerNumber.replace(/[^0-9]/g, '').slice(-10);
      const log = await db.query(
        `SELECT payload FROM telephony_events_log
         WHERE event_type = 'agi_live' AND payload::text LIKE $1
         ORDER BY created_at DESC LIMIT 1`,
        ['%' + norm + '%']
      );
      if (log.rows.length && log.rows[0].payload.channel) {
        return log.rows[0].payload.channel;
      }
    } catch (e) { /* ignore */ }

    return null;
  }

  // --- Перевод звонка на сотрудника ---
  fastify.post('/call-control/transfer', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { call_id, employee_id, employee_phone } = request.body || {};
    const userId = request.user.id;
    // D-307: тело ответа собираем в переменную, чтобы logEvent в конце
    // обработчика оставался достижимым (см. комментарий у reply.send ниже).
    let payload = null;

    // Проверяем что пользователь — диспетчер
    const disp = await db.query(
      'SELECT is_call_dispatcher FROM user_call_status WHERE user_id = $1',
      [userId]
    );
    if (!disp.rows.length || !disp.rows[0].is_call_dispatcher) {
      return reply.code(403).send({ error: 'Только диспетчер может переводить звонки' });
    }

    let targetPhone = employee_phone;
    if (!targetPhone && employee_id) {
      const emp = await db.query(
        'SELECT ucs.fallback_mobile FROM user_call_status ucs WHERE ucs.user_id = $1',
        [employee_id]
      );
      if (emp.rows.length) targetPhone = emp.rows[0].fallback_mobile;
    }
    if (!targetPhone) {
      return reply.code(400).send({ error: 'Не указан телефон сотрудника' });
    }

    const cleanPhone = targetPhone.replace(/[^0-9]/g, '');
    console.log('[Telephony] CRM transfer request: call=' + call_id + ' to=' + cleanPhone + ' by user=' + userId);

    try {
      // Пробуем через AGI HTTP control
      const http = require('http');
      // D-307: имя НЕ `payload` — оно занято внешней переменной тела ответа.
      // Прежнее имя давало «Assignment to constant variable» на каждой ветке.
      const agiBody = JSON.stringify({ action: 'transfer', phone: cleanPhone, call_id });
      const result = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port: 4574, path: '/transfer',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(agiBody) },
          timeout: 5000
        }, (res) => {
          let data = '';
          res.on('data', (d) => data += d);
          res.on('end', () => {
            try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false, error: data }); }
          });
        });
        req.on('error', (e) => reject(e));
        req.write(agiBody);
        req.end();
      });

      if (result.ok) {
        // D-307: ответ уходит через переменную, чтобы журналирование ниже
        // осталось достижимым. `return reply.send(...)` здесь делал
        // await logEvent('crm_transfer') мёртвым кодом (нашёл верификатор).
        payload = { success: true, message: 'Перевод инициирован' };
      } else {
        payload = { success: false, error: result.error || 'Не удалось перевести' };
      }
    } catch (agiErr) {
      // AGI control server not available — try AMI fallback
      console.log('[Telephony] AGI control unavailable, trying AMI...');
      try {
        // Get caller number from recent call
        let callerNumber = null;
        if (call_id) {
          const ch = await db.query('SELECT from_number FROM call_history WHERE id = $1', [call_id]);
          if (ch.rows.length) callerNumber = ch.rows[0].from_number;
        }
        if (!callerNumber) {
          // Get most recent active call
          const recent = await db.query(
            `SELECT payload->>'caller' as caller FROM telephony_events_log
             WHERE event_type = 'agi_live' AND payload->>'type' = 'call_start'
             ORDER BY created_at DESC LIMIT 1`
          );
          if (recent.rows.length) callerNumber = recent.rows[0].caller;
        }

        if (!callerNumber) {
          payload = { success: false, error: 'Не найден активный звонок' };
        } else {
          // AMI Redirect
          const channel = await findActiveChannel(callerNumber);
          if (channel) {
            await sendAMI({
              Action: 'Redirect',
              Channel: channel,
              Context: 'asgard-transfer',
              Exten: cleanPhone,
              Priority: '1'
            });
            payload = { success: true, message: 'Перевод через AMI инициирован' };
          } else {
            payload = { success: false, error: 'Канал не найден — возможно звонок уже завершён' };
          }
        }
      } catch (amiErr) {
        console.error('[Telephony] AMI transfer error:', amiErr.message);
        payload = { success: false, error: 'Ошибка AMI: ' + amiErr.message };
      }
    }

    await logEvent('crm_transfer', { call_id, employee_id, target_phone: cleanPhone, user_id: userId });
    // D-307: страховка — ни одна ветвь не должна оставить ответ пустым.
    if (!payload) payload = { success: false, error: 'Перевод не выполнен' };
    return reply.send(payload);
  });

  // --- Перехват звонка на себя (takeover) ---
  fastify.post('/call-control/takeover', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const { call_id } = request.body || {};
    const userId = request.user.id;

    // Проверяем что пользователь — диспетчер
    const disp = await db.query(
      'SELECT is_call_dispatcher FROM user_call_status WHERE user_id = $1',
      [userId]
    );
    if (!disp.rows.length || !disp.rows[0].is_call_dispatcher) {
      return reply.code(403).send({ error: 'Только диспетчер может перехватывать звонки' });
    }

    // Получаем телефон диспетчера
    const myPhone = await db.query(
      'SELECT fallback_mobile FROM user_call_status WHERE user_id = $1',
      [userId]
    );
    if (!myPhone.rows.length || !myPhone.rows[0].fallback_mobile) {
      return reply.code(400).send({ error: 'У вас не указан номер телефона в настройках' });
    }
    const cleanPhone = myPhone.rows[0].fallback_mobile.replace(/[^0-9]/g, '');

    console.log('[Telephony] CRM takeover request: call=' + call_id + ' to dispatcher phone=' + cleanPhone + ' by user=' + userId);

    // ── Результат для клиента объявлен ДО try (18.11.2026) ───────────────
    // При развязке D-307 локальную переменную внутри `try` переименовали в
    // `result` (чтобы не перекрывать эту), а саму эту объявить забыли.
    // Ниже `payload` присваивался во всех ветках и уходил в `reply.send`:
    // без объявления это ReferenceError, и перехват звонка не работал
    // вообще — ни через AGI, ни через AMI.
    let payload = null;

    try {
      const http = require('http');
      // D-307: имя НЕ `payload` — см. комментарий в transfer.
      const agiBody = JSON.stringify({ action: 'transfer', phone: cleanPhone, call_id });
      const result = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1', port: 4574, path: '/transfer',
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(agiBody) },
          timeout: 5000
        }, (res) => {
          let data = '';
          res.on('data', (d) => data += d);
          res.on('end', () => {
            try { resolve(JSON.parse(data)); } catch (e) { resolve({ ok: false, error: data }); }
          });
        });
        req.on('error', (e) => reject(e));
        req.write(agiBody);
        req.end();
      });

      if (result.ok) {
        // D-307: через переменную — иначе logEvent ниже недостижим.
        payload = { success: true, message: 'Звонок переведён на вас' };
      } else {
        payload = { success: false, error: result.error || 'Не удалось перехватить' };
      }
    } catch (agiErr) {
      console.log('[Telephony] AGI control unavailable for takeover, trying AMI...');
      try {
        let callerNumber = null;
        const recent = await db.query(
          `SELECT payload->>'caller' as caller FROM telephony_events_log
           WHERE event_type = 'agi_live' AND payload->>'type' = 'call_start'
           ORDER BY created_at DESC LIMIT 1`
        );
        if (recent.rows.length) callerNumber = recent.rows[0].caller;

        if (!callerNumber) {
          payload = { success: false, error: 'Не найден активный звонок' };
        } else {
          const channel = await findActiveChannel(callerNumber);
          if (channel) {
            await sendAMI({
              Action: 'Redirect',
              Channel: channel,
              Context: 'asgard-transfer',
              Exten: cleanPhone,
              Priority: '1'
            });
            payload = { success: true, message: 'Перехват через AMI инициирован' };
          } else {
            payload = { success: false, error: 'Канал не найден' };
          }
        }
      } catch (amiErr) {
        console.error('[Telephony] AMI takeover error:', amiErr.message);
        payload = { success: false, error: 'Ошибка AMI: ' + amiErr.message };
      }
    }

    await logEvent('crm_takeover', { call_id, target_phone: cleanPhone, user_id: userId });
    // D-307: та же страховка, что и в transfer.
    if (!payload) payload = { success: false, error: 'Перехват не выполнен' };
    return reply.send(payload);
  });


  // ========================================
  //  HEALTH CHECK (public, no auth)
  // ========================================

  fastify.get("/health", { schema: { hide: true } }, async (request, reply) => {
    const net = require("net");
    const checks = {};
    let overallStatus = "ok";

    // 1. Database check
    try {
      const dbStart = Date.now();
      await db.query("SELECT 1");
      const dbLatency = Date.now() - dbStart;
      checks.database = { status: "ok", latency_ms: dbLatency };
    } catch (err) {
      checks.database = { status: "error", latency_ms: -1 };
      overallStatus = "error";
    }

    // 2. Mango Office API
    const mangoConfigured = Boolean(process.env.MANGO_API_KEY);
    checks.mango = {
      status: mangoConfigured ? "ok" : "not_configured",
      configured: mangoConfigured
    };

    // 3. SpeechKit
    const speechkitConfigured = Boolean(process.env.YANDEX_SPEECHKIT_API_KEY);
    checks.speechkit = {
      status: speechkitConfigured ? "ok" : "not_configured",
      configured: speechkitConfigured
    };
    if (!speechkitConfigured && overallStatus === "ok") overallStatus = "degraded";

    // 4. Job queue
    try {
      const jqResult = await db.query(
        "SELECT" +
        " COUNT(*) FILTER (WHERE status = 'pending')    AS pending," +
        " COUNT(*) FILTER (WHERE status = 'processing') AS processing," +
        " COUNT(*) FILTER (WHERE status = 'failed')     AS failed" +
        " FROM telephony_jobs"
      );
      const row = jqResult.rows[0] || {};
      checks.job_queue = {
        status: "ok",
        pending: parseInt(row.pending || "0", 10),
        processing: parseInt(row.processing || "0", 10),
        failed: parseInt(row.failed || "0", 10)
      };
      try {
        if (fastify.telephonyAiSweep && typeof fastify.telephonyAiSweep.stuckCount === 'function') {
          checks.job_queue.stuck_over_24h = await fastify.telephonyAiSweep.stuckCount();
        }
      } catch (_) { /* optional */ }
    } catch (err) {
      checks.job_queue = { status: "error", pending: 0, processing: 0, failed: 0 };
    }

    // 5. Asterisk AMI
    try {
      const asteriskReachable = await new Promise((resolve) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: 5038, timeout: 2000 }, () => {
          sock.destroy();
          resolve(true);
        });
        sock.on("error", () => { sock.destroy(); resolve(false); });
        sock.on("timeout", () => { sock.destroy(); resolve(false); });
      });
      checks.asterisk = { status: asteriskReachable ? "ok" : "error", reachable: asteriskReachable };
      if (!asteriskReachable && overallStatus === "ok") overallStatus = "degraded";
    } catch (err) {
      checks.asterisk = { status: "error", reachable: false };
      if (overallStatus === "ok") overallStatus = "degraded";
    }

    const statusCode = overallStatus === "error" ? 503 : 200;
    return reply.code(statusCode).send({
      status: overallStatus,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      checks
    });
  });
};
