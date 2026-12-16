'use strict';
/**
 * mimir-access.js — единый субъект прав для Мимира.
 *
 * ── Зачем (15.12.2026) ──────────────────────────────────────────────────
 * Права решались в ЧЕТЫРЁХ местах, и списки ролей разошлись:
 *
 *   mimir-data.js   FULL_ACCESS_ROLES = ADMIN, DIRECTOR_*, HEAD_TO, HEAD_PM, BUH
 *                   → БЕЗ `TO` (дайджесты и статистика считают TO ограниченным)
 *   mimir_chat_api  SEE_ALL_ROLES     = ... + `TO` (чат даёт TO все объекты)
 *   mimir-agent-tools SEE_ALL_ROLES   = то же, что в чате (инструменты — все)
 *   index.js        requirePermission → user_permissions → role_presets
 *                                      с наследованием HEAD_PM→PM, HEAD_TO→TO,
 *                                      HR_MANAGER→HR, CHIEF_ENGINEER→WAREHOUSE
 *
 * Итог: ТО в чате видит все тендеры, а в сводках считался «своим» — одно и
 * то же лицо получало разные ответы в зависимости от того, куда пришёл
 * вопрос. Плюс модульные права (`user_permissions`) не учитывались вовсе:
 * человек с персональным грантом видел в UI больше, чем в чате.
 *
 * ── Что здесь ───────────────────────────────────────────────────────────
 * Один источник ролей и одна функция `resolveSubject`, которая собирает
 * фактический набор прав: роль + модульные права из тех же таблиц, что
 * читает `requirePermission`, + персональные гранты.
 *
 * Правило: Мимир — это ТОТ пользователь, с которым он говорит. Не «Мимир
 * = РП» и не «Мимир = все». Под РП API не отдаст ФОТ, потому что РП его не
 * видит в UI; под бухгалтером отдаст — и должен.
 *
 * ── Почему SEE_ALL и FULL_ACCESS теперь одна сущность ──────────────────
 * Разделение родилось исторически: FULL_ACCESS — «в любом чате про любой
 * тендер», SEE_ALL — «инструменты над любым объектом». Смысл один —
 * «видит все объекты», поэтому один список и один предикат.
 */

/**
 * Роли, которые видят ВСЕ объекты (тендеры, работы, заявки).
 *
 * Состав — объединение прежних списков: `TO` входит, потому что тендерный
 * отдел ведёт все просчёты (это уже было в чате и в инструментах, и
 * расходилось с `mimir-data`). Директора и главные — входят.
 *
 * `PM` НЕ входит намеренно: РП видит только свои объекты и дежурные.
 */
const SEE_ALL_ROLES = Object.freeze([
  'ADMIN',
  'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
  'HEAD_PM', 'HEAD_TO',
  'TO',
  'BUH'
]);

/** Все роли, которым разрешён вход в чат Мимира. */
const CHAT_ROLES = Object.freeze([
  'ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO',
  'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV',
  'OFFICE_MANAGER', 'BUH', 'HR', 'PROC', 'WAREHOUSE', 'CHIEF_ENGINEER'
]);

/**
 * Наследование ролей для модульных прав — тот же набор, что в
 * `requirePermission` (index.js). Держим здесь, чтобы не расходился.
 */
const ROLE_INHERIT = Object.freeze({
  HEAD_PM: 'PM',
  HEAD_TO: 'TO',
  HR_MANAGER: 'HR',
  CHIEF_ENGINEER: 'WAREHOUSE'
});

/** Поля и токены, которые закрыты для ВСЕХ ролей: это средство входа, не данные. */
const SECRET_PATTERN = /password_hash|pin_hash|api_key|secret_key|refresh_token|access_token|password\b|api_secret/i;

/** Роль в верхнем регистре: токен приходит как есть. */
function normRole(role) {
  return String(role || '').toUpperCase();
}

/** Видит ли роль все объекты. */
function seesAll(role) {
  return SEE_ALL_ROLES.includes(normRole(role));
}

