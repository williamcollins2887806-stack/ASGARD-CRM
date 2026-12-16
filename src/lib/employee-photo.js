'use strict';

/**
 * Источник фотографии сотрудника — каскад из трёх мест.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * ПОЧЕМУ ТРИ ИСТОЧНИКА, А НЕ ОДИН
 * ═══════════════════════════════════════════════════════════════════════════
 * 1) `employees.photo_url` (V536) — фото, загруженное в карточку сотрудника.
 *    Основной источник; пишется роутом POST /api/staff/employees/:id/photo.
 *
 * 2) `worker_profiles.photo_url` — снимок из «Анкеты-характеристики». Именно
 *    оттуда его берёт биометрия (`src/services/attendance/photo.js`), поэтому
 *    при загрузке фото в карточку пишем в оба места. Если карточку заполняли
 *    только через анкету, снимок есть здесь.
 *
 * 3) `employees.active_avatar` — ЛЕГАСИ. Это НЕ фотография: там название
 *    косметического аватара игрового модуля («Аватар "Берсерк"»). Читаем
 *    последним, чтобы не сломать старые карточки, где других данных нет.
 *
 * Каскад вынесен из роута в отдельную функцию, потому что его надо проверять
 * на реальной БД без поднятия Fastify (см. tests/employee-photo-cascade.test.js).
 * Раньше чтение было зашито в обработчик, и «фото не показывается» ловилось
 * только руками в браузере.
 */

/**
 * @param {{ query: Function }} db — инстанс с методом query(sql, params)
 * @param {number|string} employeeId
 * @returns {Promise<{ src: string|null, source: string|null, exists: boolean }>}
 */
async function resolveEmployeePhoto(db, employeeId) {
  const id = parseInt(employeeId, 10);
  if (isNaN(id)) return { src: null, source: null, exists: false };

  const { rows } = await db.query(
    'SELECT active_avatar, photo_url FROM employees WHERE id = $1',
    [id]
  );
  if (!rows[0]) return { src: null, source: null, exists: false };

  if (rows[0].photo_url) {
    return { src: rows[0].photo_url, source: 'employees.photo_url', exists: true };
  }

  // Анкета может отсутствовать (или таблицы нет в старом окружении) — не падаем.
  try {
    const prof = await db.query(
      `SELECT photo_url FROM worker_profiles
        WHERE employee_id = $1 AND photo_url IS NOT NULL
        ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1`,
      [id]
    );
    if (prof.rows[0] && prof.rows[0].photo_url) {
      return { src: prof.rows[0].photo_url, source: 'worker_profiles.photo_url', exists: true };
    }
  } catch (_) { /* таблицы нет / нет прав — идём дальше по каскаду */ }

  if (rows[0].active_avatar) {
    return { src: rows[0].active_avatar, source: 'employees.active_avatar', exists: true };
  }

  return { src: null, source: null, exists: true };
}

module.exports = { resolveEmployeePhoto };
