/**
 * reportClientError — fire-and-forget отправка JS/API ошибок на /api/client-errors.
 * sendBeacon предпочтителен (не блокирует unload); fallback — fetch keepalive.
 * Не репортит 401/403 и ChunkLoadError.
 *
 * ГРУППИРОВКА (15.11.2026). См. комментарий в public/assets/js/client-error-log.js:
 * одинаковые ошибки за 10 с сворачиваются в один запрос с полем count, чтобы
 * шторм повторов не упирался в rate-limit и не терял события. Для мобилки
 * это особенно важно: телефон на 3G шлёт запросы дорого, а лимит на IP
 * делится между всеми работниками за одним операторским NAT.
 */

const ENDPOINT = '/api/client-errors';

const GROUP_WINDOW_MS = 10000;
const GROUP_MAX = 200;

const pending = new Map();

function isChunkLoadError(msg) {
  const s = String(msg || '');
  return /ChunkLoadError|Loading chunk [\d]+ failed|Failed to fetch dynamically imported module/i.test(s);
}

function pickToken() {
  try {
    return localStorage.getItem('field_token') || localStorage.getItem('asgard_token') || null;
  } catch {
    return null;
  }
}

function send(json) {
  try {
    const token = pickToken();
    // sendBeacon не умеет кастомные заголовки — без токена ок (auth optional)
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function' && !token) {
      const blob = new Blob([json], { type: 'application/json' });
      if (navigator.sendBeacon(ENDPOINT, blob)) return;
    }
    fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: json,
      keepalive: true,
    }).catch(() => {});
  } catch { /* noop */ }
}

function flush(key) {
  const slot = pending.get(key);
  if (!slot) return;
  pending.delete(key);
  if (slot.timer) clearTimeout(slot.timer);
  if (slot.repeats <= 0) return;
  const body = { ...slot.body, count: slot.repeats + 1, group_key: key.slice(0, 120) };
  send(JSON.stringify(body));
}

function flushAll() {
  for (const key of Array.from(pending.keys())) flush(key);
}

/**
 * @param {{ source: 'm'|'v2'|'vanilla', kind: 'js'|'rejection'|'boundary'|'api', message?: string, stack?: string, endpoint?: string, status?: number }} payload
 */
export function reportClientError(payload) {
  try {
    if (!payload || typeof payload !== 'object') return;
    const status = payload.status;
    if (status === 401 || status === 403) return;
    if (isChunkLoadError(payload.message) || isChunkLoadError(payload.stack)) return;

    const source = payload.source || 'm';
    const kind = payload.kind || 'js';
    const message = String(payload.message || 'client error').slice(0, 500);
    const endpoint = payload.endpoint ? String(payload.endpoint).slice(0, 300) : '';
    const key = `${source}|${kind}|${message}|${endpoint}`;

    const existing = pending.get(key);
    if (existing) {
      if (existing.repeats < GROUP_MAX) existing.repeats++;
      return;
    }

    const body = {
      source,
      kind,
      message,
      stack: payload.stack ? String(payload.stack).slice(0, 2000) : undefined,
      url: typeof window !== 'undefined' ? String(window.location.href || '').slice(0, 300) : undefined,
      ua: typeof navigator !== 'undefined' ? String(navigator.userAgent || '').slice(0, 300) : undefined,
      endpoint: endpoint || undefined,
      status: typeof status === 'number' ? status : undefined,
    };

    send(JSON.stringify(body));

    pending.set(key, {
      body,
      repeats: 0,
      timer: setTimeout(() => flush(key), GROUP_WINDOW_MS),
    });
  } catch { /* noop */ }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushAll);
  window.addEventListener('beforeunload', flushAll);
}

export function installGlobalErrorListeners(source) {
  if (typeof window === 'undefined') return;
  if (window.__asgardClientErrorsInstalled) return;
  window.__asgardClientErrorsInstalled = true;

  window.addEventListener('error', (event) => {
    try {
      const err = event?.error;
      reportClientError({
        source,
        kind: 'js',
        message: err?.message || event?.message || 'window.error',
        stack: err?.stack,
      });
    } catch { /* noop */ }
  });

  window.addEventListener('unhandledrejection', (event) => {
    try {
      const reason = event?.reason;
      const message = reason instanceof Error
        ? reason.message
        : (typeof reason === 'string' ? reason : 'unhandledrejection');
      const stack = reason instanceof Error ? reason.stack : undefined;
      reportClientError({ source, kind: 'rejection', message, stack });
    } catch { /* noop */ }
  });
}

export default reportClientError;
