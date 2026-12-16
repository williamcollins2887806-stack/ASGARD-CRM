'use strict';

/**
 * POST /api/client-errors — приёмник JS/render/API ошибок с фронтов.
 * Auth не обязателен (падение на логине тоже нужно).
 * Пишет в journalctl тег [client-error]; ответ всегда 204.
 */

const ALLOWED_SOURCES = new Set(['m', 'v2', 'vanilla']);
const ALLOWED_KINDS = new Set(['js', 'rejection', 'boundary', 'api']);

/**
 * Верхняя граница «сколько раз повторилось» от клиента. Клиент группирует
 * одинаковые ошибки и присылает count; больше 500 — это уже не группировка,
 * а мусор или подделка.
 */
const MAX_COUNT = 500;

function clip(val, max) {
  if (val == null) return null;
  const s = String(val);
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Идентичность для rate-limit БЕЗ проверки подписи: только bucketing.
 * Подделанный токен даёт подделывателю его собственный ведро-ключ, доступа
 * ни к чему не добавляет. Зачем: старый ключ был `req.ip`, поэтому весь офис
 * за одним NAT делил 20 запросов/мин — при шторме ошибок события терялись
 * (14.11.2026: 27 ошибок за 3 с → 22 ответа 429).
 */
function bucketingIdentity(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const parts = authHeader.slice(7).split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (payload?.type === 'field' && payload.employee_id) return 'f' + payload.employee_id;
    const id = payload?.id || payload?.userId;
    if (id) return 'u' + id;
  } catch (_) { /* не JWT — падаем на IP */ }
  return null;
}

async function tryDecodeOfficeUser(fastify, authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  try {
    const decoded = await fastify.jwt.verify(authHeader.slice(7));
    return decoded?.id || decoded?.userId || null;
  } catch (_) {
    return null;
  }
}

function tryDecodeFieldEmployee(authHeader) {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  try {
    const jwt = require('jsonwebtoken');
    const secret = process.env.FIELD_JWT_SECRET || (process.env.JWT_SECRET + '_field');
    const payload = jwt.verify(authHeader.slice(7), secret);
    if (payload?.type === 'field' && payload.employee_id) return payload.employee_id;
  } catch (_) { /* ignore */ }
  return null;
}

async function routes(fastify) {
  fastify.post('/', {
    config: {
      rateLimit: {
        // Было max:20 на req.ip. Офис выходит через один NAT, поэтому 20
        // запросов делили ВСЕ сотрудники: при шторме одинаковых ошибок
        // (27 за 3 с у одного пользователя) 22 события терялись с 429.
        // Теперь ключ — пользователь/сотрудник, если в токене он есть;
        // иначе IP. 120/мин на личность покрывает реальный шторм и при этом
        // не открывает приёмник для мусора: анонимы по-прежнему по IP.
        max: 120,
        timeWindow: '1 minute',
        keyGenerator: (req) => {
          const who = bucketingIdentity(req.headers.authorization);
          return who ? who : req.ip;
        },
      },
    },
    schema: {
      body: {
        type: 'object',
        additionalProperties: true,
        properties: {
          source: { type: 'string' },
          kind: { type: 'string' },
          message: { type: 'string' },
          stack: { type: 'string' },
          url: { type: 'string' },
          ua: { type: 'string' },
          endpoint: { type: 'string' },
          status: { type: 'number' },
          // Клиент группирует одинаковые ошибки и присылает, сколько раз
          // она повторилась. Без этого 27 одинаковых событий занимают
          // 27 слотов и шумят в логе/уведомлениях.
          count: { type: 'number' },
          group_key: { type: 'string' },
        },
      },
    },
  }, async (req, reply) => {
    try {
      const body = req.body || {};
      const source = ALLOWED_SOURCES.has(body.source) ? body.source : 'unknown';
      const kind = ALLOWED_KINDS.has(body.kind) ? body.kind : 'js';
      const message = clip(body.message || 'client error', 500) || 'client error';
      const stack = clip(body.stack, 2000);
      const url = clip(body.url, 300);
      const ua = clip(body.ua || req.headers['user-agent'], 300);
      const endpoint = clip(body.endpoint, 300);
      const status = typeof body.status === 'number' ? body.status : null;
      // count = сколько раз ошибка повторилась на клиенте за окно группировки.
      const count = Number.isFinite(body.count)
        ? Math.max(1, Math.min(MAX_COUNT, Math.floor(body.count)))
        : 1;
      const groupKey = clip(body.group_key, 120);

      const authHeader = req.headers.authorization;
      const userId = await tryDecodeOfficeUser(fastify, authHeader);
      const fieldEmployeeId = tryDecodeFieldEmployee(authHeader);

      const meta = {
        source,
        kind,
        message,
        stack,
        url,
        ua,
        endpoint,
        status,
        // count > 1 значит «эта ошибка повторилась N раз на клиенте»;
        // в логе это ОДНА строка вместо N — по ней видно реальный масштаб.
        count,
        req_id: req.id,
        ip: req.ip,
      };
      if (count > 1) meta.grouped = true;
      if (groupKey) meta.group_key = groupKey;
      if (userId) meta.user_id = userId;
      if (fieldEmployeeId) meta.field_employee_id = fieldEmployeeId;

      fastify.log.error(meta, '[client-error]');
    } catch (err) {
      // Никогда не роняем приёмник — клиенту всё равно 204
      try { fastify.log.warn({ err: err?.message }, '[client-error] ingest failed'); } catch (_) {}
    }
    return reply.code(204).send();
  });
}

module.exports = routes;
// Экспорт для тестов: ключ rate-limit и лимит проверяются без поднятия сервера.
module.exports.bucketingIdentity = bucketingIdentity;
module.exports.MAX_COUNT = MAX_COUNT;
module.exports.MAX_PER_MINUTE = 120;
