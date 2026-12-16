/**
 * Ting TV — нативный клиент зала на React Native.
 *
 * Зачем отдельный клиент: WebView на Android TV открывает микрофон, но
 * получает цифровую тишину (логи с телека: «MIC published» → «MIC level=0.0000»).
 * Это ограничение системного WebView, а не нашего кода. React Native — нативный
 * процесс, звук идёт через AudioRecord, как у TrueConf.
 */

export const API_BASE = 'https://asgard-crm.ru';

/* Цвета и типографика живут в theme.js: раньше они были скопированы и здесь,
   и два набора начали расходиться. */

/* D-466: HALL_MODES, hallModeFor и gridFor удалены. Раскладку зала теперь
   считает src/layout.js по схемам заказчика (закреплённый спикер + профиль ТВ
   + список), а прежняя модель «сетка N колонок» больше не используется.
   Функции были мёртвым кодом после перевода Hall на layoutFor. */

/** Запрос к бэкенду. Токен и PIN передаются в теле, не в URL. */
export async function apiPost(path, body) {
  const res = await fetch(API_BASE + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* не JSON */ }
  if (!res.ok) {
    const msg = (json && (json.error || json.message)) || ('HTTP ' + res.status);
    throw new Error(msg);
  }
  return json || {};
}

export async function apiGet(path) {
  const res = await fetch(API_BASE + path);
  let json = null;
  try { json = await res.json(); } catch (_) { /* не JSON */ }
  if (!res.ok) {
    const msg = (json && (json.error || json.message)) || ('HTTP ' + res.status);
    throw new Error(msg);
  }
  return json || {};
}

export const ENDPOINTS = {
  meta: (code) => '/api/thing/public/' + encodeURIComponent(code),
  lobbyStatus: (code) => '/api/thing/public/' + encodeURIComponent(code) + '/lobby-status',
  guestToken: (code) => '/api/thing/public/' + encodeURIComponent(code) + '/guest-token',
  leave: (code) => '/api/thing/public/' + encodeURIComponent(code) + '/leave',
  clientLog: (code) => '/api/thing/public/' + encodeURIComponent(code) + '/client-log',
};
