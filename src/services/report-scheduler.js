'use strict';

/**
 * ASGARD CRM — Планировщик отчётов по звонкам
 * Расписание: Пн-Сб (рабочие дни), Вс — выходной
 * Понедельник: сводный отчёт за Сб+Вс
 * Вт-Сб: отчёт за предыдущий день
 * Еженедельный: Пн в 10:00 МСК за Пн-Сб предыдущей недели
 * Ежемесячный: 1-е число в 10:00 МСК
 */

const cron = require('node-cron');
const CallReportGenerator = require('./call-report-generator');

class ReportScheduler {
  constructor(db, aiProvider, notifyFn, log) {
    this.db = db;
    this.generator = new CallReportGenerator(db, aiProvider);
    this.notify = notifyFn;
    this.log = log || console;
    this.jobs = [];
    // D-311: замки живут в БД (cron_locks), но stop() чистит и локальный Map.
    // Поле не инициализировалось → `this._locks.clear()` падало на закрытии
    // («Cannot read properties of undefined (reading 'clear')»), из-за чего
    // fastify.close() на проде отваливался КАЖДЫЙ рестарт.
    this._locks = new Map();
    // NOTE: Locks are now persistent in DB (see _acquireLock/_releaseLock)
    // to prevent duplicate sends when multiple node processes run simultaneously
  }

  async start() {
    const tz = { timezone: 'Europe/Moscow' };

    try {
      // ПО РЕШЕНИЮ ЗАКАЗЧИКА 14.11.2026 ежедневный отчёт убран из рассылки:
      // остались недельный, месячный и годовой. Ежедневная сводка дублировала
      // недельную и шумела в почте; оперативная работа с заявками идёт через
      // CRM, а не через письмо.
      //
      // Ежедневный: 08:00 МСК Пн-Сб — ОТКЛЮЧЁН намеренно (см. выше).
      // const dailyJob = cron.schedule('0 8 * * 1-6', ...);

      // Еженедельный: 10:00 МСК по понедельникам
      const weeklyJob = cron.schedule('0 10 * * 1', async () => {
        await this._runWeekly();
      }, tz);
      this.jobs.push(weeklyJob);
      this.log.info('[ReportScheduler] Weekly reports: 10:00 MSK Monday');

      // Ежемесячный: 10:00 МСК 1-го числа
      const monthlyJob = cron.schedule('0 10 1 * *', async () => {
        await this._runMonthly();
      }, tz);
      this.jobs.push(monthlyJob);
      this.log.info('[ReportScheduler] Monthly reports: 10:00 MSK 1st of month');

      // Годовой: 10:00 МСК 1 января — итог за прошедший год.
      const yearlyJob = cron.schedule('0 10 1 1 *', async () => {
        await this._runYearly();
      }, tz);
      this.jobs.push(yearlyJob);
      this.log.info('[ReportScheduler] Yearly reports: 10:00 MSK Jan 1');
    } catch (err) {
      this.log.error({ err }, '[ReportScheduler] Start error');
    }
  }

  stop() {
    for (const job of this.jobs) {
      try { job.stop(); } catch (_) {}
    }
    this.jobs = [];
    // D-311: защита на случай объекта, собранного не через конструктор
    // (тесты, старые вызовы) — иначе снова упадёт на закрытии.
    try { if (this._locks && typeof this._locks.clear === 'function') this._locks.clear(); } catch (_) {}
  }

  async _runDaily() {
    const now = new Date();
    const mskDay = this._getMoscowDayOfWeek(now);
    const lockKey = `daily_${now.toISOString().slice(0, 10)}`;

    // Acquire persistent DB lock to prevent duplicates across multiple node processes
    const lockAcquired = await this._acquireLock(lockKey, 300); // 5min TTL
    if (!lockAcquired) {
      this.log.info(`[ReportScheduler] Daily report already processing for ${lockKey}, skipping`);
      return;
    }

    try {
      let dateFrom, dateTo, label, reportSubType;

      if (mskDay === 1) {
        // Понедельник — сводный за Сб+Вс
        const sunday = this._addDays(now, -1);
        const saturday = this._addDays(now, -2);
        dateFrom = this._fmtISO(saturday);
        dateTo = this._fmtISO(sunday);
        label = `Выходные (${this._fmtRu(saturday)} — ${this._fmtRu(sunday)})`;
        reportSubType = 'weekend';
      } else {
        // Вт-Сб — отчёт за вчера
        const yesterday = this._addDays(now, -1);
        dateFrom = this._fmtISO(yesterday);
        dateTo = dateFrom;
        label = this._fmtRu(yesterday);
        reportSubType = 'daily';
      }

      this.log.info(`[ReportScheduler] Daily ${reportSubType}: ${dateFrom} — ${dateTo}`);
      const report = await this.generator.generate('daily', dateFrom, dateTo);

      await this._deliver(report, 'daily', label);
    } catch (err) {
      this.log.error({ err }, '[ReportScheduler] Daily failed');
    } finally {
      await this._releaseLock(lockKey);
    }
  }

