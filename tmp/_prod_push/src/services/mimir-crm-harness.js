'use strict';
/**
 * mimir-crm-harness.js — вызов любых адресов CRM от имени пользователя чата.
 *
 * ── Идея (15.12.2026) ───────────────────────────────────────────────────
 * «Мимир может всё, что может пользователь.» Значит не нужно писать новый
 * инструмент на каждый экран: Мимир вызывает ТОТ ЖЕ роут, что кнопка в UI,
 * с ТЕМ ЖЕ JWT. Права проверяют `requireRoles` и `requirePermission` роута —
 * ровно те же, что для человека. Если человек не видит вкладку, Мимир
 * получит 403 и честно скажет об этом.
 *
 * ── Почему через inject, а не fetch ─────────────────────────────────────
 * `fastify.inject` идёт через тот же роутинг и хук-цепочку, минуя сеть:
 * быстрее, без порта и без «а сервер ли сейчас слушает». Схема уже
 * проверена на живом коде — так работают `send_letter` и создание ТКП.
 *
 * ── Чего здесь нет ──────────────────────────────────────────────────────
 * Нет своей проверки прав. Дублировать её здесь значило бы завести второй
 * источник истины и снова получить расхождение, как со `SEE_ALL_ROLES`.
 * Harness — транспорт, не охранник.
 */
const manifest = require('./mimir-crm-manifest');

/** Потолок ответа в символах: ответ роута может быть мегабайтным. */
const MAX_RESPONSE_CHARS = parseInt(process.env.MIMIR_CRM_MAX_CHARS || '60000', 10);

/** Заголовки, которые нельзя пробрасывать от модели. */
const BLOCKED_HEADERS = new Set(['host', 'content-length', 'connection', 'accept-encoding']);

/**
 * Усечь ответ с честным маркером.
 * Молчаливый обрез здесь был бы тем же дефектом, что и в документах:
 * модель решила бы, что данных больше нет.
 */
function clipBody(text, limit) {
  const s = String(text == null ? '' : text);
  const lim = Number(limit) > 0 ? Number(limit) : MAX_RESPONSE_CHARS;
  if (s.length <= lim) return { body: s, truncated: false, total: s.length };
  return {
    body: s.slice(0, lim)
      + '\n…[обрезано: показано ' + lim + ' из ' + s.length
      + ' символов. Уточни запрос (фильтры/limit) или попроси выгрузку]',
    truncated: true,
    total: s.length
  };
}

/**
 * Человеческое описание каталога для `crm_discover`.
 *
 * Модель не должна получать простыню из 60 строк — иначе она тратит ход на
 * чтение каталога вместо работы. Отдаём компактно: модуль → что умеет.
 *
 * @param {{module?:string, query?:string, role?:string}} args
 * @returns {string}
 */
function discover(args) {
  const a = args || {};
  const module = String(a.module || '').trim();
  const query = String(a.query || '').trim().toLowerCase();
  const role = String(a.role || '').toUpperCase();

  let rows = manifest.byModule(module);
  // ── Подсказка по роли (15.12.2026) ────────────────────────────────────
  // Адрес с `roles` под другой ролью всё равно вернёт 403 — это делает роут.
  // Показывать его модели значит провоцировать холостой вызов и вопрос РП
  // «почему не работает». Скрываем то, что заведомо закрыто.
  if (role) {
    rows = rows.filter((r) => !Array.isArray(r.roles) || r.roles.includes(role));
  }
  if (query) {
    rows = rows.filter((r) => (r.label + ' ' + r.id + ' ' + r.path).toLowerCase().includes(query));
  }
  if (!rows.length) {
    return 'В каталоге нет подходящих адресов. Доступные модули: '
      + manifest.MODULES.join(', ')
      + '. Уточни module или query.';
  }

  const lines = ['Доступные действия CRM (' + rows.length + '):'];
  for (const r of rows) {
    lines.push('• ' + r.id + ' — ' + r.label
      + ' [' + r.method + ' ' + r.path + ']'
      + (r.write ? ' — ИЗМЕНЯЕТ данные, нужно подтверждение РП' : ''));
    if (r.params) {
      const keys = Object.keys(r.params);
      if (keys.length) {
        lines.push('    параметры: ' + keys.map((k) => k + ' (' + r.params[k] + ')').join('; '));
      }
    }
  }
  lines.push('');
  lines.push('Вызов: crm_call(id="<строка выше>", id_объекта..., параметры...).');
  return lines.join('\n');
}

/**
 * Выполнить адрес манифеста от имени пользователя.
 *
 * @param {object} p
 * @param {object} p.server — экземпляр Fastify (для inject)
 * @param {string} p.token — JWT пользователя чата
 * @param {string} p.id — id записи манифеста
 * @param {object} [p.params] — значения для пути и query
 * @param {object} [p.body] — тело для write-запросов
 * @param {number} [p.limit] — потолок ответа
 * @returns {Promise<{ok:boolean, status:number, text:string, truncated:boolean,
 *                    entry:object|null, error?:string}>}
 */
