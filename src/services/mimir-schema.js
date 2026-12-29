/**
 * ASGARD CRM — Mimir Text-to-SQL Service
 *
 * Даёт Мимиру доступ к базе данных через генерацию SQL-запросов.
 * Двухэтапная схема:
 *   1) AI генерирует SELECT-запрос по схеме БД
 *   2) Сервер выполняет с RBAC-фильтрацией и таймаутом
 *
 * Безопасность: только SELECT, LIMIT 50, RBAC по ролям, таймаут 5с, логирование
 */

'use strict';

// ── Единый модуль прав (15.12.2026) ───────────────────────────────────────
// Роль, полный доступ и проверка секретов — из одного источника. Раньше этот
// модуль имел свою копию списка ролей, и она разошлась с чатом.
const access = require('./mimir-access');

// ═══════════════════════════════════════════════════════════════════════════
// SCHEMA CACHE
// ═══════════════════════════════════════════════════════════════════════════

let _schemaCache = null;
let _schemaCacheTime = 0;
const SCHEMA_CACHE_TTL = 3600000; // 1 час

/**
 * Получить схему БД (таблицы + колонки + типы)
 */
async function getDbSchema(db) {
  const result = await db.query(`
    SELECT
      table_name,
      string_agg(
        column_name || ' ' || data_type,
        ', ' ORDER BY ordinal_position
      ) AS columns
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name NOT LIKE 'pg_%'
      AND table_name NOT IN ('migrations','sessions','mimir_usage_log','mimir_auto_log','mimir_auto_config')
    GROUP BY table_name
    ORDER BY table_name
  `);
  return result.rows.map(r => `${r.table_name}: ${r.columns}`).join('\n');
}

async function getCachedSchema(db) {
  if (_schemaCache && Date.now() - _schemaCacheTime < SCHEMA_CACHE_TTL) return _schemaCache;
  _schemaCache = await getDbSchema(db);
  _schemaCacheTime = Date.now();
  return _schemaCache;
}

/**
 * Сбросить кэш схемы принудительно.
 *
 * Зачем (этап 0п, 23.11.2026): кэш живёт час. Если разработчик добавил
 * таблицу миграцией, час модель видит СТАРУЮ схему — и отвечает
 * «такой таблицы нет». Хук после миграции и ручной скрипт зовут это,
 * чтобы агент узнал о таблице сразу.
 */
function invalidateSchemaCache() {
  _schemaCache = null;
  _schemaCacheTime = 0;
}

/**
 * Снимок схемы в settings — чтобы потом показать дифф.
 *
 * PostgreSQL НЕ хранит дату создания таблицы (проверено, такого поля нет),
 * поэтому единственный надёжный способ узнать «что нового» — сравнить
 * с прошлым снимком.
 *
 * @returns {Promise<{table_count:number, changed:Array, is_first:boolean}>}
 */
