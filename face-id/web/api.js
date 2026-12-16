/* Минимальный API-клиент стенда. Base URL выводится из пути, чтобы работать
   и под /face/ за nginx, и локально на :3301/app/. */

const path = window.location.pathname;
let base;
if (path.startsWith('/face/')) {
  // за nginx: /face/ → /face/api/v1
  base = '/face/api/v1';
} else if (path.includes('/app')) {
  // локально (uvicorn монтирует API в корень): /app/ → /
  base = path.slice(0, path.indexOf('/app'));
} else {
  base = '/api/v1';
}

export const API_BASE = base;

class ApiError extends Error {
  constructor(status, detail) {
    const msg = typeof detail === 'string' ? detail : (detail && (detail.message || detail.detail)) || JSON.stringify(detail);
    super(`${status}: ${msg}`);
    this.status = status;
    this.detail = detail;
  }
}

async function request(path, { method = 'GET', body, headers = {}, timeout = 45000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(base + path, { method, body, headers, signal: ctrl.signal });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { detail: text }; }
    if (!res.ok) throw new ApiError(res.status, data && (data.detail || data.message) || res.statusText);
    return data;
  } catch (err) {
    if (err.name === 'AbortError') throw new ApiError(0, 'Сервер не ответил за 45 секунд');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  health: () => request('/health'),
  stats: () => request('/stats'),
  employees: () => request('/employees'),
  employee: (id) => request(`/employees/${id}`),
  createEmployee(form) {
    return request('/employees', { method: 'POST', body: form });
  },
  addPhotos(id, form) {
    return request(`/employees/${id}/photos`, { method: 'POST', body: form });
  },
  deleteEmployee: (id) => request(`/employees/${id}`, { method: 'DELETE' }),
  identify(form) {
    return request('/identify', { method: 'POST', body: form, timeout: 60000 });
  },
  preview(form) {
    return request('/scan/preview', { method: 'POST', body: form, timeout: 15000 });
  },
  labSamples: (limit = 100) => request(`/lab/samples?limit=${limit}`),
  labAddSamples(form) {
    return request('/lab/samples', { method: 'POST', body: form, timeout: 90000 });
  },
  labDeleteSample: (id) => request(`/lab/samples/${id}`, { method: 'DELETE' }),
  labPromote: (id) => request(`/lab/samples/${id}/promote`, { method: 'POST' }),
  labReport: () => request('/lab/report', { timeout: 60000 }),
  labApply: (payload = {}) => request('/lab/report/apply', {
    method: 'POST',
    body: JSON.stringify(payload),
    headers: { 'Content-Type': 'application/json' },
    timeout: 60000,
  }),
  setQualityGates: (payload) => request('/admin/quality-gates', {
    method: 'PUT',
    body: JSON.stringify(payload),
    headers: { 'Content-Type': 'application/json' },
  }),
  verify(form) {
    return request('/verify', { method: 'POST', body: form, timeout: 60000 });
  },
  events: (limit = 50) => request(`/events?limit=${limit}`),
  syncEvents: (events) => request('/events/sync', {
    method: 'POST',
    body: JSON.stringify({ events }),
    headers: { 'Content-Type': 'application/json' },
  }),
  thresholds: () => request('/admin/thresholds'),
  setThresholds: (payload) => request('/admin/thresholds', {
    method: 'PUT',
    body: JSON.stringify(payload),
    headers: { 'Content-Type': 'application/json' },
  }),
  calibration: () => request('/admin/calibration'),
  purge: () => request('/admin/purge-photos', { method: 'POST' }),
};

export { ApiError };