/** Вход в чат разрешён? */
function canUseChat(role) {
  return CHAT_ROLES.includes(normRole(role));
}

/** Роли для проверки модульных прав: своя + унаследованная. */
function rolesFor(role) {
  const r = normRole(role);
  const parent = ROLE_INHERIT[r];
  return parent ? [r, parent] : [r];
}

/** Запрос содержит секреты? Срабатывает для любой роли, включая ADMIN. */
function hasSecrets(text) {
  return SECRET_PATTERN.test(String(text || ''));
}

/**
 * Собрать фактический набор прав пользователя.
 *
 * Источник модульных прав — те же таблицы, что читает `requirePermission`:
 * сначала `user_permissions` (персональные гранты), затем fallback на
 * `role_presets` с наследованием ролей. Порядок важен: персональный грант
 * сильнее роли — так же, как в UI.
 *
 * @param {object} db
 * @param {object} user — { id, role }
 * @returns {Promise<{userId:number, role:string, seesAll:boolean, permissions:object,
 *                    grantedModules:string[], source:string, degraded:boolean}>}
 */
async function resolveSubject(db, user) {
  const userId = Number(user && user.id) || 0;
  const role = normRole(user && user.role);
  const base = {
    userId,
    role,
    seesAll: seesAll(role),
    permissions: {},
    grantedModules: [],
    source: 'role',
    degraded: false
  };
  if (!userId) return base;

  try {
    const rows = (await db.query(
      `SELECT module_key, can_read, can_write, can_delete
         FROM user_permissions WHERE user_id = $1`,
      [userId]
    )).rows || [];
    if (rows.length) {
      for (const r of rows) {
        base.permissions[String(r.module_key)] = {
          read: !!r.can_read,
          write: !!r.can_write,
          del: !!r.can_delete
        };
      }
      base.source = 'user_permissions';
      base.grantedModules = Object.keys(base.permissions);
      return base;
    }
  } catch (_) {
    // Таблицы может не быть на урезанном контуре — это не повод отказывать
    // в работе, но факт деградации должен быть виден вызывающему.
    base.degraded = true;
  }

  try {
    const roles = rolesFor(role);
    const preset = (await db.query(
      `SELECT module_key, can_read, can_write, can_delete
         FROM role_presets
        WHERE role = ANY($1)
        ORDER BY can_write DESC, can_read DESC`,
      [roles]
    )).rows || [];
    for (const r of preset) {
      const key = String(r.module_key);
      // Первое (сильнейшее) значение на модуль: сортировка выше.
      if (!base.permissions[key]) {
        base.permissions[key] = { read: !!r.can_read, write: !!r.can_write, del: !!r.can_delete };
      }
    }
    if (preset.length) base.source = 'role_presets';
  } catch (_) {
    base.degraded = true;
  }

  return base;
}

/**
 * Можно ли субъекту читать/писать модуль.
 *
 * `ADMIN` проходит всегда (как в requirePermission). Если модульных прав
 * нет вовсе (таблица пуста) — не отказываем: решает роут своими
 * `requireRoles`, а здесь мы лишь уточняем.
 *
 * @param {object} subject — результат resolveSubject
 * @param {string} moduleKey
 * @param {'read'|'write'|'delete'} [op]
 * @returns {boolean}
 */
function canModule(subject, moduleKey, op) {
  const s = subject || {};
  if (s.role === 'ADMIN') return true;
  const perm = s.permissions && s.permissions[String(moduleKey)];
  if (!perm) return true;             // нет данных — не наш уровень решения
  if (op === 'write') return !!(perm.write || perm.del);
  if (op === 'delete') return !!perm.del;
  return !!perm.read;
}

module.exports = {
  SEE_ALL_ROLES,
  CHAT_ROLES,
  ROLE_INHERIT,
  SECRET_PATTERN,
  normRole,
  seesAll,
  canUseChat,
  rolesFor,
  hasSecrets,
  resolveSubject,
  canModule
};