  async _runWeekly() {
    const lockKey = `weekly_${new Date().toISOString().slice(0, 10)}`;

    // Acquire persistent DB lock
    const lockAcquired = await this._acquireLock(lockKey, 300);
    if (!lockAcquired) {
      this.log.info(`[ReportScheduler] Weekly report already processing for ${lockKey}, skipping`);
      return;
    }

    try {
      const now = new Date();
      // Пн-Сб предыдущей недели (6 рабочих дней)
      const lastMonday = this._addDays(now, -7);
      const lastSaturday = this._addDays(now, -2);
      const dateFrom = this._fmtISO(lastMonday);
      const dateTo = this._fmtISO(lastSaturday);
      const label = `Неделя (${this._fmtRu(lastMonday)} — ${this._fmtRu(lastSaturday)})`;

      this.log.info(`[ReportScheduler] Weekly: ${dateFrom} — ${dateTo}`);
      const report = await this.generator.generate('weekly', dateFrom, dateTo);

      await this._deliver(report, 'weekly', label);
    } catch (err) {
      this.log.error({ err }, '[ReportScheduler] Weekly failed');
    } finally {
      await this._releaseLock(lockKey);
    }
  }

  async _runMonthly() {
    const lockKey = `monthly_${new Date().toISOString().slice(0, 7)}`;

    // Acquire persistent DB lock
    const lockAcquired = await this._acquireLock(lockKey, 300);
    if (!lockAcquired) {
      this.log.info(`[ReportScheduler] Monthly report already processing for ${lockKey}, skipping`);
      return;
    }

    try {
      const now = new Date();
      const firstOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const lastOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0);
      const dateFrom = this._fmtISO(firstOfLastMonth);
      const dateTo = this._fmtISO(lastOfLastMonth);
      const label = firstOfLastMonth.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });

      this.log.info(`[ReportScheduler] Monthly: ${dateFrom} — ${dateTo}`);
      const report = await this.generator.generate('monthly', dateFrom, dateTo);

      await this._deliver(report, 'monthly', label);
    } catch (err) {
      this.log.error({ err }, '[ReportScheduler] Monthly failed');
    } finally {
      await this._releaseLock(lockKey);
    }
  }

  async _runYearly() {
    const now = new Date();
    const year = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
    const lockKey = `yearly_${year}`;

    const lockAcquired = await this._acquireLock(lockKey, 3600);
    if (!lockAcquired) {
      this.log.info(`[ReportScheduler] Yearly report already processing for ${lockKey}, skipping`);
      return;
    }

    try {
      const dateFrom = `${year}-01-01`;
      const dateTo = `${year}-12-31`;
      const label = `за ${year} год`;

      this.log.info(`[ReportScheduler] Yearly: ${dateFrom} — ${dateTo}`);
      const report = await this.generator.generate('yearly', dateFrom, dateTo);

      await this._deliver(report, 'yearly', label);
    } catch (err) {
      this.log.error({ err }, '[ReportScheduler] Yearly failed');
    } finally {
      await this._releaseLock(lockKey);
    }
  }

  // ════════════════════════════════════════════
  // Доставка отчётов
  // ════════════════════════════════════════════

  async _deliver(report, reportType, label) {
    if (!report) return;

    try {
      // Получаем пользователей с их персональными настройками.
      // Заказчик 19.10.2026: рассылка уходила на ТЕСТОВЫЕ ящики
      // (test_admin@test.asgard.local, test_director_*@test.asgard.local) — домен
      // не существует, Yandex возвращал bounce, в ящике накопилось 653 письма.
      // Фильтр на уровне SQL + проверка адреса перед отправкой (двойная защита:
      // даже если в БД заведётся тестовый пользователь, письмо не уйдёт).
      const { rows: users } = await this.db.query(`
        SELECT u.id, u.email, u.name, u.role,
          COALESCE(p.is_enabled, true) as pref_enabled,
          COALESCE(p.via_crm, true)    as pref_crm,
          COALESCE(p.via_huginn, true) as pref_huginn,
          COALESCE(p.via_email, true)  as pref_email
        FROM users u
        LEFT JOIN call_report_user_prefs p ON p.user_id = u.id AND p.report_type = $1
        WHERE u.role IN ('ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV')
          AND u.is_active = true
          AND COALESCE(p.is_enabled, true) = true
          AND COALESCE(u.email, '') <> ''
          AND u.email NOT ILIKE '%@test.%'
          AND u.email NOT ILIKE '%@%.local'
          AND u.email NOT ILIKE '%@example.%'
          AND u.email NOT ILIKE 'test\\_%'
          AND COALESCE(u.login, '') NOT ILIKE 'test\\_%'
          AND COALESCE(u.login, '') <> 'mimir_bot'
      `, [reportType]);

      for (const user of users) {
        try {
          // 1. CRM-уведомление
          if (user.pref_crm && this.notify) {
            await this.notify(this.db, {
              user_id: user.id,
              title: `📊 Отчёт: ${label}`,
              message: report.title || label,
              type: 'call_report',
              link: `#/telephony?tab=analytics&report=${report.id}`
            });
          }

          // 2. SSE (всегда)
          try {
            const { sendToUser } = require('../routes/sse');
            sendToUser(user.id, 'call_report:ready', {
              report_id: report.id,
              report_type: reportType,
              title: label
            });
          } catch (_) {}

          // 3. Мимир-дайджест в Huginn
          if (user.pref_huginn) {
            await this._sendMimirDigest(report, user.id, label);
          }

          // 4. Email-рассылка (красивый HTML-отчёт)
          if (user.pref_email && user.email) {
            try {
              const { generateReportEmail } = require('./call-report-email');
              const crmMailer = require('./crm-mailer');
              const _typeNames = { daily: 'ежедневный', weekly: 'еженедельный', monthly: 'ежемесячный', yearly: 'годовой' };
              await crmMailer.sendCrmEmail(this.db, null, {
                to: user.email,
                subject: `📊 Ваш ${_typeNames[reportType] || 'ежедневный'} отчёт по звонкам`,
                html: generateReportEmail(report),
                text: (report.summary_text || '').slice(0, 500)
              });
              this.log.info(`[ReportScheduler] Email sent to ${user.email}`);
            } catch (emailErr) {
              const isNotConfigured = emailErr.message?.includes('Не настроен');
              const logFn = isNotConfigured ? 'warn' : 'error';
              this.log[logFn](`[ReportScheduler] Email to ${user.email}: ${emailErr.message}`);
            }
          }

        } catch (e) {
          this.log.error(`[ReportScheduler] Deliver to user ${user.id}:`, e.message);
        }
      }

      this.log.info(`[ReportScheduler] Report #${report.id} delivered to ${users.length} users`);
    } catch (err) {
      this.log.error({ err }, '[ReportScheduler] Deliver error');
    }
  }

  async _sendMimirDigest(report, directorId, label) {
    try {
      const db = this.db;

      // Бот Мимир
      let mimirRes = await db.query("SELECT id FROM users WHERE login = 'mimir_bot' LIMIT 1");
      if (!mimirRes.rows.length) {
        mimirRes = await db.query(
          "INSERT INTO users (login, name, role, is_active, created_at) VALUES ('mimir_bot', 'Мимир', 'BOT', true, NOW()) RETURNING id"
        );
      }
      const mimirId = mimirRes.rows[0].id;

      // Direct чат с директором (таблица chats, not chat_groups)
      let chatRes = await db.query(`
        SELECT c.id FROM chats c
        JOIN chat_group_members m1 ON m1.chat_id = c.id AND m1.user_id = $1
        JOIN chat_group_members m2 ON m2.chat_id = c.id AND m2.user_id = $2
        WHERE c.is_group = false AND c.type = 'direct'
        LIMIT 1
      `, [mimirId, directorId]);

      let chatId;
      if (!chatRes.rows.length) {
        const dirUser = await db.query('SELECT name FROM users WHERE id = $1', [directorId]);
        const chatName = `Мимир — ${dirUser.rows[0]?.name || 'Директор'}`;
        const nc = await db.query(
          "INSERT INTO chats (name, type, is_group, created_at, last_message_at) VALUES ($1, 'direct', false, NOW(), NOW()) RETURNING id",
          [chatName]
        );
        chatId = nc.rows[0].id;
        await db.query(
          "INSERT INTO chat_group_members (chat_id, user_id, role, joined_at) VALUES ($1, $2, 'owner', NOW()), ($1, $3, 'member', NOW())",
          [chatId, mimirId, directorId]
        );
      } else {
        chatId = chatRes.rows[0].id;
      }

      // Краткий дайджест
      let stats = {};
      try { stats = typeof report.stats_json === 'string' ? JSON.parse(report.stats_json) : (report.stats_json || {}); } catch (_) {}

      let msg = `**Отчёт по звонкам — ${label}**\n\n`;
      msg += `Всего: **${stats.totalCalls || 0}**  |  Целевые: **${stats.targetCalls || 0}**  |  Пропущ.: **${stats.missedCalls || 0}**\n`;
      if (stats.avgDuration) msg += `Средн. длительность: **${Math.round(stats.avgDuration)}** сек\n`;
      msg += `\n${(report.summary_text || '').slice(0, 300)}`;
      msg += `\n\n[Открыть полный отчёт](#/telephony?tab=analytics&report=${report.id})`;

      // chat_messages: колонка text + message_type + metadata.is_mimir_bot
      // (фронт по is_mimir_bot включает markdown-рендер для ответов Мимира).
      const result = await db.query(
        `INSERT INTO chat_messages (chat_id, user_id, user_name, text, message, message_type, metadata, created_at)
         VALUES ($1, $2, 'Мимир', $3, $3, 'text', $4::jsonb, NOW()) RETURNING *`,
        [chatId, mimirId, msg, JSON.stringify({ is_mimir_bot: true })]
      );

      // Обновим last_message_at в чате
      await db.query(
        "UPDATE chats SET last_message_at = NOW() WHERE id = $1",
        [chatId]
      ).catch(() => {});

      // SSE — как обычное сообщение чата (message + is_mimir_bot, чтобы
      // клиент отрисовал markdown Мимира).
      try {
        const { sendToUser } = require('../routes/sse');
        sendToUser(directorId, 'chat:new_message', {
          chat_id: chatId,
          message: {
            id: result.rows[0].id,
            chat_id: chatId,
            message: msg,
            text: msg,
            message_type: 'text',
            user_id: mimirId,
            user_name: 'Мимир',
            is_mimir_bot: true,
            created_at: result.rows[0].created_at
          }
        });
      } catch (_) {}

    } catch (e) {
      this.log.error(`[ReportScheduler] MimirDigest for user ${directorId}: ${e.message}\n${e.stack}`);
    }
  }

  // ════════════════════════════════════════════
  // Distributed Lock (DB-persistent)
  // Prevents duplicate sends when multiple node processes run simultaneously
  // ════════════════════════════════════════════

  async _acquireLock(lockKey, ttlSeconds = 300) {
    try {
      const result = await this.db.query(`
        INSERT INTO cron_locks (lock_key, acquired_at, expires_at)
        VALUES ($1, NOW(), NOW() + INTERVAL '1 second' * $2)
        ON CONFLICT (lock_key) DO UPDATE
        SET acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at
        WHERE cron_locks.expires_at < NOW()
        RETURNING lock_key
      `, [lockKey, ttlSeconds]);

      return result.rows.length > 0;
    } catch (err) {
      // If cron_locks table doesn't exist, create it
      if (err.message?.includes('cron_locks')) {
        try {
          await this.db.query(`
            CREATE TABLE IF NOT EXISTS cron_locks (
              lock_key VARCHAR(255) PRIMARY KEY,
              acquired_at TIMESTAMP DEFAULT NOW(),
              expires_at TIMESTAMP NOT NULL
            )
          `);
          this.log.info('[ReportScheduler] Created cron_locks table');
          // Retry acquire
          const retry = await this.db.query(`
            INSERT INTO cron_locks (lock_key, acquired_at, expires_at)
            VALUES ($1, NOW(), NOW() + INTERVAL '1 second' * $2)
            ON CONFLICT (lock_key) DO UPDATE
            SET acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at
            WHERE cron_locks.expires_at < NOW()
            RETURNING lock_key
          `, [lockKey, ttlSeconds]);
          return retry.rows.length > 0;
        } catch (createErr) {
          this.log.error('[ReportScheduler] Failed to create cron_locks table:', createErr.message);
          return false;
        }
      }
      this.log.error('[ReportScheduler] Lock acquire failed:', err.message);
      return false;
    }
  }

  async _releaseLock(lockKey) {
    try {
      await this.db.query('DELETE FROM cron_locks WHERE lock_key = $1', [lockKey]);
    } catch (err) {
      this.log.warn('[ReportScheduler] Lock release failed:', err.message);
    }
  }

  // ════════════════════════════════════════════
  // Утилиты
  // ════════════════════════════════════════════

  _getMoscowDayOfWeek(date) {
    return new Date(date.getTime() + 3 * 3600000).getUTCDay();
  }

  _addDays(date, days) {
    const d = new Date(date);
    d.setDate(d.getDate() + days);
    return d;
  }

  _fmtISO(date) {
    return date.toISOString().slice(0, 10);
  }

  _fmtRu(date) {
    return date.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
  }
}

module.exports = ReportScheduler;
