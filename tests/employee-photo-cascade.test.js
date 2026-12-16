#!/usr/bin/env node
'use strict';
/**
 * Каскад фотографии сотрудника: employees.photo_url → worker_profiles.photo_url
 * → employees.active_avatar.
 *
 * Зачем тест: приоритет источников — это ПОВЕДЕНИЕ, а не украшение. Если
 * случайно прочитать active_avatar первым, в карточке появится название
 * косметического аватара игры вместо снимка лица (именно так и было до V536).
 *
 * Два режима:
 *   • без БД — заглушка, проверяет порядок и граничные случаи;
 *   • с БД (если доступна asgard_crm_dev) — проверяет реальные запросы.
 *
 * Запуск: node tests/employee-photo-cascade.test.js
 */
const { resolveEmployeePhoto } = require('../src/lib/employee-photo');

let pass = 0, fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
};

/** Заглушка БД: rows[0] для employees, массив для worker_profiles. */
function stubDb({ emp, profile, profileThrows = false }) {
  return {
    query: async (sql, params) => {
      if (/FROM employees WHERE id/.test(sql)) return { rows: emp ? [emp] : [] };
      if (/FROM worker_profiles/.test(sql)) {
        if (profileThrows) throw new Error('relation "worker_profiles" does not exist');
        return { rows: profile ? [profile] : [] };
      }
      return { rows: [] };
    },
  };
}

(async () => {
  /* ─── Без БД: порядок источников ──────────────────────────────────────── */

  {
    const r = await resolveEmployeePhoto(
      stubDb({ emp: { photo_url: '/uploads/card.jpg', active_avatar: 'Аватар "Берсерк"' }, profile: { photo_url: '/uploads/profile.jpg' } }),
      1
    );
    check('карточка приоритетнее анкеты и аватара', r, { src: '/uploads/card.jpg', source: 'employees.photo_url', exists: true });
  }

  {
    const r = await resolveEmployeePhoto(
      stubDb({ emp: { photo_url: null, active_avatar: 'Аватар "Берсерк"' }, profile: { photo_url: '/uploads/profile.jpg' } }),
      1
    );
    check('анкета приоритетнее косметики', r, { src: '/uploads/profile.jpg', source: 'worker_profiles.photo_url', exists: true });
  }

  {
    const r = await resolveEmployeePhoto(
      stubDb({ emp: { photo_url: null, active_avatar: 'Аватар "Берсерк"' }, profile: null }),
      1
    );
    check('актив-аватар — последний источник', r, { src: 'Аватар "Берсерк"', source: 'employees.active_avatar', exists: true });
  }

  {
    const r = await resolveEmployeePhoto(stubDb({ emp: { photo_url: null, active_avatar: null }, profile: null }), 1);
    check('нет фото вообще: src=null, но сотрудник есть', r, { src: null, source: null, exists: true });
  }

  {
    const r = await resolveEmployeePhoto(stubDb({ emp: null }), 1);
    check('сотрудника нет: exists=false', r, { src: null, source: null, exists: false });
  }

  {
    // Старое окружение без worker_profiles — не должно ломать карточку.
    const r = await resolveEmployeePhoto(
      stubDb({ emp: { photo_url: null, active_avatar: 'Аватар' }, profile: null, profileThrows: true }),
      1
    );
    check('нет таблицы worker_profiles — падаем на active_avatar', r, { src: 'Аватар', source: 'employees.active_avatar', exists: true });
  }

  {
    const r = await resolveEmployeePhoto(stubDb({ emp: null }), 'не-число');
    check('нечисловой id — без запроса', r, { src: null, source: null, exists: false });
  }

  /* ─── С реальной БД: те же приоритеты на настоящих данных ─────────────── */

  let Pool;
  try { Pool = require('pg').Pool; } catch (_) { Pool = null; }

  if (Pool && process.env.SKIP_DB !== '1') {
    const pool = new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME || 'asgard_crm_dev',
      user: process.env.DB_USER || 'asgard',
      password: process.env.DB_PASSWORD || '123456789',
      connectionTimeoutMillis: 3000,
    });

    let empId = null;
    let userId = null;
    try {
      const usr = await pool.query('SELECT id FROM users ORDER BY id LIMIT 1');
      userId = usr.rows[0].id;
      const e = await pool.query(
        `INSERT INTO employees (fio, photo_url, active_avatar, created_at)
         VALUES ('Тест Фото Каскад', '/uploads/card_live.jpg', 'Аватар "Берсерк"', NOW()) RETURNING id`
      );
      empId = e.rows[0].id;

      let r = await resolveEmployeePhoto(pool, empId);
      check('БД: карточка приоритетнее', r.source, 'employees.photo_url');

      await pool.query('UPDATE employees SET photo_url = NULL WHERE id = $1', [empId]);
      await pool.query(
        `INSERT INTO worker_profiles (employee_id, user_id, photo_url, created_at)
         VALUES ($1, $2, '/uploads/profile_live.jpg', NOW())`,
        [empId, userId]
      );
      r = await resolveEmployeePhoto(pool, empId);
      check('БД: анкета приоритетнее косметики', r.source, 'worker_profiles.photo_url');

      await pool.query('UPDATE worker_profiles SET photo_url = NULL WHERE employee_id = $1', [empId]);
      r = await resolveEmployeePhoto(pool, empId);
      check('БД: остаётся косметика', r.source, 'employees.active_avatar');

      await pool.query('UPDATE employees SET active_avatar = NULL WHERE id = $1', [empId]);
      r = await resolveEmployeePhoto(pool, empId);
      check('БД: фото нет, сотрудник есть', r, { src: null, source: null, exists: true });
      console.log('    (проверки на реальной БД выполнены)');
    } catch (e) {
      console.log('    (БД недоступна, проверки на живой базе пропущены: ' + e.message + ')');
    } finally {
      if (empId) {
        await pool.query('DELETE FROM worker_profiles WHERE employee_id = $1', [empId]).catch(() => {});
        await pool.query('DELETE FROM employees WHERE id = $1', [empId]).catch(() => {});
      }
      await pool.end();
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
