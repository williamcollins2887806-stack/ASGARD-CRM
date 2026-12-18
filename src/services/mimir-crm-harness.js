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
  const includeService = a.service === true || a.includeService === true;

  // ── Каталог разросся до ~1953 адресов: не вываливаем его целиком ──────
  // Без module и без query отдаём СПИСОК МОДУЛЕЙ со счётчиками — как
  // оглавление книги. Модель сначала выбирает модуль, потом смотрит
  // адреса. Иначе на один запрос «что умеешь» уходил бы ход на 1953 строки.
  if (!module && !query) {
    return moduleIndex(role);
  }

  let rows = manifest.byModule(module);
  // ── Подсказка по роли (15.12.2026) ────────────────────────────────────
  // Адрес с `roles` под другой ролью всё равно вернёт 403 — это делает роут.
  // Показывать его модели значит провоцировать холостой вызов и вопрос РП
  // «почему не работает». Скрываем то, что заведомо закрыто.
  if (role) {
    rows = rows.filter((r) => !Array.isArray(r.roles) || r.roles.includes(role));
  }
  // Сантехнику (выгрузки/рендеры) по умолчанию не показываем: это не
  // действия РП, а внутренние адреса. Запросить можно явно.
  if (!includeService) {
    rows = rows.filter((r) => !r.service);
  }
  if (query) {
    rows = rows.filter((r) => (r.label + ' ' + r.id + ' ' + r.path + ' ' + r.method)
      .toLowerCase().includes(query));
  }
  if (!rows.length) {
    return 'В каталоге нет подходящих адресов по запросу «' + (query || module) + '». '
      + 'Вызови crm_discover без аргументов — покажет модули со счётчиками.';
  }

  const CAP = 80;
  const shown = rows.slice(0, CAP);
  const lines = ['Доступные действия CRM' + (module ? ' — модуль ' + module : '')
    + ' (' + rows.length + '):'];
  for (const r of shown) {
    lines.push('• ' + r.id + ' — ' + (r.core ? r.label : r.method + ' ' + r.path)
      + ' [' + r.method + ' ' + r.path + ']'
      + (r.write ? ' — ИЗМЕНЯЕТ данные, нужно подтверждение РП' : ''));
    if (r.params) {
      const keys = Object.keys(r.params);
      if (keys.length) {
        lines.push('    параметры: ' + keys.map((k) => k + ' (' + r.params[k] + ')').join('; '));
      }
    }
  }
  if (rows.length > shown.length) {
    lines.push('…и ещё ' + (rows.length - shown.length)
      + ' адресов в этом модуле — уточни query (например query="items" или "stats").');
  }
  lines.push('');
  lines.push('Вызов: crm_call(id="<строка выше>", params={...}) '
    + 'или crm_call(path="/api/...", method="POST", body={...}).');
  return lines.join('\n');
}

/**
 * Оглавление каталога: модули со счётчиками.
 *
 * Показывает только модули с действиями (сантехника — отдельным счётчиком),
 * чтобы модель видела «что умеет система», а не 112 строк с цифрами 1.
 *
 * @param {string} [role]
 * @returns {string}
 */