async function snapshotSchema(db) {
  const rows = (await db.query(
    `SELECT table_name, string_agg(column_name, ',' ORDER BY ordinal_position) AS cols
       FROM information_schema.columns
      WHERE table_schema = 'public'
      GROUP BY table_name
      ORDER BY table_name`
  )).rows;
  const now = {};
  for (const r of rows) now[r.table_name] = r.cols;

  let prev = null;
  try {
    const r = (await db.query(
      `SELECT value_json FROM settings WHERE key = 'mimir_schema_snapshot' LIMIT 1`
    )).rows[0];
    if (r && r.value_json) {
      prev = typeof r.value_json === 'string' ? JSON.parse(r.value_json) : r.value_json;
    }
  } catch (_) { prev = null; }

  const changed = { added_tables: [], removed_tables: [], added_columns: [] };
  if (prev && typeof prev === 'object') {
    for (const t of Object.keys(now)) {
      if (!prev[t]) { changed.added_tables.push(t); continue; }
      const before = new Set(String(prev[t]).split(','));
      const after = String(now[t]).split(',');
      const added = after.filter((c) => c && !before.has(c));
      if (added.length) changed.added_columns.push(t + '.' + added.join(','));
    }
    for (const t of Object.keys(prev)) {
      if (!now[t]) changed.removed_tables.push(t);
    }
  }

  const payload = Object.assign({}, now, { _meta: { at: new Date().toISOString() } });
  try {
    await db.query(
      `INSERT INTO settings (key, value_json, updated_at) VALUES ('mimir_schema_snapshot', $1::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
      [JSON.stringify(payload)]
    );
  } catch (e) {
    // Нет таблицы settings или иная схема — не роняем миграцию.
    return { table_count: Object.keys(now).length, changed, is_first: !prev, error: e.message };
  }

  return { table_count: Object.keys(now).length, changed, is_first: !prev };
}

/**
 * Свежие изменения схемы за N дней — для блока «НЕДАВНО В СХЕМЕ» в промпте.
 * Дёшево: ~200 символов, если изменений нет — пустая строка.
 */
async function recentSchemaChanges(db, days) {
  const d = Number(days) || 7;
  try {
    const r = (await db.query(
      `SELECT value_json FROM settings WHERE key = 'mimir_schema_snapshot' LIMIT 1`
    )).rows[0];
    if (!r || !r.value_json) return '';
    const snap = typeof r.value_json === 'string' ? JSON.parse(r.value_json) : r.value_json;
    const at = snap && snap._meta && snap._meta.at ? new Date(snap._meta.at) : null;
    if (!at || (Date.now() - at.getTime()) > d * 86400000) return '';

    // Таблицы, созданные за период: берём из журнала миграций
    const migs = (await db.query(
      `SELECT name FROM migrations
        WHERE executed_at > NOW() - ($1 || ' days')::interval
        ORDER BY name`, [String(d)]
    )).rows.map((x) => x.name);
    if (!migs.length) return '';

    return '## НЕДАВНО В СХЕМЕ (' + d + ' дней)\n'
      + 'Применены миграции: ' + migs.slice(-12).join(', ') + '\n'
      + 'Если вопрос касается новых полей — вызови describe_schema с force_refresh.';
  } catch (_) { return ''; }
}

// ═══════════════════════════════════════════════════════════════════════════
// SQL VALIDATION
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Проверить и обезопасить SQL-запрос.
 * Допускается ТОЛЬКО SELECT. Добавляет LIMIT если нет.
 *
 * @param {string} query
 * @param {{maxRows?:number}} [opts] — потолок строк. Для отчётов руководству
 *   он выше: сводка по всей базе за полгода — это сотни строк, а при 50 агент
 *   видел обрезанную выборку и отвечал «данных мало» (этап 0н).
 *   По умолчанию 50 — прежнее поведение, чтобы не расширять выдачу всем.
 */
function validateSQL(query, opts) {
  if (!query || typeof query !== 'string') throw new Error('Пустой SQL');

  const maxRows = Math.max(1, Number(opts && opts.maxRows) || 50);
  const trimmed = query.trim().replace(/;+\s*$/, ''); // убрать trailing ;

  // Запрет мутирующих операций
  const forbidden = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|EXEC|EXECUTE|COPY|SET\s+ROLE|SET\s+SESSION)\b/i;
  if (forbidden.test(trimmed)) throw new Error('Только SELECT запросы разрешены');

  // Должен начинаться с SELECT (или WITH ... SELECT)
  if (!/^\s*(SELECT|WITH)\b/i.test(trimmed)) throw new Error('Запрос должен начинаться с SELECT');

  // Добавить LIMIT если нет
  let final = trimmed;
  if (!/LIMIT\s+\d+/i.test(final)) {
    final += ' LIMIT ' + maxRows;
  } else {
    // Ограничить LIMIT до потолка
    final = final.replace(/LIMIT\s+(\d+)/i, (match, n) => {
      return `LIMIT ${Math.min(parseInt(n), maxRows)}`;
    });
  }

  return final;
}

// ═══════════════════════════════════════════════════════════════════════════
// RBAC — Ролевая фильтрация SQL
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Какие объекты закреплены за РП.
 *
 * Источник — `personal_kanban_cards` (личные карточки РП). Это единственное
 * место, где лежит «моё»: тендеры/заявки он видит через свои карточки, работы
 * — через `pm_id`.
 *
 * Возвращает:
 *   `{kind:'full'}`      — проверять нечего (полный доступ, ADMIN/DIRECTOR);
 *   `{kind:'restricted', allowed:Set<'table:id'>}` — набор разрешённых пар.
 *
 * ── Fail-closed (правка 24.11.2026) ──────────────────────────────────────
 * Пустой набор — это `restricted` с пустым Set, а НЕ `full`. Раньше стояло
 * `if (!allowed.size) return {kind:'full'}`, и РП без карточек видел всю базу:
 * «нет данных о привязке» = «вижу всё». Это дыра, а не удобство.
 *
 * @param {object} db
 * @param {number} userId
 */
async function pmScope(db, userId) {
  const id = Number(userId) || 0;
  if (!id) return { kind: 'restricted', allowed: new Set() };
  if (!db || typeof db.query !== 'function') return { kind: 'full' };

  const allowed = new Set();
  try {
    // Карточки: entity_kind = tender | pre_tender | work
    const cards = (await db.query(
      'SELECT entity_kind, entity_id FROM personal_kanban_cards WHERE owner_user_id = $1',
      [id]
    )).rows || [];
    for (const c of cards) {
      const kind = String(c.entity_kind || '');
      const eid = Number(c.entity_id) || 0;
      if (!eid) continue;
      // ── Таблицы по видам карточек ───────────────────────────────────────
      // Реальные имена: заявка — `pre_tender_requests` (НЕ `pre_tenders` —
      // такой таблицы в базе нет, проверено 24.11.2026). Ошибка в имени
      // превращала проверку в фикцию: id заявок никуда не попадали.
      const table = kind === 'pre_tender' ? 'pre_tender_requests'
        : kind === 'work' ? 'works'
          : kind === 'tender' ? 'tenders'
            : null;
      if (!table) continue; // inbox_application и прочее — не объект SQL-доступа
      allowed.add(table + ':' + eid);
    }
  } catch (_) { /* таблицы может не быть на старом контуре */ }

  // Работы, где он РП
  try {
    const works = (await db.query(
      'SELECT id FROM works WHERE pm_id = $1', [id]
    )).rows || [];
    for (const w of works) allowed.add('works:' + Number(w.id));
  } catch (_) { /* */ }

  // Тендеры, где он РП
  try {
    const ts = (await db.query(
      'SELECT id FROM tenders WHERE pm_id = $1', [id]
    )).rows || [];
    for (const t of ts) allowed.add('tenders:' + Number(t.id));
  } catch (_) { /* колонки pm_id может не быть */ }

  // ── Fail-closed ─────────────────────────────────────────────────────────
  // Если у РП нет ни карточек, ни работ, ни тендеров по pm_id — разрешённый
  // набор ПУСТ. Возвращать здесь `full` нельзя: это fail-open, то есть
  // «нет данных о привязке» превращалось в «вижу всё». Именно так чужой
  // тендер и читался. Пустой набор безопасен: агрегаты без конкретных id
  // (COUNT(*), сводки) не блокируются — их extractObjectIds не трогает.
  return { kind: 'restricted', allowed };
}

/**
 * Вытащить из SQL обращения к объектам по id.
 *
 * Что считаем «доступом к объекту»:
 *   `FROM tenders WHERE id = 2195`            → tenders:2195
 *   `FROM works w WHERE w.id = 999`           → works:999
 *   `FROM pre_tender_requests WHERE id = 7`   → pre_tender_requests:7
 *   `FROM tkp WHERE tender_id = 1022`         → tenders:1022  ← ТКП тендера
 *   `FROM tkp WHERE id = 3181`                → tkp:3181
 *   `FROM estimates WHERE tender_id = 1022`   → tenders:1022
 *
 * Важно: `tkp.tender_id` / `estimates.tender_id` — это ссылка на ТЕНДЕР.
 * Читая ТКП чужого тендера, РП получает чужие данные, поэтому проверяем
 * именно тендер.
 *
 * Сознательно простой разбор: сложные вложенные подзапросы не покрываем,
 * но типовое «дай объект N» — да.
 *
 * @param {string} query
 * @returns {Array<{table:string, id:number}>}
 */
function extractObjectIds(query) {
  const out = [];
  const q = String(query || '');

  // Прямые объекты: FROM <table> ... id = N
  // Имена — реальные таблицы базы. Заявка это `pre_tender_requests`,
  // а не `pre_tenders` (такой таблицы нет — проверено 24.11.2026).
  const DIRECT = ['tenders', 'pre_tender_requests', 'works', 'tkp', 'estimates'];
  for (const table of DIRECT) {
    const re = new RegExp(
      '\\bFROM\\s+' + table + '\\b[\\s\\S]{0,160}?\\b(id|[a-z]+_id)\\s*=\\s*(\\d+)',
      'gi'
    );
    let m;
    while ((m = re.exec(q)) !== null) {
      const col = String(m[1] || '').toLowerCase();
      const id = Number(m[2]);
      if (!(id > 0)) continue;
      if (col === 'id') {
        out.push({ table, id });
      } else if (col === 'tender_id') {
        // Ссылка на тендер, а не на эту строку.
        out.push({ table: 'tenders', id });
      } else if (col === 'pre_tender_id' || col === 'pre_tender_request_id') {
        out.push({ table: 'pre_tender_requests', id });
      } else if (col === 'work_id') {
        out.push({ table: 'works', id });
      }
      // Прочие *_id (customer_id и т.п.) — не объект доступа, пропускаем.
    }
  }

  // Дедуп
  const seen = new Set();
  return out.filter((x) => {
    const k = x.table + ':' + x.id;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Применить RBAC-фильтры к SQL-запросу на основе роли пользователя.
 * ADMIN/DIRECTOR — полный доступ. Остальные — ограничения.
 *
 * Функция АСИНХРОННАЯ: проверка «свой ли объект» для РП требует запроса
 * в `personal_kanban_cards` (какие тендеры/работы за ним закреплены).
 * Без этого РП читал любой чужой тендер через `query_data`
 * (дефект 24.11.2026, живая приёмка этапа 13).
 *
 * @param {string} query — уже провалидированный SELECT
 * @param {{id:number, role:string}} user
 * @param {object} db — соединение для проверки scope
 */
async function applyRBAC(query, user, db) {
  const role = String((user && user.role) || '').toUpperCase();

  // ── КЛЮЧИ закрыты для ВСЕХ ролей, включая ADMIN ─────────────────────────
  // Не данные, а средство входа: хэши паролей и PIN, API-ключи, токены,
  // секреты интеграций. Утечка ключа — не «увидел лишнее», а компрометация.
  // Проверка стоит ПЕРВОЙ и работает всегда.
  if (access.hasSecrets(query)) {
    throw new Error('Доступ к секретам (пароли, ключи, токены) закрыт для всех ролей, '
      + 'включая администратора: это средство входа, а не данные');
  }

  // ── Паритет с матрицей прав (15.12.2026) ────────────────────────────────
  // БЫЛО (решение 05.12.2026): роль не режет ничего — «Мимир владеет ВСЕЙ
  // информацией». Практика показала цену: `query_data` открывал таблицы,
  // которых у роли нет в UI — `audit_log`, `settings`, `seals`,
  // `cash_requests`, `office_expenses`, `emails`, `pass_requests`. РП мог
  // спросить «покажи кассу компании» и получить ответ, хотя в интерфейсе
  // этой вкладки не видит.
  //
  // СТАЛО: решение заказчика 15.12.2026 — «Мимир может всё, что может
  // пользователь». Значит доступ сверяется с ТОЙ ЖЕ матрицей, что и UI
  // (`ACCESS_MATRIX` в `data.js`), а не с вторым списком. Один источник
  // правды: если роли открыли вкладку — Мимир увидит данные; если нет —
  // получит отказ, как и человек.
  //
  // Что это НЕ делает: не сужает зарплаты у РП (они там были и остаются —
  // `worker-payments.js` держит PM в MANAGE_ROLES, матрица даёт
  // employee_rates/payroll_sheets/payroll_items/worker_payments).
  let tables = [];
  try {
    tables = extractTableNames(query);
  } catch (_) { tables = []; }

  // Таблицы не определились (агрегат без FROM, подзапрос в VALUES и т.п.) —
  // не блокируем: без объекта проверять нечего, а ложный отказ хуже.
  if (!tables.length) return query;

  const denied = [];
  for (const t of tables) {
    const verdict = await tableAllowedForRole(db, user, t);
    if (!verdict.ok) denied.push(t + (verdict.why ? ' (' + verdict.why + ')' : ''));
  }
  if (denied.length) {
    throw new Error('Нет доступа к таблицам: ' + denied.slice(0, 4).join(', ')
      + '. Это те же права, что в интерфейсе: под вашей ролью вкладка недоступна.'
      + ' Свои данные — через инструменты по своим объектам.');
  }

  // ── Свой/чужой объект у РП (15.12.2026) ─────────────────────────────────
  // Матрица таблиц решает «какие таблицы роли видны», но не «какие строки».
  // Без этой проверки РП продолжал читать ЧУЖОЙ тендер по id — ровно тот
  // дефект, из-за которого затевалась матрица доступа (приёмка 24.11.2026:
  // «Всего строк: 1» на чужом тендере 2195).
  //
  // Правило простое: если в запросе есть конкретный объект (тендер, работа,
  // просчёт) и его нет среди объектов пользователя — отказ. Агрегаты без id
  // не блокируем: «сколько всего тендеров» — не доступ к чужой строке.
  //
  // Паспорта и выплаты: для РП это данные о людях, которых он не ведёт.
  // Доступ к ним по-прежнему за инструментами по СВОИМ работам
  // (`get_employee_earnings` проверяет владельца сам).
  if (role === 'PM' || role === 'HEAD_PM') {
    if (/\bpassport\b/i.test(query)) {
      throw new Error('Нет доступа к паспортным данным: это персональные данные '
        + 'сотрудников, в интерфейсе РП их тоже нет.'
        + ' Данные о людях — через инструменты по своим работам.');
    }
    try {
      const ids = extractObjectIds(query);
      if (ids.length) {
        const scope = await pmScope(db, Number(user && user.id) || 0);
        if (scope.kind === 'restricted') {
          const foreign = ids.filter((x) => !scope.allowed.has(x.table + ':' + x.id));
          if (foreign.length) {
            const names = foreign.slice(0, 3).map((x) => x.table + ' #' + x.id).join(', ');
            throw new Error('Нет доступа: ' + names
              + ' не закреплён за вами. В интерфейсе вы эти объекты тоже не видите. '
              + 'Свои объекты — в личных карточках.');
          }
        }
      }
    } catch (e) {
      // Отказ пробрасываем, а сбой самой проверки — закрываем доступ:
      // «не проверили» ≠ «разрешено».
      if (/^Нет доступа/.test(String(e && e.message))) throw e;
      throw new Error('Нет доступа: не удалось проверить принадлежность объекта ('
        + String(e && e.message || 'ошибка').slice(0, 120) + ')');
    }
  }

  return query;
}

/**
 * Разрешить таблицу: права модулей (role_presets / user_permissions) +
 * матрица `data.js` как fallback для таблиц вне модулей.
 *
 * `roleOrUser` — строка роли или объект `{id, role}`. Для объекта читаем
 * персональные гранты `user_permissions`, для строки — `role_presets` с
 * наследованием (`HEAD_TO → TO` и т.д.). Это те же таблицы, что читает
 * `requirePermission`, поэтому SQL-доступ Мимира совпадает с UI.
 *
 * @param {object} db
 * @param {string|{id?:number, role?:string}} roleOrUser
 * @param {string} table
 * @returns {Promise<{ok:boolean, why?:string}>}
 */
async function tableAllowedForRole(db, roleOrUser, table) {
  const isUser = roleOrUser && typeof roleOrUser === 'object';
  const r = String((isUser ? roleOrUser.role : roleOrUser) || '').toUpperCase();
  // ADMIN и DIRECTOR_* проходят всегда — это же правило в checkAccess.
  if (r === 'ADMIN' || r === 'DIRECTOR_GEN') return { ok: true };

  let matrix = null;
  try { matrix = require('./data-access-matrix'); } catch (_) { matrix = null; }
  if (!matrix || typeof matrix.checkAccess !== 'function') {
    // Не смогли загрузить модуль — fail-closed: «не проверили» ≠ «разрешено».
    return { ok: false, why: 'матрица прав недоступна' };
  }

  // ── 1. Права модулей (тот же источник, что requirePermission) ──────────
  let perms = {};
  let havePerms = false;
  let fromUserGrants = false;
  try {
    if (isUser && Number(roleOrUser.id) && db && typeof db.query === 'function') {
      const subj = await access.resolveSubject(db, roleOrUser);
      perms = (subj && subj.permissions) || {};
      havePerms = !!(subj && !subj.degraded && Object.keys(perms).length);
      fromUserGrants = subj && subj.source === 'user_permissions';
    } else if (db && typeof db.query === 'function') {
      const roles = access.rolesFor(r);
      const rows = (await db.query(
        `SELECT module_key, can_read FROM role_presets WHERE role = ANY($1)`,
        [roles]
      )).rows || [];
      for (const row of rows) {
        if (row && row.can_read) perms[String(row.module_key)] = { read: true };
      }
      havePerms = rows.length > 0;
    }
  } catch (_) { havePerms = false; }

  // Таблица покрыта каким-либо модулем? Если да — решают ТОЛЬКО права
  // модулей (персональный грант сильнее роли), иначе fallback ACCESS_MATRIX.
  const inAnyGroup = matrix.tablesForModules(Object.keys(matrix.MODULE_TABLE_GROUPS)).some((t) => {
    const raw = String(table || '').toLowerCase();
    return t === raw || t === matrix.resolveTable(raw);
  });

  if (havePerms) {
    const modules = Object.keys(perms).filter((k) => perms[k] && perms[k].read);
    const groupTables = matrix.tablesForModules(modules);
    const raw = String(table || '').toLowerCase();
    const resolved = matrix.resolveTable(raw);
    if (groupTables.includes(raw) || groupTables.includes(resolved)) {
      return { ok: true };
    }
    // Пользователь с персональными грантами: явный отказ по модулю сильнее
    // роли — таблицы модуля не открываем fallback-матрицей.
    if (fromUserGrants && inAnyGroup) return { ok: false, why: 'нет права модуля у пользователя' };
  }

  // ── 2. Fallback/override: ACCESS_MATRIX для таблиц вне модулей и для
  //      ролей, чьи UI-вкладки открыты по ролям роутов (не модулем). ─────
  const ok = matrix.checkAccess(r, table, 'read');
  return ok ? { ok: true } : { ok: false, why: 'нет в матрице роли ' + r };
}

/**
 * Имена таблиц из SELECT: FROM/JOIN, включая подзапросы.
 * Схемы (`public.`) и кавычки снимаем; псевдонимы отбрасываем.
 *
 * @param {string} query
 * @returns {string[]}
 */
function extractTableNames(query) {
  const out = new Set();
  const src = String(query || '');
  const re = /\b(?:from|join)\s+(?:only\s+)?([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?)/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const raw = m[1].toLowerCase();
    // Метаданные — не пользовательские таблицы: structure information_schema
    // открыта всем ролям. Раньше `FROM information_schema.columns` давало
    // таблицу `columns` и резалось матрицей прав («Нет доступа к таблицам: columns»).
    if (/^(?:information_schema|pg_catalog)\./.test(raw)) continue;
    const name = raw.includes('.') ? raw.split('.').pop() : raw;
    // `select … from (select …)` — имя в скобках не совпадает с регекспом,
    // поэтому подзапросы разбираются тем же проходом (они тоже `from x`).
    if (name) out.add(name);
  }
  return Array.from(out);
}

// ═══════════════════════════════════════════════════════════════════════════
// SAFE SQL EXECUTION
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Выполнить SQL безопасно: валидация + RBAC + таймаут 5с
 *
 * @param {object} db
 * @param {string} query
 * @param {object} user
 * @param {{maxRows?:number}} [opts] — потолок строк. Руководство получает
 *   больше (сводки по всей базе), остальные — прежние 50. Передаёт вызывающий,
 *   а не выводится из роли здесь: у одного и того же пользователя отчёт по
 *   базе и точечный вопрос должны иметь разные потолки (этап 0н).
 */
async function executeSafeSQL(db, query, user, opts) {
  // 1) Validate
  const validated = validateSQL(query, opts);

  // 2) RBAC (async: для РП проверяет, закреплён ли объект за ним)
  const filtered = await applyRBAC(validated, user, db);

  // 3) Execute with timeout
  const result = await Promise.race([
    db.query(filtered),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SQL timeout 5s')), 5000))
  ]);

  return result.rows;
}

// ═══════════════════════════════════════════════════════════════════════════
// TEXT-TO-SQL: AI генерирует SQL
// ═══════════════════════════════════════════════════════════════════════════

const SQL_GENERATOR_SYSTEM = `Ты SQL-генератор для PostgreSQL базы данных CRM-системы АСГАРД.
Пользователь задаёт вопрос на русском — ты генерируешь SQL SELECT-запрос.

ПРАВИЛА:
- Генерируй ТОЛЬКО SELECT запросы
- LIMIT 50 максимум
- Отвечай ТОЛЬКО SQL-запросом, без пояснений, без markdown, без обёрток
- Используй ILIKE для поиска по тексту (русский язык)
- Используй агрегатные функции (COUNT, SUM, AVG) для количественных вопросов
- Для поиска людей: таблица users (login, name, role), таблица employees (full_name, position, phone)
- Для тендеров: таблица tenders (tender_number, customer_name, object_name, tender_status, amount, deadline)
- Для работ: таблица works (work_number, contract_value, work_status, pm_id)
- Для просчётов: таблица estimates (title, object_name, approval_status, pm_id)
- Для финансов: таблицы incomes, work_expenses, invoices
- Для оборудования: таблица equipment (name, inventory_number, status, category_id)
- Для сотрудников на объектах: таблица worker_payments (employee_id, type, amount, period_from, period_to, work_id)
- Для отметок на объекте: таблица field_checkins (employee_id, work_id, date, hours_worked, hours_paid, amount_earned, status). В суммы ФОТ/табеля брать ТОЛЬКО status = 'completed' (cancelled и active НЕ считать)
- Для этапов командировки: таблица field_trip_stages (employee_id, work_id, stage_type, date_from, date_to, days_count, amount_earned, status). В суммы брать status IN ('active','completed','approved','adjusted'); cancelled/rejected НЕ считать
- JOIN users u ON ... для получения имён пользователей
- Если вопрос НЕ про данные или ты НЕ уверен в запросе — ответь одним словом: NO_SQL
- Если вопрос общий (приветствие, благодарность, помощь) — ответь: NO_SQL`;

/**
 * Попросить AI сгенерировать SQL-запрос по вопросу пользователя.
 * Возвращает SQL-строку или null если AI не смог/не нужен SQL.
 */
async function generateSQL(aiProvider, db, question) {
  const schema = await getCachedSchema(db);

  const result = await aiProvider.completeAnalytics({
    system: SQL_GENERATOR_SYSTEM + '\n\nСХЕМА БД:\n' + schema,
    messages: [{ role: 'user', content: question }],
    maxTokens: 500,
    temperature: 0.1
  });

  const text = (result.text || '').trim();

  // AI отказался
  if (!text || text === 'NO_SQL' || text.startsWith('NO_SQL')) return null;

  // Извлечь SQL из ответа (на случай если AI обернул в ```)
  let sql = text;
  const codeMatch = sql.match(/```(?:sql)?\s*([\s\S]*?)```/);
  if (codeMatch) sql = codeMatch[1].trim();

  // Проверить что это SQL
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) return null;

  return sql;
}

