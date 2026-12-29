/**
 * Auth Routes - Login, Register, Password Reset
 * ═══════════════════════════════════════════════════════════════════════════
 */

const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const { namePatronymic, normalizeFullName } = require('../lib/person-name');

async function routes(fastify, options) {
  const db = fastify.db;

  // ─────────────────────────────────────────────────────────────────────────────
  // Helper: Загрузка пермишенов пользователя (M1 - Модульные роли)
  // ─────────────────────────────────────────────────────────────────────────────
  async function loadUserPermissions(userId, role) {
    let permissions = {};

    // Персональный доступ к «Общему табелю» (settings.timesheet_global_viewer_user_ids).
    // Это НЕ роль: грант только добавляет синтетический модуль-пермишен, по которому
    // фронт-роутер/NAV пускают на #/timesheet. Роль пользователя не меняется.
    const { isGlobalViewerGranted } = require('../lib/timesheet-access');
    let timesheetGlobalGrant = false;
    try { timesheetGlobalGrant = await isGlobalViewerGranted(db, { id: userId }); } catch (_) {}

    // Персональный грант страницы выплат (#/payouts): синтетический модуль-пермишен,
    // роль не меняется (по образцу timesheet_global).
    const { hasPayoutAccess } = require('../lib/payouts-access');
    let payoutsGrant = false;
    try { payoutsGrant = await hasPayoutAccess(db, { id: userId, role }); } catch (_) {}

    // ADMIN получает всё
    if (role === 'ADMIN') {
      const { rows: mods } = await db.query('SELECT key as module_key FROM modules WHERE is_active = true');
      for (const m of mods) {
        permissions[m.module_key] = { read: true, write: true, delete: true };
      }
      return permissions;
    }
    const { rows: perms } = await db.query(
      'SELECT module_key, can_read, can_write, can_delete FROM user_permissions WHERE user_id = $1',
      [userId]
    );

    if (perms.length > 0) {
      for (const p of perms) {
        permissions[p.module_key] = { read: p.can_read, write: p.can_write, delete: p.can_delete };
      }
      if (timesheetGlobalGrant && !permissions.timesheet_global) {
        permissions.timesheet_global = { read: true, write: false, delete: false };
      }
      if (payoutsGrant && !permissions.payouts) {
        permissions.payouts = { read: true, write: true, delete: false };
      }
      return permissions;
    }

    const ROLE_INHERIT = {
      HEAD_PM: 'PM',
      HEAD_TO: 'TO',
      HR_MANAGER: 'HR',
      CHIEF_ENGINEER: 'WAREHOUSE'
    };
    const rolesToCheck = [role];
    if (ROLE_INHERIT[role]) rolesToCheck.push(ROLE_INHERIT[role]);

    const { rows: presetRows } = await db.query(
      `SELECT module_key, can_read, can_write, can_delete
       FROM role_presets
       WHERE role = ANY($1)
       ORDER BY can_write DESC, can_read DESC`,
      [rolesToCheck]
    );

    for (const p of presetRows) {
      if (!permissions[p.module_key]) {
        permissions[p.module_key] = { read: p.can_read, write: p.can_write, delete: p.can_delete };
      }
    }

    if (timesheetGlobalGrant && !permissions.timesheet_global) {
      permissions.timesheet_global = { read: true, write: false, delete: false };
    }
    if (payoutsGrant && !permissions.payouts) {
      permissions.payouts = { read: true, write: true, delete: false };
    }

    return permissions;
  }

  // Helper: Загрузка настроек меню пользователя
  async function loadMenuSettings(userId) {
    const { rows } = await db.query(
      'SELECT hidden_routes, route_order FROM user_menu_settings WHERE user_id = $1',
      [userId]
    );
    return rows[0] || { hidden_routes: [], route_order: [] };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/login
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/login', {
    // G-12 F11 SECURITY: rate-limit 5 попыток/минута на IP — защита от credential-stuffing.
    config: {
      rateLimit: { max: 5, timeWindow: '1 minute' }
    },
    schema: {
      body: {
        type: 'object',
        required: ['login', 'password'],
        properties: {
          login: { type: 'string' },
          password: { type: 'string' }
        }
      }
    }
  }, async (request, reply) => {
    const { login, password } = request.body;

    // Find user
    const result = await db.query(
      'SELECT * FROM users WHERE LOWER(login) = LOWER($1) OR LOWER(email) = LOWER($1)',
      [login]
    );

    const user = result.rows[0];

    if (!user) {
      return reply.code(401).send({ error: 'Неверный логин или пароль' });
    }

    if (!user.is_active) {
      return reply.code(403).send({ error: 'Аккаунт деактивирован' });
    }

    // Check password
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      return reply.code(401).send({ error: 'Неверный логин или пароль' });
    }

    // Update last login + honest last-seen (login counts as activity; Huginn
    // presence is derived solely from last_seen_at freshness).
    await db.query(
      'UPDATE users SET last_login_at = NOW(), last_seen_at = NOW() WHERE id = $1',
      [user.id]
    );

    const isHuginnGuest = !!user.is_huginn_guest || user.role === 'huginn_guest';
    const userData = {
      id: user.id,
      login: user.login,
      name: user.name,
      role: user.role,
      email: user.email,
      must_change_password: user.must_change_password || false,
      patronymic: user.patronymic || null,
      has_pin: !!user.pin_hash,
      is_huginn_guest: isHuginnGuest
    };

    // Huginn guests: no CRM PIN wall; messenger token only
    if (isHuginnGuest) {
      const token = fastify.jwt.sign({
        id: user.id,
        login: user.login,
        name: user.name,
        role: 'huginn_guest',
        email: user.email,
        pinVerified: true,
        is_huginn_guest: true
      });
      return { status: 'ok', token, user: { ...userData, role: 'huginn_guest', permissions: {}, menu_settings: {} } };
    }

    // Check if user needs to set up password (first login with temp password)
    if (user.must_change_password) {
      // SECURITY: Ограниченный токен до смены пароля (HIGH-7)
      const token = fastify.jwt.sign({
        id: user.id,
        login: user.login,
        name: user.name,
        role: user.role,
        email: user.email,
        pinVerified: false,
        mustChangePassword: true,
        is_huginn_guest: false
      });
      return {
        status: 'need_setup',
        token,
        user: userData
      };
    }

    // Check if user has PIN set - require PIN verification
    if (user.pin_hash) {
      // SECURITY: Ограниченный токен до ввода PIN (HIGH-7)
      const token = fastify.jwt.sign({
        id: user.id,
        login: user.login,
        name: user.name,
        role: user.role,
        email: user.email,
        pinVerified: false,
        is_huginn_guest: false
      });
      return {
        status: 'need_pin',
        token,
        user: userData
      };
    }

    // No PIN set - allow direct login with full access
    const token = fastify.jwt.sign({
      id: user.id,
      login: user.login,
      name: user.name,
      role: user.role,
      email: user.email,
      pinVerified: true,
      is_huginn_guest: false
    });

    // M1: Загрузка пермишенов и настроек меню
    const permissions = await loadUserPermissions(user.id, user.role);
    const menu_settings = await loadMenuSettings(user.id);

    return {
      status: 'ok',
      token,
      user: { ...userData, permissions, menu_settings }
    };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/register
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/register', {
    schema: {
      body: {
        type: 'object',
        required: ['login', 'password', 'name', 'email'],
        properties: {
          login: { type: 'string', minLength: 3 },
          password: { type: 'string', minLength: 6 },
          name: { type: 'string', minLength: 2 },
          patronymic: { type: 'string' },
          email: { type: 'string', format: 'email' }
        }
      }
    }
  }, async (request, reply) => {
    const { login, password, name, email, patronymic } = request.body;

    // Check if login exists
    const existing = await db.query(
      'SELECT id FROM users WHERE LOWER(login) = LOWER($1) OR LOWER(email) = LOWER($2)',
      [login, email]
    );

    if (existing.rows.length > 0) {
      return reply.code(409).send({ error: 'Пользователь с таким логином или email уже существует' });
    }

    // Hash password
    const passwordHash = await bcrypt.hash(password, 10);

    // ФИО: если отчество пришло отдельно — дописываем в name («Фамилия Имя Отчество»),
    // иначе приветствие/документы не увидят отчество.
    const fullName = normalizeFullName(name, patronymic);

    // Create user (pending approval)
    const result = await db.query(`
      INSERT INTO users (login, password_hash, name, patronymic, email, role, is_active, created_at)
      VALUES ($1, $2, $3, $4, $5, 'PENDING', false, NOW())
      RETURNING id, login, name, patronymic, email, role
    `, [login, passwordHash, fullName, patronymic || null, email]);

    // Create registration request
    await db.query(`
      INSERT INTO user_requests (user_id, status, created_at)
      VALUES ($1, 'pending', NOW())
    `, [result.rows[0].id]);

    return {
      message: 'Заявка на регистрацию отправлена. Ожидайте одобрения.',
      user: result.rows[0]
    };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // GET /api/auth/me
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.get('/me', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    const result = await db.query(
      'SELECT id, login, name, patronymic, email, role, created_at, last_login_at, pin_hash FROM users WHERE id = $1',
      [request.user.id]
    );

    if (!result.rows[0]) {
      return reply.code(404).send({ error: 'Пользователь не найден' });
    }

    const user = result.rows[0];

    // M1: Загрузка пермишенов и настроек меню
    const permissions = await loadUserPermissions(user.id, user.role);
    const menu_settings = await loadMenuSettings(user.id);

    const has_pin = !!user.pin_hash; delete user.pin_hash; return { user: { ...user, has_pin, permissions, menu_settings } };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/change-password
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/change-password', {
    preHandler: [fastify.authenticate],
    // G-12 F12 SECURITY: rate-limit 5/мин — защита от перебора текущего пароля.
    config: {
      rateLimit: { max: 5, timeWindow: '1 minute' }
    },
    schema: {
      body: {
        type: 'object',
        required: ['currentPassword', 'newPassword'],
        properties: {
          currentPassword: { type: 'string' },
          newPassword: { type: 'string', minLength: 6 }
        }
      }
    }
  }, async (request, reply) => {
    const { currentPassword, newPassword } = request.body;

    // Get current password hash
    const result = await db.query(
      'SELECT password_hash FROM users WHERE id = $1',
      [request.user.id]
    );

    if (!result.rows[0]) {
      return reply.code(404).send({ error: 'Пользователь не найден' });
    }

    // Verify current password
    const valid = await bcrypt.compare(currentPassword, result.rows[0].password_hash);
    if (!valid) {
      return reply.code(401).send({ error: 'Неверный текущий пароль' });
    }

    // Update password
    const newHash = await bcrypt.hash(newPassword, 10);
    await db.query(
      'UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2',
      [newHash, request.user.id]
    );

    return { message: 'Пароль успешно изменён' };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/change-pin
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/change-pin', {
    preHandler: [fastify.authenticate],
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['password', 'newPin'],
        properties: {
          password: { type: 'string' },
          newPin: { type: 'string', pattern: '^\\d{4}$' }
        }
      }
    }
  }, async (request, reply) => {
    const { password, newPin } = request.body;
    const userId = request.user.id;

    const { rows: [user] } = await db.query(
      'SELECT password_hash FROM users WHERE id = $1', [userId]
    );
    if (!user) return reply.code(404).send({ error: 'Пользователь не найден' });

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return reply.code(401).send({ error: 'Неверный пароль' });

    const pinHash = await bcrypt.hash(newPin, 10);
    await db.query(
      'UPDATE users SET pin_hash = $1, updated_at = NOW() WHERE id = $2',
      [pinHash, userId]
    );

    return { success: true, message: 'PIN успешно изменён' };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/reset-password-request
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/reset-password-request', {
    config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
    schema: {
      body: {
        type: 'object',
        required: ['email'],
        properties: {
          email: { type: 'string', format: 'email' }
        }
      }
    }
  }, async (request, reply) => {
    const { email } = request.body;

    // Find user
    const result = await db.query(
      'SELECT id, name, patronymic, email, telegram_chat_id FROM users WHERE LOWER(email) = LOWER($1)',
      [email]
    );

    if (!result.rows[0]) {
      // Don't reveal if email exists
      return { message: 'Если email существует, вы получите инструкции по сбросу пароля' };
    }

    const user = result.rows[0];

    // Generate temp password
    const tempPassword = uuidv4().slice(0, 8).toUpperCase();
    const tempHash = await bcrypt.hash(tempPassword, 10);

    // Store temp password with expiry
    await db.query(`
      UPDATE users
      SET temp_password_hash = $1, temp_password_expires = NOW() + INTERVAL '24 hours', updated_at = NOW()
      WHERE id = $2
    `, [tempHash, user.id]);

    // Send via Telegram if connected
    if (user.telegram_chat_id) {
      const telegram = require('../services/telegram');
      await telegram.sendTempPassword(user.id, tempPassword);
    }

    // Send via email (graceful: log + НЕ упасть, если SMTP не настроен)
    try {
      const { sendCrmEmail } = require('../services/crm-mailer');
      const resetUrl = process.env.PASSWORD_RESET_URL || 'https://92.242.61.184/reset-password';
      const safeName = namePatronymic(user.name, user.patronymic).replace(/[<>]/g, '');
      const safeTemp = String(tempPassword).replace(/[<>]/g, '');
      const html =
        `<p>Здравствуйте, ${safeName}!</p>` +
        `<p>Вы (или кто-то другой) запросили восстановление пароля в Asgard CRM.</p>` +
        `<p>Ваш временный пароль: <b style="font-family:monospace;font-size:16px">${safeTemp}</b></p>` +
        `<p>Перейдите по ссылке и задайте новый пароль: ` +
        `<a href="${resetUrl}?email=${encodeURIComponent(user.email)}">сбросить пароль</a></p>` +
        `<p>Временный пароль действителен 24 часа. Если вы не запрашивали восстановление — просто проигнорируйте это письмо.</p>` +
        `<p style="color:#888;font-size:12px">— Asgard CRM</p>`;
      const text =
        `Здравствуйте, ${safeName}!\n\n` +
        `Вы (или кто-то другой) запросили восстановление пароля в Asgard CRM.\n` +
        `Ваш временный пароль: ${safeTemp}\n\n` +
        `Перейдите по ссылке и задайте новый пароль:\n` +
        `${resetUrl}?email=${encodeURIComponent(user.email)}\n\n` +
        `Временный пароль действителен 24 часа.\n` +
        `Если вы не запрашивали восстановление — просто проигнорируйте это письмо.\n\n` +
        `— Asgard CRM`;
      // userId=null → транспорт берётся из email_accounts / settings.smtp_config / ENV.SMTP_HOST
      await sendCrmEmail(db.pool || db, null, {
        to: user.email,
        subject: 'Восстановление пароля Asgard CRM',
        text,
        html
      });
    } catch (mailErr) {
      // Graceful fallback: SMTP не настроен или транспорт упал — НЕ возвращаем ошибку юзеру,
      // чтобы (а) не палить существование email и (б) не блокировать восстановление через Telegram.
      try {
        (request.log && request.log.warn)
          ? request.log.warn({ err: mailErr.message, userId: user.id }, '[auth.reset-password-request] email отправить не удалось (SMTP не настроен?)')
          : console.warn('[auth.reset-password-request] email отправить не удалось:', mailErr.message);
      } catch (_) { /* swallow */ }
    }

    return { message: 'Если email существует, вы получите инструкции по сбросу пароля' };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/reset-password
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/reset-password', {
    config: { rateLimit: { max: 10, timeWindow: '15 minutes' } },
    schema: {
      body: {
        type: 'object',
        required: ['email', 'tempPassword', 'newPassword'],
        properties: {
          email: { type: 'string', format: 'email' },
          tempPassword: { type: 'string' },
          newPassword: { type: 'string', minLength: 6 }
        }
      }
    }
  }, async (request, reply) => {
    const { email, tempPassword, newPassword } = request.body;

    // Find user
    const result = await db.query(
      'SELECT id, temp_password_hash, temp_password_expires FROM users WHERE LOWER(email) = LOWER($1)',
      [email]
    );

    if (!result.rows[0]) {
      return reply.code(401).send({ error: 'Неверные данные для сброса пароля' });
    }

    const user = result.rows[0];

    // Check if temp password exists and not expired
    if (!user.temp_password_hash || new Date(user.temp_password_expires) < new Date()) {
      return reply.code(401).send({ error: 'Временный пароль истёк или не существует' });
    }

    // Verify temp password
    const valid = await bcrypt.compare(tempPassword, user.temp_password_hash);
    if (!valid) {
      return reply.code(401).send({ error: 'Неверный временный пароль' });
    }

    // Update password
    const newHash = await bcrypt.hash(newPassword, 10);
    await db.query(`
      UPDATE users 
      SET password_hash = $1, temp_password_hash = NULL, temp_password_expires = NULL, updated_at = NOW()
      WHERE id = $2
    `, [newHash, user.id]);

    return { message: 'Пароль успешно изменён' };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/send-telegram-password
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/send-telegram-password', {
    preHandler: [fastify.authenticate],
    schema: {
      body: {
        type: 'object',
        required: ['userId'],
        properties: {
          userId: { type: 'integer' }
        }
      }
    }
  }, async (request, reply) => {
    const { userId } = request.body;
    
    if (request.user.role !== 'ADMIN') {
      return reply.code(403).send({ error: 'Только администратор может отправлять пароли' });
    }

    const result = await db.query(
      'SELECT id, login, name, telegram_chat_id FROM users WHERE id = $1',
      [userId]
    );

    if (!result.rows[0]) {
      return reply.code(404).send({ error: 'Пользователь не найден' });
    }

    const user = result.rows[0];

    if (!user.telegram_chat_id) {
      return reply.code(400).send({ error: 'У пользователя не привязан Telegram' });
    }

    // Generate temp password (криптографически безопасная генерация)
    const tempPassword = crypto.randomBytes(6).toString('base64').slice(0, 8) + crypto.randomBytes(3).toString('hex').slice(0, 4).toUpperCase();
    const tempHash = await bcrypt.hash(tempPassword, 10);
    const expires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await db.query(`
      UPDATE users 
      SET temp_password_hash = $1, temp_password_expires = $2, updated_at = NOW()
      WHERE id = $3
    `, [tempHash, expires, userId]);

    // Send via Telegram
    const telegram = require('../services/telegram');
    const sent = await telegram.sendTempPassword(userId, tempPassword);

    if (sent) {
      return { success: true, message: `Пароль отправлен пользователю ${user.name}` };
    } else {
      return reply.code(500).send({ error: 'Не удалось отправить сообщение в Telegram' });
    }
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/setup-credentials (первый вход - смена пароля и PIN)
  // SECURITY FIX: userId берётся из JWT токена, не из body (CRIT-1)
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/setup-credentials', {
    preHandler: [fastify.authenticate]
  }, async (request, reply) => {
    // SECURITY: userId из JWT, не из body — предотвращение IDOR
    const userId = request.user.id;
    const { newPassword, pin } = request.body;

    if (!newPassword || newPassword.length < 6) {
      return reply.code(400).send({ error: 'Пароль минимум 6 символов' });
    }
    if (!pin || !/^\d{4}$/.test(pin)) {
      return reply.code(400).send({ error: 'PIN должен быть 4 цифры' });
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    const pinHash = await bcrypt.hash(pin, 10);

    await db.query(`
      UPDATE users
      SET password_hash = $1, pin_hash = $2, must_change_password = false, updated_at = NOW()
      WHERE id = $3
    `, [newHash, pinHash, userId]);

    // SECURITY FIX: Не возвращаем password_hash (HIGH-5)
    const result = await db.query(
      'SELECT id, login, name, role, email, patronymic FROM users WHERE id = $1',
      [userId]
    );
    const user = result.rows[0];

    // Генерируем новый токен с pinVerified: true
    const token = fastify.jwt.sign({
      id: user.id,
      login: user.login,
      name: user.name,
      role: user.role,
      email: user.email,
      pinVerified: true
    });

    // M1: Загрузка пермишенов и настроек меню
    const permissions = await loadUserPermissions(user.id, user.role);
    const menu_settings = await loadMenuSettings(user.id);

    return {
      success: true,
      token,
      user: {
        id: user.id,
        login: user.login,
        name: user.name,
        patronymic: user.patronymic || null,
        role: user.role,
        email: user.email,
        must_change_password: false,
        permissions,
        menu_settings
      }
    };
  });

  // ─────────────────────────────────────────────────────────────────────────────
  // POST /api/auth/verify-pin
  // SECURITY FIX: userId из JWT + rate limit 5/min (CRIT-2, HIGH-6)
  // ─────────────────────────────────────────────────────────────────────────────
  fastify.post('/verify-pin', {
    preHandler: [fastify.authenticate],
    config: {
      rateLimit: {
        max: 5,
        timeWindow: '1 minute',
        keyGenerator: (request) => request.user?.id || request.ip
      }
    }
  }, async (request, reply) => {
    // SECURITY: userId из JWT, не из body — предотвращение IDOR
    const userId = request.user.id;
    const { pin } = request.body;

    if (!pin) {
      return reply.code(400).send({ error: 'PIN обязателен' });
    }

    const result = await db.query('SELECT pin_hash FROM users WHERE id = $1', [userId]);
    if (!result.rows[0]) {
      return reply.code(404).send({ error: 'Пользователь не найден' });
    }

    const validPin = await bcrypt.compare(pin, result.rows[0].pin_hash);
    if (!validPin) {
      return reply.code(401).send({ error: 'Неверный PIN' });
    }

    // SECURITY: Генерируем новый токен с pinVerified: true (HIGH-7)
    const userResult = await db.query(
      'SELECT id, login, name, patronymic, role, email, is_huginn_guest FROM users WHERE id = $1',
      [userId]
    );
    const user = userResult.rows[0];
    const guest = !!user.is_huginn_guest || user.role === 'huginn_guest';

    const newToken = fastify.jwt.sign({
      id: user.id,
      login: user.login,
      name: user.name,
      role: guest ? 'huginn_guest' : user.role,
      email: user.email,
      pinVerified: true,
      is_huginn_guest: guest
    });

    // M1: Загрузка пермишенов и настроек меню
    const permissions = await loadUserPermissions(user.id, user.role);
    const menu_settings = await loadMenuSettings(user.id);

    return {
      success: true,
      token: newToken,
      user: {
        id: user.id,
        login: user.login,
        name: user.name,
        patronymic: user.patronymic || null,
        role: user.role,
        email: user.email,
        permissions,
        menu_settings
      }
    };
  });
}

module.exports = routes;