async function call(p) {
  const o = p || {};
  const entry = manifest.getEntry(o.id);
  if (!entry) {
    return {
      ok: false, status: 0, text: '', truncated: false, entry: null,
      error: 'нет такого действия в каталоге: «' + String(o.id || '') + '». '
        + 'Найди нужное через crm_discover.'
    };
  }
  const server = o.server;
  if (!server || typeof server.inject !== 'function') {
    return {
      ok: false, status: 0, text: '', truncated: false, entry,
      error: 'вызов недоступен — сервер не передан в инструмент'
    };
  }

  const resolved = manifest.resolvePath(entry, o.params);
  if (resolved.missing.length) {
    return {
      ok: false, status: 0, text: '', truncated: false, entry,
      error: 'не хватает параметров: ' + resolved.missing.join(', ')
        + '. Смотри описание действия (' + entry.id + ').'
    };
  }

  // Query string собираем сами: inject принимает url целиком.
  const qs = Object.keys(resolved.query).length
    ? '?' + Object.keys(resolved.query)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(resolved.query[k]))
      .join('&')
    : '';

  const headers = { authorization: 'Bearer ' + (o.token || '') };
  const req = {
    method: entry.method,
    url: resolved.path + qs,
    headers
  };

  // Тело — только для методов, которые его принимают.
  if (o.body && typeof o.body === 'object' && entry.method !== 'GET') {
    req.payload = o.body;
    headers['content-type'] = 'application/json';
  }

  let resp;
  try {
    resp = await server.inject(req);
  } catch (e) {
    return {
      ok: false, status: 0, text: '', truncated: false, entry,
      error: 'вызов не выполнен: ' + String(e && e.message || 'ошибка').slice(0, 200)
    };
  }

  const status = Number(resp && resp.statusCode) || 0;
  const clipped = clipBody(resp && resp.body, o.limit);
  const ok = status >= 200 && status < 400;

  let text = clipped.body;
  if (!ok) {
    // 401/403 — это права, а не сбой. Модель должна сказать это РП прямо,
    // а не «не удалось выполнить» с попыткой обойти через SQL.
    if (status === 401 || status === 403) {
      text = 'Нет доступа (' + status + '): под вашей ролью это действие в '
        + 'интерфейсе тоже недоступно.\n' + text;
    } else if (status >= 500) {
      text = 'Ошибка сервера (' + status + '). Это не права — это сбой, скажи РП.\n' + text;
    }
  }

  return { ok, status, text, truncated: clipped.truncated, entry };
}

/**
 * Проверить манифест против живого Fastify: каждый путь должен существовать.
 *
 * Ищет по таблице роутов (`server.printRoutes`) и по факту вызова с
 * подставленными пробными значениями. Второй способ дороже, зато ловит
 * случай, когда путь есть, но требует иных параметров.
 *
 * @param {object} server
 * @param {string} token
 * @returns {Promise<{total:number, ok:number, missing:Array, problems:Array}>}
 */
async function checkManifest(server, token) {
  const out = { total: manifest.MANIFEST.length, ok: 0, missing: [], problems: [] };
  if (!server || typeof server.inject !== 'function') {
    out.problems.push('сервер недоступен — проверка не выполнена');
    return out;
  }

  let routeTable = '';
  try { routeTable = String(server.printRoutes ? server.printRoutes() : ''); } catch (_) { routeTable = ''; }

  for (const entry of manifest.MANIFEST) {
    // Подставляем пробные значения: 1 для числовых сегментов.
    const probe = manifest.resolvePath(entry, { id: '1' });
    const basePath = probe.path.replace(/\/:([a-z_][a-z0-9_]*)/gi, '/1');

    // 404 в таблице роутов — путь не зарегистрирован (метод не проверяем
    // здесь: printRoutes группирует по методу не всегда однозначно).
    const leaf = basePath.replace(/^\/api\//, '').split('?')[0];
    const knownPath = routeTable.includes(leaf.split('/1')[0]) || routeTable.includes(leaf);
    if (routeTable && !knownPath) {
      out.missing.push({ id: entry.id, path: entry.path, reason: 'путь не найден в роутере' });
      continue;
    }

    // Фактический вызов: любой ответ кроме 404 подтверждает, что маршрут есть.
    try {
      const resp = await server.inject({
        method: entry.method,
        url: basePath,
        headers: { authorization: 'Bearer ' + (token || '') }
      });
      const st = Number(resp && resp.statusCode) || 0;
      if (st === 404) {
        out.missing.push({ id: entry.id, path: entry.path, reason: 'HTTP 404' });
      } else {
        out.ok += 1;
      }
    } catch (e) {
      out.problems.push({ id: entry.id, error: String(e && e.message || 'ошибка').slice(0, 160) });
    }
  }
  return out;
}

module.exports = {
  MAX_RESPONSE_CHARS,
  discover,
  call,
  checkManifest,
  clipBody,
  // Для тестов: не создаём второй экземпляр манифеста.
  manifest
};
