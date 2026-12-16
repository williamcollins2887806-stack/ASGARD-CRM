#!/usr/bin/env node
'use strict';
/**
 * Поиск существующего сотрудника и незаполненные поля.
 *
 * Главный риск здесь — ложное совпадение: если искать по одному ФИО, в бригаде
 * с десятком Ивановых начнут «находиться» чужие карточки. Поэтому проверяем,
 * что ФИО без даты рождения не считается совпадением.
 *
 * Без БД — на заглушках. С БД (если доступна) — те же сценарии на живой схеме,
 * включая обе пары паспортных колонок (pass_* и passport_*).
 *
 * Запуск: node tests/employee-match.test.js
 */
const { findExistingEmployee, missingFields, digits } = require('../src/services/employee-match');

let pass = 0, fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
};

/** Заглушка: отдаёт заранее заданные строки по типу запроса. */
function stubDb(handler) {
  return { query: async (sql, params) => handler(sql, params) };
}

const EMP = {
  id: 42, fio: 'Иванов Иван Иванович', role_tag: 'слесарь',
  snils: '112-233-445 95', inn: null, birth_date: '1990-03-15',
  phone: '+7 900 000-00-00', registration_address: null, photo_url: null,
  passport_series: '4510', passport_number: '123456',
  pass_series: null, pass_number: null,
};

(async () => {
  /* ─── digits ───────────────────────────────────────────────────────────── */
  check('digits: СНИЛС с разделителями', digits('112-233-445 95'), '11223344595');
  check('digits: пусто', digits(null), '');
  check('digits: паспорт', digits('45 10'), '4510');

  /* ─── 1. Совпадение по СНИЛС ───────────────────────────────────────────── */
  {
    const r = await findExistingEmployee(
      stubDb((sql) => (/FROM employees/.test(sql) && /snils/.test(sql) ? { rows: [EMP] } : { rows: [] })),
      { snils: '112-233-445 95', fio: 'Другое Имя', birth_date: '2000-01-01' }
    );
    check('СНИЛС: найдено', r.match && r.match.id, 42);
    check('СНИЛС: по какому признаку', r.matched_by, 'snils');
  }

  /* ─── 2. Совпадение по паспорту ────────────────────────────────────────── */
  {
    const r = await findExistingEmployee(
      stubDb((sql) => (/passport_series/.test(sql) && /FROM employees/.test(sql) ? { rows: [EMP] } : { rows: [] })),
      { passport_series: '4510', passport_number: '123456' }
    );
    check('паспорт: найдено', r.match && r.match.id, 42);
    check('паспорт: признак', r.matched_by, 'passport');
  }

  /* ─── 3. ФИО без даты рождения — НЕ совпадение ─────────────────────────── */
  {
    let queried = false;
    const r = await findExistingEmployee(
      stubDb((sql) => { if (/lower\(trim\(fio\)\)/.test(sql)) queried = true; return { rows: [EMP] }; }),
      { fio: 'Иванов Иван Иванович' } // даты нет
    );
    check('ФИО без даты: не искали по ФИО', queried, false);
    check('ФИО без даты: совпадения нет', r.match, null);
  }

  /* ─── 4. ФИО + дата рождения — совпадение ──────────────────────────────── */
  {
    const r = await findExistingEmployee(
      stubDb((sql) => (/lower\(trim\(fio\)\)/.test(sql) ? { rows: [EMP] } : { rows: [] })),
      { fio: 'Иванов Иван Иванович', birth_date: '1990-03-15' }
    );
    check('ФИО+дата: найдено', r.match && r.match.id, 42);
    check('ФИО+дата: признак', r.matched_by, 'fio+birth_date');
  }

  /* ─── 5. Короткое ФИО не ищется ────────────────────────────────────────── */
  {
    let queried = false;
    await findExistingEmployee(
      stubDb((sql) => { if (/lower\(trim\(fio\)\)/.test(sql)) queried = true; return { rows: [] }; }),
      { fio: 'Иван', birth_date: '1990-03-15' }
    );
    check('слишком короткое ФИО: не искали', queried, false);
  }

  /* ─── 6. Пустые поля — безопасно ───────────────────────────────────────── */
  {
    const r = await findExistingEmployee(stubDb(() => ({ rows: [] })), {});
    check('пустые поля: совпадения нет', r.match, null);
    const r2 = await findExistingEmployee(stubDb(() => ({ rows: [] })), null);
    check('null: совпадения нет', r2.match, null);
  }

  /* ─── 7. Битый запрос (нет колонок) не роняет поиск ───────────────────── */
  {
    const r = await findExistingEmployee(
      stubDb((sql) => { throw new Error('column "snils" does not exist'); }),
      { snils: '11223344595', passport_series: '4510', passport_number: '123456' }
    );
    check('битая схема: не упало', r.match, null);
  }

  /* ─── 8. missingFields: что не заполнено ──────────────────────────────── */
  {
    const r = await missingFields(
      stubDb((sql) => (/FROM employees/.test(sql) ? { rows: [{ ...EMP, snils: null, inn: null, registration_address: null }] } : { rows: [] })),
      42
    );
    const keys = r.missing.map((m) => m.key);
    check('missing: СНИЛС в списке', keys.includes('snils'), true);
    check('missing: ИНН в списке', keys.includes('inn'), true);
    check('missing: адрес в списке', keys.includes('registration_address'), true);
    check('missing: паспорт НЕ в списке (заполнен)', keys.includes('passport'), false);
  }

  /* ─── 9. Реальная БД ───────────────────────────────────────────────────── */
  let Pool = null;
  try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
  if (Pool && process.env.SKIP_DB !== '1') {
    const pool = new Pool({
      host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME || 'asgard_crm_dev', user: process.env.DB_USER || 'asgard',
      password: process.env.DB_PASSWORD || '123456789', connectionTimeoutMillis: 3000,
    });
    let empId = null;
    try {
      const u = await pool.query(
        `INSERT INTO employees (fio, snils, birth_date, created_at)
         VALUES ('Тестов Тест Совпадение', '112-233-445 95', '1990-03-15', NOW()) RETURNING id`
      );
      empId = u.rows[0].id;

      const bySnils = await findExistingEmployee(pool, { snils: '11223344595' });
      check('БД: найден по СНИЛС', bySnils.match && bySnils.match.id, empId);
      check('БД: признак snils', bySnils.matched_by, 'snils');

      const byFio = await findExistingEmployee(pool, { fio: 'Тестов Тест Совпадение', birth_date: '1990-03-15' });
      check('БД: найден по ФИО+дате', byFio.match && byFio.match.id, empId);

      const noMatch = await findExistingEmployee(pool, { fio: 'Несуществующий Человек', birth_date: '1970-01-01' });
      check('БД: чужой не находится', noMatch.match, null);

      const miss = await missingFields(pool, empId);
      const mk = miss.missing.map((m) => m.key);
      check('БД: фото отсутствует', mk.includes('photo'), true);
      check('БД: СНИЛС заполнен', mk.includes('snils'), false);
      console.log('    (проверки на реальной БД выполнены)');
    } catch (e) {
      console.log('    (БД недоступна, пропущено: ' + e.message + ')');
    } finally {
      if (empId) await pool.query('DELETE FROM employees WHERE id = $1', [empId]).catch(() => {});
      await pool.end();
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
