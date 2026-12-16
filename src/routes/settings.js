/**
 * Settings Routes
 */

// ═══════════════════════════════════════════════════════════════════════════
// SECURITY: Скрытие чувствительных настроек от не-админов (HIGH-11)
// ═══════════════════════════════════════════════════════════════════════════
const SENSITIVE_KEYS = [
  'smtp_config', 'smtp_from', 'smtp_password', 'api_keys', 'telegram_bot_token',
  'mango', 'mango_api_key', 'mango_api_salt', 'mango_config',
  'pbx_config', 'ami_secret', 'speechkit', 'yandex_api_keys'
];

async function routes(fastify, options) {
  const db = fastify.db;

  fastify.get('/', { preHandler: [fastify.authenticate] }, async (request) => {
    const result = await db.query('SELECT * FROM settings');
    const settings = {};
    const isAdmin = request.user.role === 'ADMIN';

    for (const row of result.rows) {
      // SECURITY: Скрываем чувствительные настройки от не-админов (HIGH-11)
      if (!isAdmin && SENSITIVE_KEYS.includes(row.key)) {
        continue;
      }

      try {
        settings[row.key] = JSON.parse(row.value_json);
      } catch (e) {
        settings[row.key] = row.value_json;
      }
    }
    return { settings };
  });

  // ВАЖНО: Специфичные маршруты ДОЛЖНЫ быть ДО параметризованных
  // References (tender_statuses, reject_reasons, etc.)
  fastify.get('/refs/all', { preHandler: [fastify.authenticate] }, async (request) => {
    const result = await db.query("SELECT * FROM settings WHERE key = 'refs'");
    if (!result.rows[0]) {
      return {
        refs: {
          tender_statuses: ['Черновик', 'Новый', 'На анализе', 'Отправлено на просчёт', 'Согласование ТКП', 'ТКП согласовано', 'Готово к отправке КП', 'КП отправлено', 'Выиграли', 'Проиграли', 'Не подходит'],
          work_statuses: ['Новая', 'Подготовка', 'Мобилизация', 'В работе', 'На паузе', 'Подписание акта', 'Работы сдали', 'Закрыт'],
          reject_reasons: ['Цена', 'Сроки', 'Выбрали другого', 'Отмена тендера'],
          expense_categories: ['ФОТ', 'Логистика', 'Проживание', 'Материалы', 'Субподряд', 'Прочее']
        }
      };
    }
    return { refs: JSON.parse(result.rows[0].value_json) };
  });

  // ── Чек-лист анализа (D-203) — специфичные маршруты ДО параметризованных ──
  const CHECKLIST_ADMIN_ROLES = ['ADMIN', 'HEAD_TO'];

  fastify.get('/analysis-checklist-template', {
    preHandler: [fastify.requireRoles(CHECKLIST_ADMIN_ROLES)]
  }, async () => {
    const checklist = require('../services/analysis-checklist');
    const questions = await checklist.getTemplate(db);
    return { questions, defaults: checklist.DEFAULT_TEMPLATE };
  });

  fastify.put('/analysis-checklist-template', {
    preHandler: [fastify.requireRoles(CHECKLIST_ADMIN_ROLES)]
  }, async (request, reply) => {
    const checklist = require('../services/analysis-checklist');
    const body = request.body || {};
    const raw = body.questions !== undefined ? body.questions : body.value;
    if (body.reset === true) {
      await db.query(`
        INSERT INTO settings (key, value_json, updated_at)
        VALUES ($1, $2, NOW())
        ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()
      `, [checklist.SETTINGS_KEY, JSON.stringify(checklist.DEFAULT_TEMPLATE)]);
      return { questions: checklist.DEFAULT_TEMPLATE, reset: true };
    }
    const questions = checklist.normalizeTemplate(raw);
    const requiredCount = questions.filter((q) => q.required).length;
    if (requiredCount < 1) {
      return reply.code(400).send({ error: 'Нужен хотя бы один обязательный вопрос' });
    }
    await db.query(`
      INSERT INTO settings (key, value_json, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()
    `, [checklist.SETTINGS_KEY, JSON.stringify(questions)]);
    return { questions };
  });

  /**
   * D-549 (01.12.2026): список контрагентов, чьи счета идут бухгалтеру БЕЗ
   * согласования директора. Правит офис-менеджер, директора и админ.
   *
   * ПОЧЕМУ ОТДЕЛЬНЫЕ РОУТЫ, А НЕ ОБЩИЙ /:key. У общей настройки нет валидации:
   * через неё можно записать что угодно, включая ИНН из одной цифры, и счёт
   * уйдёт мимо директора по ошибке ввода. Здесь проверяем ИНН, лимит и дубли.
   *
   * ЧИТАТЬ разрешено и бухгалтерии: она видит в очереди пометку «без
   * согласования» и должна понимать, откуда она взялась.
   */
  const AUTO_APPROVE_ROLES = ['ADMIN', 'OFFICE_MANAGER', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV', 'DIRECTOR'];
  const AUTO_APPROVE_READ_ROLES = AUTO_APPROVE_ROLES.concat(['BUH', 'HEAD_PM']);

  fastify.get('/auto-approve-contractors', { preHandler: [fastify.requireRoles(AUTO_APPROVE_READ_ROLES)] },
    async () => {
      const autoApprove = require('../services/auto-approve');
      const rules = await autoApprove.loadRules(db, { noCache: true });
      let last = null;
      try {
        const r = await db.query('SELECT value_json, updated_at FROM settings WHERE key=$1',
          [autoApprove.SETTINGS_KEY + '_last']);
        if (r.rows[0]) {
          last = typeof r.rows[0].value_json === 'string'
            ? JSON.parse(r.rows[0].value_json) : r.rows[0].value_json;
          last = Object.assign({}, last, { updated_at: r.rows[0].updated_at });
        }
      } catch (_) { /* истории может не быть */ }
      return { rules, last_edit: last };
    });

  fastify.put('/auto-approve-contractors', { preHandler: [fastify.requireRoles(AUTO_APPROVE_ROLES)] },
    async (request, reply) => {
      const autoApprove = require('../services/auto-approve');
      const body = request.body || {};
      const input = Array.isArray(body.rules) ? body.rules : body;
      const norm = autoApprove.normalizeRules(input);
      if (!norm.ok) return reply.code(400).send({ error: norm.error, code: 'invalid_rules' });
      const saved = await autoApprove.saveRules(db, norm.rules, request.user.id);
      return { ok: true, rules: saved };
    });

  fastify.get('/:key', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { key } = request.params;
    const isAdmin = request.user.role === 'ADMIN';

    // SECURITY: Блокируем доступ к чувствительным настройкам для не-админов (HIGH-11)
    if (!isAdmin && SENSITIVE_KEYS.includes(key)) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Доступ к этой настройке запрещён' });
    }

    const result = await db.query('SELECT * FROM settings WHERE key = $1', [key]);
    if (!result.rows[0]) return { key, value: null };
    try {
      return { key: result.rows[0].key, value: JSON.parse(result.rows[0].value_json) };
    } catch (e) {
      return { key: result.rows[0].key, value: result.rows[0].value_json };
    }
  });

  fastify.put('/:key', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    const { key } = request.params;
    const { value } = request.body;
    const valueJson = JSON.stringify(value);
    const userId = request.user.id;
    const userRole = request.user.role;

    // Разрешаем пользователям сохранять только свои dash_layout настройки
    // Остальные настройки могут менять только админы
    const isUserOwnDashLayout = key.startsWith('dash_layout_') && key === `dash_layout_${userId}`;
    const isAdmin = userRole === 'ADMIN';

    if (!isUserOwnDashLayout && !isAdmin) {
      return reply.code(403).send({ error: 'Доступ запрещён' });
    }

    await db.query(`
      INSERT INTO settings (key, value_json, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()
    `, [key, valueJson]);

    return { key, value };
  });

  fastify.delete('/:key', { preHandler: [fastify.requireRoles(['ADMIN'])] }, async (request, reply) => {
    const result = await db.query('DELETE FROM settings WHERE key = $1 RETURNING key', [request.params.key]);
    if (!result.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    return { message: 'Удалено' };
  });
}

module.exports = routes;
