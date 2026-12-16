'use strict';

/**
 * Command Center TV — API для Android TV киоска.
 *
 * Auth:
 *  - X-CC-TV-Token = env CC_TV_TOKEN (legacy)
 *  - или JWT typ=cc_tv после логина / QR-pairing
 *
 * Pairing:
 *  POST /tv-pair/start   → code + QR
 *  GET  /tv-pair/status  → poll с ТВ
 *  POST /tv-pair/approve → директор с телефона
 *  POST /tv-login        → логин/пароль прямо на ТВ
 */

const {
  buildCommandCenterSnapshot,
  buildCommandCenterEvents
} = require('../services/command-center-snapshot');
const tvAuth = require('../services/command-center-tv-auth');

module.exports = async function commandCenterTvRoutes(fastify) {
  const db = fastify.db;

  // ── login / пароль на ТВ ────────────────────────────────────────────
  fastify.post('/tv-login', {
    config: { rateLimit: { max: 8, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    const login = String(request.body?.login || '').trim();
    const password = String(request.body?.password || '');
    if (!login || !password) {
      return reply.code(400).send({ error: 'Укажите логин и пароль' });
    }
    const res = await tvAuth.verifyPasswordLogin(db, login, password);
    if (!res.ok) return reply.code(res.code).send({ error: res.error });
    const token = tvAuth.signTvToken(fastify, res.user);
    return { status: 'ok', token, user: res.user };
  });

  // ── QR pairing: старт ───────────────────────────────────────────────
  fastify.post('/tv-pair/start', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    const origin = tvAuth.publicOriginFromRequest(request);
    const started = tvAuth.startPairSession({ publicOrigin: origin });
    let qrDataUrl = null;
    try {
      const QRCode = require('qrcode');
      qrDataUrl = await QRCode.toDataURL(started.approveUrl, {
        width: 360,
        margin: 1,
        color: { dark: '#0A0E18', light: '#FFFFFF' }
      });
    } catch (err) {
      request.log.warn({ err }, 'cc-tv qrcode unavailable');
    }
    return { ...started, qrDataUrl };
  });

  // ── QR pairing: статус для ТВ ───────────────────────────────────────
  fastify.get('/tv-pair/status', {
    config: { rateLimit: { max: 120, timeWindow: '1 minute' } }
  }, async (request) => {
    const code = String(request.query?.code || '').trim().toUpperCase();
    if (!code) return { status: 'expired' };
    return tvAuth.consumePair(code);
  });

  // ── QR pairing: approve с телефона ──────────────────────────────────
  fastify.post('/tv-pair/approve', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    const code = String(request.body?.code || '').trim().toUpperCase();
    if (!code) return reply.code(400).send({ error: 'Нет кода' });

    let user = null;

    // 1) Bearer JWT из CRM (даже без pinVerified — pairing отдельный контур)
    const authHdr = String(request.headers.authorization || '');
    if (/^Bearer\s+/i.test(authHdr)) {
      try {
        const payload = await fastify.jwt.verify(authHdr.replace(/^Bearer\s+/i, ''));
        if (payload?.id && tvAuth.isTvRole(payload.role)) {
          user = {
            id: payload.id,
            login: payload.login,
            name: payload.name,
            role: payload.role,
            email: payload.email
          };
        } else if (payload?.id) {
          return reply.code(403).send({ error: 'Нужна роль директора или администратора' });
        }
      } catch (_) { /* fall through to password */ }
    }

    // 2) Логин/пароль на странице pairing
    if (!user) {
      const login = String(request.body?.login || '').trim();
      const password = String(request.body?.password || '');
      if (!login || !password) {
        return reply.code(401).send({ error: 'Войдите логином и паролем директора/админа' });
      }
      const res = await tvAuth.verifyPasswordLogin(db, login, password);
      if (!res.ok) return reply.code(res.code).send({ error: res.error });
      user = res.user;
    }

    const token = tvAuth.signTvToken(fastify, user);
    const approved = tvAuth.approvePair(code, { token, user });
    if (!approved.ok) return reply.code(410).send({ error: approved.error });
    return { status: 'ok', code: approved.code, user };
  });

  // ── данные ──────────────────────────────────────────────────────────
  fastify.get('/tv-snapshot', async (request, reply) => {
    if (!(await tvAuth.assertTvAccess(fastify, request, reply))) return;
    reply.header('Cache-Control', 'no-store');
    try {
      return await buildCommandCenterSnapshot(db);
    } catch (err) {
      request.log.error({ err }, 'command-center tv-snapshot');
      return reply.code(500).send({ error: 'snapshot_failed', message: err.message });
    }
  });

  fastify.get('/tv-events', async (request, reply) => {
    if (!(await tvAuth.assertTvAccess(fastify, request, reply))) return;
    reply.header('Cache-Control', 'no-store');
    try {
      const since = request.query?.since || null;
      return await buildCommandCenterEvents(db, since);
    } catch (err) {
      request.log.error({ err }, 'command-center tv-events');
      return reply.code(500).send({ error: 'events_failed', message: err.message });
    }
  });
};