// ═══════════════════════════════════════════════════════════════════════════
// FORMAT SQL RESULTS
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Форматировать результаты SQL в текстовую таблицу для AI
 */
function formatSQLResults(rows) {
  if (!rows || rows.length === 0) return 'Результат: пустой (0 строк)';

  const cols = Object.keys(rows[0]);
  const header = '| ' + cols.join(' | ') + ' |';
  const separator = '|' + cols.map(() => '---').join('|') + '|';
  const body = rows.map(row =>
    '| ' + cols.map(c => {
      const v = row[c];
      if (v === null || v === undefined) return '—';
      if (v instanceof Date) return v.toLocaleDateString('ru-RU');
      if (typeof v === 'number') return v.toLocaleString('ru-RU');
      return String(v).substring(0, 100);
    }).join(' | ') + ' |'
  ).join('\n');

  return `Результат запроса (${rows.length} строк):\n${header}\n${separator}\n${body}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// LOGGING
// ═══════════════════════════════════════════════════════════════════════════

async function logMimirSQL(db, userId, question, generatedSQL, resultRows, durationMs, error) {
  try {
    await db.query(
      `INSERT INTO mimir_auto_log (chat_id, trigger_action, trigger_comment, response, duration_ms, scenario)
       VALUES (NULL, 'text_to_sql', $1, $2, $3, $4)`,
      [
        question.substring(0, 500),
        (generatedSQL || 'NO_SQL').substring(0, 2000),
        durationMs,
        error ? 'sql_error: ' + error : (resultRows > 0 ? `found_${resultRows}` : 'empty')
      ]
    );
  } catch (e) { /* ignore logging errors */ }
}

// ═══════════════════════════════════════════════════════════════════════════
// MAIN: ПОЛНЫЙ PIPELINE Text-to-SQL
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Полный Text-to-SQL pipeline:
 *   1) AI генерирует SQL по вопросу
 *   2) Валидация + RBAC + выполнение
 *   3) Возвращает отформатированные данные для контекста AI
 *
 * @returns {{ dataContext: string|null, sql: string|null, rowCount: number }}
 */
async function textToSQL(aiProvider, db, question, user) {
  const startTime = Date.now();
  let sql = null;
  let rowCount = 0;
  let error = null;

  try {
    // Этап 1: AI генерирует SQL
    sql = await generateSQL(aiProvider, db, question);
    if (!sql) return { dataContext: null, sql: null, rowCount: 0 };

    // Этап 2: Выполнить безопасно
    const rows = await executeSafeSQL(db, sql, user);
    rowCount = rows.length;

    const durationMs = Date.now() - startTime;
    logMimirSQL(db, user.id, question, sql, rowCount, durationMs, null);

    if (rowCount === 0) {
      return { dataContext: 'Запрос к БД выполнен, но данных не найдено.', sql, rowCount: 0 };
    }

    return { dataContext: formatSQLResults(rows), sql, rowCount };

  } catch (err) {
    error = err.message;
    const durationMs = Date.now() - startTime;
    logMimirSQL(db, user.id, question, sql, 0, durationMs, error);

    // Не пробрасываем ошибку — AI ответит без данных из БД
    // Но если это RBAC-ошибка, передадим в контекст
    if (/Нет доступа|запрещён/i.test(error)) {
      return { dataContext: `Доступ к запрошенным данным ограничен: ${error}`, sql, rowCount: 0 };
    }

    return { dataContext: null, sql: null, rowCount: 0 };
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════

module.exports = {
  getDbSchema,
  getCachedSchema,
  invalidateSchemaCache,
  snapshotSchema,
  recentSchemaChanges,
  validateSQL,
  applyRBAC,
  extractObjectIds,
  pmScope,
  executeSafeSQL,
  generateSQL,
  formatSQLResults,
  logMimirSQL,
  textToSQL,  // Для тестов паритета прав (15.12.2026): разбор таблиц из запроса —
  // именно он определяет, что проверять по матрице `data.js`.
  extractTableNames,
  tableAllowedForRole
};
