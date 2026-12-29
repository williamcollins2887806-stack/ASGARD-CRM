'use strict';
/**
 * mimir-people.js — поиск сотрудников по ФИО и карточка для Олава (D-580, WP3-3.2).
 *
 * Дефект недели: в голосовых ответах вместо ФИО — «Больше всех — id 3460…»,
 * дамп 50 сотрудников по алфавиту. В TOOL_STAGE инструменты `search_employees`
 * и `get_employee` значились, но в `mimir-agent-tools.js` их не было.
 * Источника «кто заходил» (access-лог) в БД нет — `get_user_activity` честно
 * отвечает «данные об активности не ведутся», а не выдумывает счётчики.
 */

const EMP_TABLE_COLS = ['id', 'full_name', 'fio', 'position', 'role_tag', 'phone', 'is_active'];

async function columnsOf(db, table) {
  try {
    const r = await db.query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=$1`, [table]);
    return new Set((r.rows || []).map((x) => x.column_name));
  } catch (_) { return new Set(); }
}

/** Нормализация ФИО для сравнения (регистр, ё→е, пробелы). */
function normFio(s) {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
}

/** Склонение окончаний — грубый поиск по подстроке: «Гажилиев» ↔ «Гажилиева». */
function nameVariants(q) {
  const n = normFio(q);
  const out = new Set([n]);
  if (n.length > 4) {
    out.add(n.slice(0, -1));
    out.add(n.slice(0, -2));
  }
  return Array.from(out).filter((x) => x.length >= 2);
}

/**
 * Найти сотрудников по ФИО (или должности).
 * @returns {Promise<{ok:boolean, rows?:Array, error?:string}>}
 */
async function searchEmployees(db, query, limit) {
  const q = String(query || '').trim();
  if (q.length < 2) return { ok: false, error: 'нужен запрос от 2 символов (ФИО или должность)' };
  const lim = Math.min(10, Math.max(1, Number(limit) || 5));
  const have = await columnsOf(db, 'employees');
  if (!have.size) return { ok: false, error: 'таблицы employees нет в этой базе' };
  const nameCol = have.has('full_name') ? 'full_name' : (have.has('fio') ? 'fio' : null);
  if (!nameCol) return { ok: false, error: 'у таблицы employees нет колонки ФИО' };
  const sel = ['id', `${nameCol} AS full_name`];
  if (have.has('position')) sel.push('position');
  if (have.has('role_tag')) sel.push('role_tag');
  if (have.has('phone')) sel.push('phone');
  if (have.has('is_active')) sel.push('is_active');

  const variants = nameVariants(q);
  const params = [];
  const ors = [];
  for (const v of variants) {
    params.push('%' + v + '%');
    ors.push(`lower(replace(${nameCol}, 'ё', 'е')) LIKE $${params.length}`);
  }
  if (have.has('position')) {
    params.push('%' + normFio(q) + '%');
    ors.push(`lower(coalesce(position, '')) LIKE $${params.length}`);
  }
  params.push(lim);
  let sql = `SELECT ${sel.join(', ')} FROM employees WHERE (${ors.join(' OR ')})`;
  if (have.has('is_active')) sql += ` ORDER BY (is_active IS TRUE) DESC, ${nameCol} LIMIT $${params.length}`;
  else sql += ` ORDER BY ${nameCol} LIMIT $${params.length}`;
  try {
    const r = await db.query(sql, params);
    return { ok: true, rows: r.rows || [] };
  } catch (e) {
    return { ok: false, error: 'поиск сотрудников не выполнен — ' + (e.message || 'ошибка БД') };
  }
}

async function getEmployee(db, id) {
  const eid = Number(id) || 0;
  if (!eid) return { ok: false, error: 'нужен id сотрудника' };
  const have = await columnsOf(db, 'employees');
  if (!have.size) return { ok: false, error: 'таблицы employees нет в этой базе' };
  const nameCol = have.has('full_name') ? 'full_name' : (have.has('fio') ? 'fio' : null);
  const cols = ['id'];
  if (nameCol) cols.push(`${nameCol} AS full_name`);
  for (const c of ['position', 'role_tag', 'phone', 'email', 'is_active', 'readiness_status', 'hired_at']) {
    if (have.has(c)) cols.push(c);
  }
  try {
    const r = await db.query(`SELECT ${cols.join(', ')} FROM employees WHERE id = $1 LIMIT 1`, [eid]);
    if (!r.rows || !r.rows.length) return { ok: false, notFound: true, error: 'сотрудника #' + eid + ' нет' };
    return { ok: true, row: r.rows[0] };
  } catch (e) {
    return { ok: false, error: 'карточка сотрудника не прочитана — ' + (e.message || 'ошибка БД') };
  }
}

/**
 * Активность пользователя. Источника (access-лог/аудит входов) в БД нет —
 * честно говорим «данные не ведутся», не выдумывая счётчики.
 */
async function getUserActivity(db, userId) {
  const uid = Number(userId) || 0;
  if (!uid) return { ok: false, error: 'нужен id пользователя' };
  return {
    ok: true,
    has_data: false,
    message: 'Данные об активности пользователей (входы, действия, время в системе) в CRM не ведутся — '
      + 'источника нет. Не выдумывай цифры активности.',
    user_id: uid,
  };
}

module.exports = { normFio, nameVariants, searchEmployees, getEmployee, getUserActivity };
