'use strict';

/**
 * Auth для Чертога (Android TV):
 * - shared secret CC_TV_TOKEN (legacy)
 * - JWT typ=cc_tv после логина / QR-pairing
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const TV_ROLES = new Set(['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV']);
const PAIR_TTL_MS = 5 * 60 * 1000;
const pairs = new Map(); // code -> session

function isTvRole(role) {
  return TV_ROLES.has(String(role || ''));
}

function cleanExpiredPairs() {
  const now = Date.now();
  for (const [code, p] of pairs) {
    if (p.expiresAt <= now) pairs.delete(code);
  }
}

function makePairCode() {
  // 8 символов без неоднозначных O/0/I/1
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

function startPairSession({ publicOrigin }) {
  cleanExpiredPairs();
  let code = makePairCode();
  while (pairs.has(code)) code = makePairCode();
  const expiresAt = Date.now() + PAIR_TTL_MS;
  const session = {
    code,
    status: 'pending', // pending | approved | consumed
    createdAt: Date.now(),
    expiresAt,
    token: null,
    user: null
  };
  pairs.set(code, session);
  const approvePath = `/command-center-tv/pair.html?c=${encodeURIComponent(code)}`;
  const approveUrl = publicOrigin
    ? `${String(publicOrigin).replace(/\/$/, '')}${approvePath}`
    : approvePath;
  return {
    code,
    expiresAt: new Date(expiresAt).toISOString(),
    expiresInSec: Math.floor(PAIR_TTL_MS / 1000),
    approveUrl,
    approvePath
  };
}

function getPair(code) {
  cleanExpiredPairs();
  const p = pairs.get(String(code || '').trim().toUpperCase());
  if (!p) return null;
  if (p.expiresAt <= Date.now()) {
    pairs.delete(p.code);
    return null;
  }
  return p;
}

function approvePair(code, { token, user }) {
  const p = getPair(code);
  if (!p) return { ok: false, error: 'Код устарел или не найден' };
  if (p.status === 'approved' || p.status === 'consumed') {
    return { ok: false, error: 'Код уже использован' };
  }
  p.status = 'approved';
  p.token = token;
  p.user = user;
  return { ok: true, code: p.code };
}

function consumePair(code) {
  const p = getPair(code);
  if (!p) return { status: 'expired' };
  if (p.status === 'pending') {
    return {
      status: 'pending',
      expiresAt: new Date(p.expiresAt).toISOString(),
      expiresInSec: Math.max(0, Math.floor((p.expiresAt - Date.now()) / 1000))
    };
  }
  if (p.status === 'approved') {
    const out = {
      status: 'approved',
      token: p.token,
      user: p.user
    };
    p.status = 'consumed';
    pairs.delete(p.code);
    return out;
  }
  return { status: 'expired' };
}

function signTvToken(fastify, user) {
  return fastify.jwt.sign({
    typ: 'cc_tv',
    id: user.id,
    login: user.login,
    name: user.name,
    role: user.role,
    pinVerified: true,
    is_huginn_guest: false
  }, { expiresIn: '90d' });
}

async function findUserByLogin(db, login) {
  const { rows } = await db.query(
    'SELECT id, login, name, email, role, is_active, password_hash FROM users WHERE LOWER(login) = LOWER($1) OR LOWER(email) = LOWER($1)',
    [login]
  );
  return rows[0] || null;
}

async function verifyPasswordLogin(db, login, password) {
  const user = await findUserByLogin(db, login);
  if (!user || !user.is_active) {
    return { ok: false, error: 'Неверный логин или пароль', code: 401 };
  }
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return { ok: false, error: 'Неверный логин или пароль', code: 401 };
  if (!isTvRole(user.role)) {
    return { ok: false, error: 'Нужна роль директора или администратора', code: 403 };
  }
  return {
    ok: true,
    user: {
      id: user.id,
      login: user.login,
      name: user.name,
      email: user.email,
      role: user.role
    }
  };
}

/**
 * Accept shared secret OR JWT typ=cc_tv with TV role.
 */
async function assertTvAccess(fastify, request, reply) {
  const got = String(
    request.headers['x-cc-tv-token'] ||
    request.headers['authorization']?.replace(/^Bearer\s+/i, '') ||
    request.query?.token ||
    ''
  ).trim();
  if (!got) {
    reply.code(401).send({ error: 'unauthorized', message: 'Нужен вход на Чертог' });
    return false;
  }

  const shared = String(process.env.CC_TV_TOKEN || '').trim();
  if (shared && got === shared) return true;

  try {
    const payload = await fastify.jwt.verify(got);
    if (payload?.typ !== 'cc_tv') {
      reply.code(401).send({ error: 'unauthorized', message: 'Неверный тип токена' });
      return false;
    }
    if (!isTvRole(payload.role)) {
      reply.code(403).send({ error: 'forbidden', message: 'Недостаточно прав' });
      return false;
    }
    request.tvUser = payload;
    return true;
  } catch (_) {
    reply.code(401).send({ error: 'unauthorized', message: 'Сессия истекла — войдите снова' });
    return false;
  }
}

function publicOriginFromRequest(request) {
  const xfProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const xfHost = String(request.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = xfHost || request.headers.host || 'asgard-crm.ru';
  const proto = xfProto || (request.protocol === 'https' ? 'https' : 'https');
  return `${proto}://${host}`;
}

module.exports = {
  TV_ROLES,
  isTvRole,
  startPairSession,
  getPair,
  approvePair,
  consumePair,
  signTvToken,
  verifyPasswordLogin,
  assertTvAccess,
  publicOriginFromRequest
};
