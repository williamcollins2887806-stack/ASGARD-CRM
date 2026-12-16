/**
 * Worker Profiles Routes — Анкета-характеристика сотрудника
 */

/**
 * Фото сотрудника из карточки «Дружины».
 *
 * Анкета исторически читала только `worker_profiles.photo_url` и
 * `users.avatar_url`. После V536 фото загружается в карточку сотрудника
 * (`employees.photo_url`), и анкета его не видела — показывала инициал при
 * живом снимке. Здесь один запрос, который закрывает этот разрыв.
 *
 * @param {{query: Function}} db
 * @param {number|string} employeeId
 * @returns {Promise<string|null>}
 */
async function cardPhotoUrl(db, employeeId) {
  const id = parseInt(employeeId, 10);
  if (isNaN(id)) return null;
  try {
    const { rows } = await db.query(
      `SELECT photo_url FROM employees WHERE id = $1 AND photo_url IS NOT NULL AND photo_url <> ''`,
      [id]
    );
    return (rows[0] && rows[0].photo_url) || null;
  } catch (_) {
    // Колонки photo_url нет в старом окружении — анкета работает без неё.
    return null;
  }
}

async function routes(fastify, options) {
  const db = fastify.db;

  // GET / — список всех анкет
  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request) => {
    const { rows } = await db.query(`
      SELECT wp.*,
             u.name AS user_name, u.avatar_url AS user_avatar, u.role AS user_role,
             cb.name AS created_by_name,
             ub.name AS updated_by_name
      FROM worker_profiles wp
      LEFT JOIN users u ON u.id = wp.user_id
      LEFT JOIN users cb ON cb.id = wp.created_by
      LEFT JOIN users ub ON ub.id = wp.updated_by
      ORDER BY wp.updated_at DESC
    `);
    return { rows };
  });

  // GET /:id — анкета по user_id или employee_id
  // G-12 F6 SECURITY: ограничение PII работника.
  //   Полный доступ: ADMIN / HR / HR_MANAGER / CHIEF_ENGINEER / директора / HEAD_PM / OFFICE_MANAGER.
  //   PM — только если сотрудник числится в его работе (через employee_assignments → works.pm_id).
  //   Сам себя (?by=user&id===user.id) — может всегда.
  //   Остальные роли (WAREHOUSE/PROC/TO/HEAD_TO/BUH) — 403.
  //   FIX (23.06.2026): OFFICE_MANAGER добавлен в PRIVILEGED — нужен доступ к анкете рабочего
  //   для редактирования карточки сотрудника (контакты, паспорт) в «Моей дружине».
  fastify.get('/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });

    const lookupBy = request.query.by || 'user'; // ?by=employee

    // RBAC gate
    const role = request.user.role;
    const PRIVILEGED = ['ADMIN', 'HR', 'HR_MANAGER', 'CHIEF_ENGINEER', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'HEAD_PM', 'OFFICE_MANAGER'];
    const isPrivileged = PRIVILEGED.includes(role);
    const isPM = role === 'PM';
    // Self-access по user_id
    const isSelfByUser = lookupBy !== 'employee' && id === request.user.id;
    let isSelfByEmployee = false;
    if (lookupBy === 'employee') {
      try {
        const empSelf = await db.query('SELECT 1 FROM employees WHERE id = $1 AND user_id = $2', [id, request.user.id]);
        if (empSelf.rows[0]) isSelfByEmployee = true;
      } catch (_) {}
    }
    if (!isPrivileged && !isPM && !isSelfByUser && !isSelfByEmployee) {
      return reply.code(403).send({ error: 'Нет доступа к анкете сотрудника' });
    }
    if (isPM && !isSelfByUser && !isSelfByEmployee) {
      // PM имеет доступ только если работник числится у него в активной работе.
      let allowed = false;
      try {
        if (lookupBy === 'employee') {
          const r = await db.query(
            `SELECT 1 FROM employee_assignments ea
             JOIN works w ON w.id = ea.work_id
             WHERE ea.employee_id = $1 AND w.pm_id = $2 AND ea.is_active = true LIMIT 1`,
            [id, request.user.id]);
          allowed = !!r.rows[0];
        } else {
          // lookupBy=user — ищем employee.user_id → employee_assignments → works.pm_id
          const r = await db.query(
            `SELECT 1 FROM employees e
             JOIN employee_assignments ea ON ea.employee_id = e.id
             JOIN works w ON w.id = ea.work_id
             WHERE e.user_id = $1 AND w.pm_id = $2 AND ea.is_active = true LIMIT 1`,
            [id, request.user.id]);
          allowed = !!r.rows[0];
        }
      } catch (_) {}
      if (!allowed) {
        return reply.code(403).send({ error: 'Нет доступа: сотрудник не назначен на ваши работы' });
      }
    }

    // Ищем профиль: сначала по user_id, потом по employee_id
    let rows;
    if (lookupBy === 'employee') {
      // Запрос по employee_id: сначала пробуем найти user_id через employees
      const empRes = await db.query('SELECT user_id, fio FROM employees WHERE id = $1', [id]);
      const emp = empRes.rows[0];
      if (!emp) return reply.code(404).send({ error: 'Сотрудник не найден' });

      let result;
      // Если есть user_id — ищем по нему
      if (emp.user_id) {
        result = await db.query(`
          SELECT wp.*,
                 u.name AS user_name, u.avatar_url AS user_avatar, u.role AS user_role, u.login,
                 cb.name AS created_by_name, ub.name AS updated_by_name
          FROM worker_profiles wp
          LEFT JOIN users u ON u.id = wp.user_id
          LEFT JOIN users cb ON cb.id = wp.created_by
          LEFT JOIN users ub ON ub.id = wp.updated_by
          WHERE wp.user_id = $1
        `, [emp.user_id]);
      }

      // Если не нашли по user_id — ищем по employee_id
      if (!result || !result.rows.length) {
        result = await db.query(`
          SELECT wp.*,
                 u.name AS user_name, u.avatar_url AS user_avatar, u.role AS user_role, u.login,
                 cb.name AS created_by_name, ub.name AS updated_by_name
          FROM worker_profiles wp
          LEFT JOIN users u ON u.id = wp.user_id
          LEFT JOIN users cb ON cb.id = wp.created_by
          LEFT JOIN users ub ON ub.id = wp.updated_by
          WHERE wp.employee_id = $1
        `, [id]);
      }

      rows = result.rows;

      if (!rows.length) {
        // Профиля нет — возвращаем данные сотрудника для создания
        const user = emp.user_id
          ? (await db.query('SELECT id, name, avatar_url, role, login FROM users WHERE id = $1', [emp.user_id])).rows[0]
          : null;
        return {
          profile: null,
          user: user || { id: emp.user_id || null, name: emp.fio || null },
          // Фото из карточки «Дружины»: анкеты ещё нет, а снимок уже загружен.
          // Без этого анкета показывала инициал при живом фото в карточке.
          employee_photo_url: await cardPhotoUrl(db, id),
          employee_id: id
        };
      }

      // Фото подтягиваем из карточки, если в самой анкете пусто.
      // Источник истины для «фото сотрудника» — карточка в Дружине; анкета
      // может быть старой или вовсе не заполненной (как у РП без анкеты).
      const profile = rows[0];
      if (!profile.photo_url) {
        profile.photo_url = await cardPhotoUrl(db, id);
      }

      return {
        profile,
        user: { id: rows[0].user_id, name: rows[0].user_name, avatar_url: rows[0].user_avatar, role: rows[0].user_role },
        employee_photo_url: profile.photo_url || null,
        employee_id: id
      };

    } else {
      // Классический lookup по user_id
      const result = await db.query(`
        SELECT wp.*,
               u.name AS user_name, u.avatar_url AS user_avatar, u.role AS user_role, u.login,
               cb.name AS created_by_name, ub.name AS updated_by_name
        FROM worker_profiles wp
        JOIN users u ON u.id = wp.user_id
        LEFT JOIN users cb ON cb.id = wp.created_by
        LEFT JOIN users ub ON ub.id = wp.updated_by
        WHERE wp.user_id = $1
      `, [id]);
      rows = result.rows;

      if (!rows.length) {
        const userRes = await db.query('SELECT id, name, avatar_url, role, login FROM users WHERE id = $1', [id]);
        if (!userRes.rows.length) return reply.code(404).send({ error: 'Пользователь не найден' });
        return { profile: null, user: userRes.rows[0] };
      }

      return { profile: rows[0], user: { id: id, name: rows[0].user_name, avatar_url: rows[0].user_avatar, role: rows[0].user_role } };
    }
  });

  // PUT /:id — upsert анкеты (поддерживает user_id и employee_id)
  fastify.put('/:id', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const id = parseInt(request.params.id, 10);
    if (!id) return reply.code(400).send({ error: 'Неверный id' });

    const { data, filled_count, total_count, overall_score, employee_id } = request.body || {};
    // `Object.prototype.hasOwnProperty` через точку безопаснее не вызывать:
    // тело запроса может прийти с null-прототипом или подменённым методом.
    const hasPhoto = !!request.body && Object.prototype.hasOwnProperty.call(request.body, 'photo_url');
    const photo_url = hasPhoto ? request.body.photo_url : undefined;
    const lookupBy = request.query.by || 'user';

    let userId = lookupBy === 'employee' ? null : id;
    let empId = lookupBy === 'employee' ? id : (employee_id || null);

    // Если ищем по employee — попробуем определить user_id
    if (lookupBy === 'employee' && !userId) {
      const empRes = await db.query('SELECT user_id FROM employees WHERE id = $1', [id]);
      if (empRes.rows[0] && empRes.rows[0].user_id) {
        userId = empRes.rows[0].user_id;
      }
    }

    // Проверяем существующий профиль
    let existing = null;
    if (userId) {
      const res = await db.query('SELECT id FROM worker_profiles WHERE user_id = $1', [userId]);
      existing = res.rows[0];
    }
    if (!existing && empId) {
      const res = await db.query('SELECT id FROM worker_profiles WHERE employee_id = $1', [empId]);
      existing = res.rows[0];
    }

    let result;
    if (existing) {
      // UPDATE
      result = await db.query(`
        UPDATE worker_profiles SET
          data = $1,
          filled_count = $2,
          total_count = $3,
          overall_score = $4,
          photo_url = ${hasPhoto ? '$5' : 'COALESCE($5, photo_url)'},
          employee_id = COALESCE($6, employee_id),
          user_id = COALESCE($7, user_id),
          updated_by = $8,
          updated_at = NOW()
        WHERE id = $9
        RETURNING *
      `, [JSON.stringify(data || {}), filled_count || 0, total_count || 20, overall_score || null,
          photo_url || null, empId, userId, request.user.id, existing.id]);
    } else {
      // INSERT
      result = await db.query(`
        INSERT INTO worker_profiles (user_id, employee_id, data, filled_count, total_count, overall_score, photo_url, created_by, updated_by)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
        RETURNING *
      `, [userId, empId, JSON.stringify(data || {}), filled_count || 0, total_count || 20,
          overall_score || null, photo_url || null, request.user.id]);
    }

    return { success: true, profile: result.rows[0] };
  });
}

module.exports = routes;
