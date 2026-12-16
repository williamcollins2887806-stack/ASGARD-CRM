/**
 * Vanilla desktop client error reporter → POST /api/client-errors
 * Подключается из index.html до app.js. Не репортит 401/403 и ChunkLoadError.
 *
 * ГРУППИРОВКА (15.11.2026). Раньше каждая ошибка уходила отдельным POST.
 * Одна сломанная кнопка давала 27 запросов за 3 секунды, они упирались в
 * rate-limit приёмника (20/мин на IP, а офис за одним NAT) — 22 события
 * терялись, и в логе оставался неполный масштаб (дефект _PK3_ICO, 13.11).
 *
 * Теперь одинаковые ошибки копятся в окне GROUP_WINDOW_MS и уходят ОДНИМ
 * запросом с полем count. Ключ группировки: source|kind|message|endpoint.
 * Стек шлём только от первого экземпляра — он и опознаёт дефект.
 */
(function () {
  'use strict';
  if (window.__asgardClientErrorsInstalled) return;
  window.__asgardClientErrorsInstalled = true;

  var ENDPOINT = '/api/client-errors';
  var SOURCE = 'vanilla';

  // Окно накопления одинаковых ошибок. 10 с — компромисс: шторм успевает
  // свернуться в одну строку, но одиночная ошибка не висит полминуты.
  var GROUP_WINDOW_MS = 10000;
  // Предохранитель от бесконечного набора (например, ошибка в цикле rAF).
  var GROUP_MAX = 200;

  // key -> { body, count, firstAt, timer }
  var pending = Object.create(null);

  function isChunkLoadError(msg) {
    return /ChunkLoadError|Loading chunk [\d]+ failed|Failed to fetch dynamically imported module/i.test(String(msg || ''));
  }

  function pickToken() {
    try {
      return localStorage.getItem('asgard_token') || localStorage.getItem('field_token') || null;
    } catch (e) {
      return null;
    }
  }

  function send(json) {
    try {
      var token = pickToken();
      if (navigator.sendBeacon && !token) {
        var blob = new Blob([json], { type: 'application/json' });
        if (navigator.sendBeacon(ENDPOINT, blob)) return;
      }
      fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: 'Bearer ' + token } : {}),
        },
        body: json,
        keepalive: true,
      }).catch(function () {});
    } catch (e) { /* never throw */ }
  }

  function flush(key) {
    var slot = pending[key];
    if (!slot) return;
    delete pending[key];
    if (slot.timer) { clearTimeout(slot.timer); slot.timer = null; }
    // Единичную ошибку уже отправили сразу — повторно её не шлём.
    if (slot.repeats <= 0) return;
    var body = slot.body;
    body.count = slot.repeats + 1;   // первый экземпляр + повторы
    body.group_key = key.slice(0, 120);
    try { send(JSON.stringify(body)); } catch (e) { /* noop */ }
  }

  function flushAll() {
    Object.keys(pending).forEach(flush);
  }

  function report(kind, message, stack, extra) {
    try {
      if (isChunkLoadError(message) || isChunkLoadError(stack)) return;
      var k = kind || 'js';
      var endpoint = (extra && extra.endpoint) ? String(extra.endpoint).slice(0, 300) : '';
      var msg = String(message || 'client error').slice(0, 500);
      // Ключ: одинаковые ошибки с одной страницы сворачиваются в одну строку.
      var key = SOURCE + '|' + k + '|' + msg + '|' + endpoint;

      var slot = pending[key];
      if (slot) {
        // Эта ошибка уже была за последние GROUP_WINDOW_MS — считаем повторы.
        if (slot.repeats < GROUP_MAX) slot.repeats++;
        return;
      }

      var body = {
        source: SOURCE,
        kind: k,
        message: msg,
        stack: stack ? String(stack).slice(0, 2000) : undefined,
        url: String(window.location.href || '').slice(0, 300),
        ua: String(navigator.userAgent || '').slice(0, 300),
      };
      if (endpoint) body.endpoint = endpoint;
      if (extra && typeof extra.status === 'number') {
        if (extra.status === 401 || extra.status === 403) return;
        body.status = extra.status;
      }

      // Первый экземпляр уходит сразу — одиночная ошибка не ждёт окна.
      send(JSON.stringify(body));

      // Держим окно открытым: если ошибка повторится, повторы уйдут одной
      // строкой со счётчиком count. Так шторм из 27 штук занимает 2 запроса
      // (первый + сводка), а не 27.
      pending[key] = {
        body: body,
        repeats: 0,
        timer: setTimeout(function () { flush(key); }, GROUP_WINDOW_MS)
      };
    } catch (e) { /* never throw */ }
  }

  window.ASGARD_REPORT_CLIENT_ERROR = report;
  // При выгрузке страницы не теряем накопленное.
  window.addEventListener('pagehide', flushAll);
  window.addEventListener('beforeunload', flushAll);

  window.addEventListener('error', function (event) {
    try {
      var err = event && event.error;
      // Для SyntaxError у <script> err === null, но event.filename/lineno дают
      // URL упавшего ассета — без этого «Unexpected token '<'» (HTML вместо JS
      // из-за 404/SPA-fallback) не диагностируется (32× за 7 дней, vanilla).
      var stack = (err && err.stack) || null;
      var extra = null;
      if (!stack && event && (event.filename || event.lineno)) {
        stack = 'at ' + (event.filename || '?') + ':' + (event.lineno || 0) + ':' + (event.colno || 0);
      }
      if (event && event.filename) extra = { endpoint: String(event.filename).slice(0, 300) };
      report('js', (err && err.message) || (event && event.message) || 'window.error', stack, extra);
    } catch (e) { /* noop */ }
  });

  window.addEventListener('unhandledrejection', function (event) {
    try {
      var reason = event && event.reason;
      var message = reason instanceof Error
        ? reason.message
        : (typeof reason === 'string' ? reason : 'unhandledrejection');
      var stack = reason instanceof Error ? reason.stack : undefined;
      report('rejection', message, stack);
    } catch (e) { /* noop */ }
  });
})();