function moduleIndex(role) {
  const all = manifest.MANIFEST.filter((r) => !Array.isArray(r.roles) || !role || r.roles.includes(role));
  const byMod = new Map();
  for (const r of all) {
    if (!byMod.has(r.module)) byMod.set(r.module, { total: 0, actions: 0, service: 0, write: 0 });
    const m = byMod.get(r.module);
    m.total += 1;
    if (r.service) m.service += 1; else m.actions += 1;
    if (r.write) m.write += 1;
  }
  const rows = Array.from(byMod.entries())
    .map(([name, c]) => ({ name, ...c }))
    .sort((a, b) => b.actions - a.actions || (a.name < b.name ? -1 : 1));

  const lines = ['Модули CRM (' + rows.length + '). '
    + 'Вызови crm_discover(module="имя") — покажу адреса модуля:', ''];
  for (const m of rows) {
    lines.push('• ' + m.name + ' — действий ' + m.actions
      + (m.write ? ', из них с записью ' + m.write : '')
      + (m.service ? ' (+служебных ' + m.service + ')' : ''));
  }
  lines.push('');
  lines.push('Поиск по всем модулям: crm_discover(query="задачи") '
    + 'или crm_discover(query="статистика").');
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
  // ── Поиск адреса: по id ядра ИЛИ по пути (16.12.2026) ──────────────────
  // `path` нужен для адресов, которых нет в ядре (их 1889 из 1953): модель
  // может позвать конкретный путь прямо из результата crm_discover или
  // найти шаблон `/api/tasks/:id` по реальному `/api/tasks/42`.
  let entry = manifest.getEntry(o.id);
  if (!entry && o.path) {
    entry = manifest.findByPath(o.method || 'GET', o.path);
  }
  if (!entry) {
    // Подсказка ближайших совпадений: модель часто ошибается в имени модуля,
    // а не в самой концепции. Лучше показать похожее, чем «не найдено».
    const hint = [];
    const q = String(o.id || o.path || '').toLowerCase().replace(/[^a-zа-я0-9]+/gi, ' ').trim();
    if (q) {
      const words = q.split(/\s+/).filter((w) => w.length > 2);
      for (const m of manifest.MANIFEST) {
        const hay = (m.path + ' ' + m.module + ' ' + (m.label || '')).toLowerCase();
        if (words.some((w) => hay.includes(w))) hint.push(m.id + ' (' + m.method + ' ' + m.path + ')');
        if (hint.length >= 5) break;
      }
    }
    return {
      ok: false, status: 0, text: '', truncated: false, entry: null,
      error: 'нет такого действия: «' + String(o.id || o.path || '') + '». '
        + (hint.length
          ? 'Похожие: ' + hint.join('; ') + '. '
          : '')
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

  // ── Вызов по конкретному пути (`path: '/api/tasks/42'`) ────────────────
  // Шаблон найден как `/api/tasks/:id`, но значение `42` уже в самом пути:
  // спрашивать параметр `id` нельзя, иначе вызов упадёт на «не хватает
  // параметров» при живом адресе. Разделяем путь и query, `:param` оставляем
  // только для вызова по id-шаблону.
  const concretePath = o.path && !/:[a-z_]/i.test(String(o.path)) ? String(o.path) : null;
  const method = String(entry.method || 'GET').toUpperCase();
  const takesBody = method !== 'GET' && method !== 'HEAD';
  const resolved = concretePath
    ? (() => {
      const qIndex = concretePath.indexOf('?');
      const pOnly = qIndex >= 0 ? concretePath.slice(0, qIndex) : concretePath;
      const qs = qIndex >= 0 ? concretePath.slice(qIndex + 1) : '';
      const query = {};
      const body = {};
      if (qs) {
        qs.split('&').forEach((pair) => {
          const [k, v] = pair.split('=');
          if (k) query[decodeURIComponent(k)] = decodeURIComponent(v || '');
        });
      }
      // Остальные переданные параметры: write → в тело, read → в query.
      const pp = o.params || {};
      Object.keys(pp).forEach((k) => {
        if (pOnly.includes(':' + k)) return;
        if (pp[k] == null || pp[k] === '') return;
        if (takesBody) body[k] = pp[k];
        else if (!(k in query)) query[k] = pp[k];
      });
      return { path: pOnly, query, body, missing: [] };
    })()
    : manifest.resolvePath(entry, o.params);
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

  // ── Тело: params (не ушедшие в путь) + явный body (главнее) ────────────
  // Раньше тело собиралось ТОЛЬКО из o.body, а params не-GET выбрасывались —
  // модель звала `crm_call(id, params={...})` и получала пустое тело (беседы
  // 1275/1276, 16.12.2026). Теперь оба источника мёржатся.
  if (takesBody) {
    const mergedBody = Object.assign(
      {},
      (resolved.body && typeof resolved.body === 'object') ? resolved.body : {},
      (o.body && typeof o.body === 'object') ? o.body : {}
    );
    if (Object.keys(mergedBody).length) {
      req.payload = mergedBody;
      headers['content-type'] = 'application/json';
    }
  }

  // ── Проверка за собой (16.12.2026) ─────────────────────────────────────
  // Мимир не видит кода и ошибки валидации: роут отвечает 200 даже когда
  // тело потеряно (`save_draft` вместо `finalize_reject`). Поэтому для
  // write-адресов харнесс сам читает состояние до/после и добавляет вердикт.
  // Это код, а не просьба «быть внимательнее» к модели.
  const readback = (method !== 'GET' && method !== 'HEAD' && !o.noReadback)
    ? resolveReadback(entry, resolved.path)
    : null;
  let beforeSnap = null;
  if (readback && readback.mode === 'same-path') {
    try { beforeSnap = await readJson(server, readback.path, o.token); } catch (_) { beforeSnap = null; }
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
  let ok = status >= 200 && status < 400;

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

  // ── Вердикт проверки ───────────────────────────────────────────────────
  let verified = null;
  let verifyNote = '';
  if (readback && ok) {
    try {
      const verdict = await verifyWrite({
        server, token: o.token, readback, beforeSnap,
        respBody: resp && resp.body, status
      });
      verified = verdict.verified;
      verifyNote = verdict.note;
      if (verdict.verified === false) {
        // 200, но состояние не изменилось — это не «готово» (16.12.2026,
        // верификатор L3: правило распространяется на ЛЮБОЙ write, не
        // только ядро). Раньше модель писала РП «сохранил», а адрес
        // отвечал 200 без эффекта. Если эффект на самом деле в другой
        // таблице — модель/РП увидят предупреждение и перепроверят, но
        // выдать это за «сделано» нельзя.
        ok = false;
        text = 'ВНИМАНИЕ: сервер ответил ' + status + ', но проверка не подтвердила '
          + 'изменение (' + verdict.note + '). НЕ отчитывайся «готово» — '
          + 'скажи РП, что действие не подтвердилось, и проверь карточку.\n' + text;
      } else if (verdict.verified === true) {
        text = text + '\n\n[проверка: ' + verdict.note + ']';
      } else if (verdict.note) {
        text = text + '\n\n[проверка не выполнена: ' + verdict.note + ']';
      }
    } catch (e) {
      verifyNote = 'ошибка проверки: ' + String(e && e.message || 'ошибка').slice(0, 120);
      text = text + '\n\n[проверка не выполнена: ' + verifyNote + ']';
    }
  }

  return { ok, status, text, truncated: clipped.truncated, entry, verified, verifyNote };
}

/** GET JSON из Fastify: возвращает { ok, status, json, text } или null. */
async function readJson(server, url, token) {
  try {
    const r = await server.inject({
      method: 'GET',
      url,
      headers: { authorization: 'Bearer ' + (token || '') }
    });
    const st = Number(r && r.statusCode) || 0;
    if (st < 200 || st >= 300) return null;
    let json = null;
    try { json = JSON.parse(String(r.body || '')); } catch (_) { return null; }
    return { status: st, json };
  } catch (_) { return null; }
}

/** Достать значение по пути вида `review.analysis_finalized_at`. */
function getPath(obj, dotted) {
  if (!obj || typeof obj !== 'object') return undefined;
  return String(dotted || '').split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

/**
 * Как проверить write-адрес.
 * Возможные виды:
 *   • same-path — GET того же пути до и после, сравнение;
 *   • idFrom — id из ответа записи → GET `/.../:id` и проверка, что объект есть;
 *   • нет — проверка не выполняется честно.
 */
function resolveReadback(entry, concretePath) {
  if (entry && entry.readback && typeof entry.readback === 'object') {
    const rb = Object.assign({ mode: 'same-path', strict: true }, entry.readback);
    // Явное правило без пути читает тот же адрес, что и write.
    if (rb.mode === 'same-path' && !rb.path) rb.path = concretePath;
    return rb;
  }
  // Ядро без явного readback и адреса каталога: если по тому же пути есть
  // GET — сравниваем до/после. Строго для ЛЮБОГО write (16.12.2026,
  // п.7 плана и вердикт L3): 200 без эффекта — не «готово».
  if (concretePath) {
    const g = manifest.findByPath('GET', concretePath);
    if (g) return { mode: 'same-path', path: concretePath, changedField: null, strict: true };
  }
  return null;
}

/**
 * Сверка эффекта write-вызова.
 * @returns {Promise<{verified:(boolean|null), note:string}>}
 */
async function verifyWrite(p) {
  const { server, token, readback, beforeSnap, respBody } = p;
  const rb = readback || {};

  if (rb.mode === 'same-path') {
    const path = rb.path || '';
    if (!path) return { verified: null, note: 'нет пути для чтения' };
    const after = await readJson(server, path, token);
    if (!after) return { verified: null, note: 'GET ' + path + ' не ответил 2xx' };
    if (rb.changedField) {
      const was = beforeSnap ? getPath(beforeSnap.json, rb.changedField) : undefined;
      const now = getPath(after.json, rb.changedField);
      const same = JSON.stringify(was) === JSON.stringify(now);
      return same
        ? { verified: false, note: 'поле ' + rb.changedField + ' не изменилось' }
        : { verified: true, note: rb.changedField + ' изменилось' };
    }
    if (!beforeSnap) return { verified: null, note: 'не удалось прочитать состояние до записи' };
    const same = JSON.stringify(beforeSnap.json) === JSON.stringify(after.json);
    return same
      ? { verified: false, note: 'состояние по адресу не изменилось' }
      : { verified: true, note: 'изменение подтверждено' };
  }

  if (rb.mode === 'idFrom') {
    let parsed = null;
    try { parsed = JSON.parse(String(respBody || '')); } catch (_) { parsed = null; }
    const id = getPath(parsed, rb.idFrom);
    if (id == null || id === '') {
      return { verified: false, note: 'в ответе нет id («' + rb.idFrom + '») — запись не создана' };
    }
    const after = await readJson(server, String(rb.path || '').replace(':id', encodeURIComponent(String(id))), token);
    if (!after) return { verified: false, note: 'созданная запись id=' + id + ' не читается' };
    return { verified: true, note: 'запись id=' + id + ' найдена' };
  }

  return { verified: null, note: 'нет правила проверки' };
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
