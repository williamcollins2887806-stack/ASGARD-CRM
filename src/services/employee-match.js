'use strict';

/**
 * ASGARD CRM — поиск уже заведённого сотрудника по данным документа.
 * ═══════════════════════════════════════════════════════════════════════════
 * Задача: человек приносит паспорт/СНИЛС, а он уже есть в CRM. Вместо того
 * чтобы завести дубль, система показывает найденную карточку и предлагает
 * дополнить её тем, чего не хватает (обычно — фото).
 *
 * ── ПОЧЕМУ ИМЕННО ТАКИЕ ПРИЗНАКИ ────────────────────────────────────────────
 * СНИЛС — уникален. Паспорт (серия+номер) — уникален. ФИО+дата рождения —
 * составной признак: по одному ФИО не ищем, потому что в бригаде регулярно
 * встречаются тёзки, и «похоже, это он» на одном имени — это гадание.
 *
 * Порядок: от самого надёжного к самому слабому. Если совпал СНИЛС, дальше
 * искать незачем.
 */

/** Поля, которые считаем «тем, чего может не хватать» в карточке. */
const TRACKED_FIELDS = [
  { key: 'photo', label: 'фото' },
  { key: 'snils', label: 'СНИЛС' },
  { key: 'inn', label: 'ИНН' },
  { key: 'passport', label: 'паспорт' },
  { key: 'birth_date', label: 'дата рождения' },
  { key: 'registration_address', label: 'адрес регистрации' },
  { key: 'phone', label: 'телефон' },
];

function digits(v) {
  return String(v == null ? '' : v).replace(/\D/g, '');
}

/**
 * Найти сотрудника по распознанным полям.
 *
 * @param {{query: Function}} db
 * @param {object} fields — результат employee-doc-extract.validate()
 * @returns {Promise<{match: object|null, matched_by: string|null}>}
 */
async function findExistingEmployee(db, fields) {
  if (!fields) return { match: null, matched_by: null };

  const snils = digits(fields.snils);
  const series = digits(fields.passport_series);
  const number = digits(fields.passport_number);
  const fio = String(fields.fio || '').trim();
  const birth = String(fields.birth_date || '').trim();

  // ── 1. СНИЛС ──────────────────────────────────────────────────────────────
  if (snils.length === 11) {
    try {
      const { rows } = await db.query(
        `SELECT id, fio, role_tag, snils, inn, birth_date, phone,
                registration_address, photo_url,
                passport_series, passport_number, pass_series, pass_number
           FROM employees
          WHERE regexp_replace(COALESCE(snils, ''), '\\D', '', 'g') = $1
            AND COALESCE(is_active, true) = true
          ORDER BY id
          LIMIT 1`,
        [snils]
      );
      if (rows[0]) return { match: rows[0], matched_by: 'snils' };
    } catch (_) { /* нет колонки — идём дальше */ }
  }

  // ── 2. Паспорт: серия + номер ─────────────────────────────────────────────
  // В базе исторически две пары колонок (pass_* и passport_*), см. комментарий
  // в EMPLOYEE_COLS. Проверяем обе, иначе половина карточек «не находится».
  if (series.length === 4 && number.length === 6) {
    try {
      const { rows } = await db.query(
        `SELECT id, fio, role_tag, snils, inn, birth_date, phone,
                registration_address, photo_url,
                passport_series, passport_number, pass_series, pass_number
           FROM employees
          WHERE (
                  (regexp_replace(COALESCE(passport_series, ''), '\\D', '', 'g') = $1
                   AND regexp_replace(COALESCE(passport_number, ''), '\\D', '', 'g') = $2)
               OR (regexp_replace(COALESCE(pass_series, ''), '\\D', '', 'g') = $1
                   AND regexp_replace(COALESCE(pass_number, ''), '\\D', '', 'g') = $2)
                )
            AND COALESCE(is_active, true) = true
          ORDER BY id
          LIMIT 1`,
        [series, number]
      );
      if (rows[0]) return { match: rows[0], matched_by: 'passport' };
    } catch (_) { /* нет колонки — идём дальше */ }
  }

  // ── 3. ФИО + дата рождения ────────────────────────────────────────────────
  // Оба признака обязательны: одно ФИО — недостаточно (тёзки).
  if (fio.length >= 5 && birth) {
    try {
      const { rows } = await db.query(
        `SELECT id, fio, role_tag, snils, inn, birth_date, phone,
                registration_address, photo_url,
                passport_series, passport_number, pass_series, pass_number
           FROM employees
          WHERE lower(trim(fio)) = lower(trim($1))
            AND birth_date = $2::date
            AND COALESCE(is_active, true) = true
          ORDER BY id
          LIMIT 1`,
        [fio, birth]
      );
      if (rows[0]) return { match: rows[0], matched_by: 'fio+birth_date' };
    } catch (_) { /* нет колонки — идём дальше */ }
  }

  return { match: null, matched_by: null };
}

/**
 * Чего не хватает в карточке сотрудника.
 *
 * @param {{query: Function}} db
 * @param {number} employeeId
 * @returns {Promise<{missing: Array<{key:string,label:string}>, has_photo:boolean}>}
 */
async function missingFields(db, employeeId) {
  const id = parseInt(employeeId, 10);
  if (isNaN(id)) return { missing: [], has_photo: false };

  const { rows } = await db.query(
    `SELECT e.id, e.fio, e.snils, e.inn, e.birth_date, e.phone,
            e.registration_address, e.photo_url,
            e.passport_series, e.passport_number, e.pass_series, e.pass_number
       FROM employees e
      WHERE e.id = $1`,
    [id]
  );
  const e = rows[0];
  if (!e) return { missing: [], has_photo: false };

  const has = {
    photo: false,
    snils: digits(e.snils).length === 11,
    inn: digits(e.inn).length >= 10,
    passport: (digits(e.passport_series || e.pass_series).length === 4
      && digits(e.passport_number || e.pass_number).length === 6),
    birth_date: !!e.birth_date,
    registration_address: !!(e.registration_address && String(e.registration_address).trim()),
    phone: !!(e.phone && String(e.phone).trim()),
  };

  // Фото — не только колонка: у части карточек снимок живёт в анкете.
  // Спрашиваем ту же функцию, что использует биометрия, чтобы не было
  // расхождения «в карточке пусто, а шаблон создаётся» (и наоборот).
  try {
    const { findEmployeePhoto } = require('./attendance/photo');
    const photo = await findEmployeePhoto(db, id);
    has.photo = !!(photo && photo.ok);
  } catch (_) {
    has.photo = !!(e.photo_url && String(e.photo_url).trim());
  }

  const missing = TRACKED_FIELDS.filter((f) => !has[f.key]);
  return { missing, has_photo: has.photo };
}

module.exports = { findExistingEmployee, missingFields, TRACKED_FIELDS, digits };
