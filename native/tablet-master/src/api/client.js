/**
 * Клиент API планшета.
 *
 * Особенности:
 *   - токен планшета (device-token) + JWT мастера, оба нужны;
 *   - офлайн не считается ошибкой: возвращаем помеченный результат, чтобы
 *     вызывающий код поставил запись в очередь SQLite, а не «уронил» экран;
 *   - таймауты короткие: у камеры мастер не должен ждать 30 секунд.
 */

const BASE = '';

function headers(extra = {}) {
  const jwt = localStorage.getItem('tablet_jwt');
  const device = localStorage.getItem('tablet_device_token');
  return {
    ...(extra['Content-Type'] ? { 'Content-Type': extra['Content-Type'] } : {}),
    ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
    ...(device ? { 'X-Device-Token': device } : {}),
    ...extra,
  };
}

export class OfflineError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OfflineError';
    this.offline = true;
  }
}

async function request(path, { method = 'GET', body, timeout = 8000, raw = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: headers(body && !raw ? { 'Content-Type': 'application/json' } : {}),
      body: body ? (raw ? body : JSON.stringify(body)) : undefined,
      signal: controller.signal,
    });

    if (res.status === 304) return { notModified: true };

    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = { raw: text }; }

    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || `HTTP ${res.status}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  } catch (e) {
    // AbortError и сетевые сбои — это офлайн, а не «сервер сломался».
    if (e.name === 'AbortError' || e.name === 'TypeError' || !navigator.onLine) {
      throw new OfflineError(e.message || 'Нет связи');
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  // ── авторизация ────────────────────────────────────────────────────────
  login: (login, password) => request('/api/auth/login', {
    method: 'POST', body: { login, password }, timeout: 10000,
  }),

  me: () => request('/api/auth/me'),

  // ── данные объекта ─────────────────────────────────────────────────────
  brigade: (workId, version) => request(
    `/api/attendance/brigade?work_id=${workId}&model_id=arcface-mbf-112`
    + (version !== null && version !== undefined ? `&version=${version}` : '')
  ),

  geofence: (workId) => request(`/api/pm/attendance/geo/${workId}`),

  health: () => request('/api/attendance/health'),

  // ── распознавание ──────────────────────────────────────────────────────
  /**
   * Кадр на серверное распознавание.
   * В вебе это единственный путь (ADR-9). В APK сначала пробуем нативный
   * плагин и сюда идём только если сети хватает и нужна досверка.
   */
  identify: async (workId, base64) => {
    const form = new FormData();
    form.append('work_id', String(workId));
    form.append('model_id', 'arcface-mbf-112');
    const blob = await (await fetch(`data:image/jpeg;base64,${base64}`)).blob();
    form.append('photo', blob, 'frame.jpg');
    return request('/api/attendance/identify', {
      method: 'POST', body: form, raw: true, timeout: 15000,
    });
  },

  // ── отметки ────────────────────────────────────────────────────────────
  sendMarks: (marks) => request('/api/attendance/marks/batch', {
    method: 'POST', body: { marks }, timeout: 15000,
  }),

  markStatus: (uuid) => request(`/api/attendance/marks/${uuid}`),

  earlyLeave: (payload) => request('/api/attendance/early-leave', {
    method: 'POST', body: payload, timeout: 10000,
  }),

  // ── алкотест ───────────────────────────────────────────────────────────
  alcoTicket: (payload) => request('/api/attendance/alco/ticket', {
    method: 'POST', body: payload,
  }),

  useTicket: (payload) => request('/api/attendance/alco/use-ticket', {
    method: 'POST', body: payload,
  }),

  alcoResult: (payload) => request('/api/attendance/alco/result', {
    method: 'POST', body: payload,
  }),

  // ── табель ─────────────────────────────────────────────────────────────
  timesheet: (workId, month) => request(`/api/pm/timesheet?work_id=${workId}&month=${month}`),
};

export default api;
