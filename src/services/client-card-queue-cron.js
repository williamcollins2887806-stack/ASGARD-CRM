'use strict';
/**
 * КРОН ОЧЕРЕДИ КАРТОЧЕК КЛИЕНТОВ (14.11.2026).
 *
 * Требования пользователя дословно:
 *  - «Крон должен быть с 9-18 в рабочее время»;
 *  - «1 разом все звонки без карточек, а не каждый звонок свой крон»;
 *  - «если ответил один и перевёл на другого — карточку заполняет последний».
 *
 * Реализация: один прогон в час внутри окна 09:00–18:00 МСК, будни.
 * Каждый прогон:
 *   1. находит pending-записи очереди, у которых ещё нет владельца;
 *   2. определяет владельца с учётом перевода;
 *   3. переназначает владельца, если разговор ушёл по переводу;
 *   4. один раз в день на человека шлёт СВОДНОЕ уведомление: «за вами N
 *      карточек» со ссылкой сразу на очередь.
 *
 * Лок в БД (cron_locks) — как у остальных кронов: прод и дубли процессов не
 * должны слать дважды.
 */

let cron = null;
try { cron = require('node-cron'); } catch (_) { cron = null; }

const WORK_HOURS = { start: 9, end: 18 }; // МСК, включительно по 18:00
const TZ = 'Europe/Moscow';

class ClientCardQueueCron {
  constructor(deps) {
    this.db = deps.db;
    this.log = deps.log || console;
    this.notify = deps.notify || null;
    this.jobs = [];
    this._timer = null;
  }

  /** Текущий час по Москве. */
  static moscowHour(now = new Date()) {
    const s = new Intl.DateTimeFormat('ru-RU', {
      timeZone: TZ, hour: '2-digit', hour12: false,
    }).format(now);
    return parseInt(s, 10);
  }

  /** Будний день (пн-пт) — по Москве. */
  static isWorkday(now = new Date()) {
    const s = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(now);
    return !['Sat', 'Sun'].includes(s);
  }

  static inWorkWindow(now = new Date()) {
    if (!ClientCardQueueCron.isWorkday(now)) return false;
    const h = ClientCardQueueCron.moscowHour(now);
    return h >= WORK_HOURS.start && h <= WORK_HOURS.end;
  }

  start() {
    if (!cron) {
      this.log.warn('[ClientCardCron] node-cron недоступен — крон не запущен');
      return false;
    }
    // Один прогон в час, минута 7 (не в одну минуту с другими кронами).
    // Внутри проверяем окно 9–18: так не нужно менять расписание на лету,
    // и ночные срабатывания просто выходят сразу.
    const job = cron.schedule('7 * * * 1-5', async () => {
      if (!ClientCardQueueCron.inWorkWindow()) return;
      await this.runOnce({ withNotify: true });
    }, { timezone: TZ });
    this.jobs.push(job);
    this.log.info('[ClientCardCron] очередь карточек: ежечасно 09:00–18:00 МСК, пн-пт');
    return true;
  }

  stop() {
    for (const j of this.jobs) { try { j.stop(); } catch (_) {} }
    this.jobs = [];
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }

  async _acquireLock(key, ttlSeconds) {
    try {
      // Колонки cron_locks: acquired_at / expires_at (см. report-scheduler.js).
      const r = await this.db.query(
        `INSERT INTO cron_locks (lock_key, acquired_at, expires_at)
         VALUES ($1, NOW(), NOW() + INTERVAL '1 second' * $2)
         ON CONFLICT (lock_key) DO UPDATE
           SET acquired_at = EXCLUDED.acquired_at, expires_at = EXCLUDED.expires_at
         WHERE cron_locks.expires_at < NOW()
         RETURNING lock_key`,
        [key, ttlSeconds]
      );
      return r.rows.length > 0;
    } catch (e) {
      // Таблицы может не быть — не блокируем работу из-за этого.
      this.log.warn('[ClientCardCron] lock: ' + e.message);
      return true;
    }
  }

  /**
   * Основной проход.
   * @param {{withNotify?:boolean, dryRun?:boolean}} opts
   */
  async runOnce(opts = {}) {
    const { resolveResponsible } = require('./client-card-queue');
    const withNotify = opts.withNotify === true;
    const dryRun = opts.dryRun === true;

    if (withNotify) {
      const ok = await this._acquireLock('client_card_queue_' + new Date().toISOString().slice(0, 10), 20 * 60);
      if (!ok) {
        this.log.info('[ClientCardCron] лок занят, пропуск');
        return { skipped: true };
      }
    }

    // Все pending-записи с данными звонка. Берём только «настоящие»
    // разговоры: гудки и автоинформатор карточку не требуют.
    const rows = await this.db.query(
      `SELECT r.id, r.call_history_id, r.phone, r.owner_user_id,
              ch.id AS ch_id, ch.answered_by, ch.user_id, ch.duration_seconds,
              ch.call_type, ch.ai_is_target, ch.client_inn
         FROM call_client_review r
         JOIN call_history ch ON ch.id = r.call_history_id
        WHERE r.status = 'pending'
        ORDER BY r.id`
    );

    const stats = { total: rows.rows.length, reassigned: 0, owned: 0, skipped_short: 0, byUser: {} };
    const updates = [];

    for (const row of rows.rows) {
      const dur = Number(row.duration_seconds) || 0;
      if (dur > 0 && dur < 15) { stats.skipped_short += 1; continue; }

      const resp = await resolveResponsible(this.db, {
        id: row.call_history_id,
        answered_by: row.answered_by,
        user_id: row.user_id,
      });

      if (!resp.user_id) continue;
      const changed = Number(row.owner_user_id) !== Number(resp.user_id);
      if (changed) {
        stats.reassigned += 1;
        updates.push({ reviewId: row.id, userId: resp.user_id, reason: resp.reason });
      } else {
        stats.owned += 1;
      }
      const key = resp.user_id;
      stats.byUser[key] = stats.byUser[key] || { name: resp.name, count: 0 };
      stats.byUser[key].count += 1;
    }

    if (!dryRun && updates.length) {
      for (const u of updates) {
        await this.db.query(
          `UPDATE call_client_review
              SET owner_user_id = $2, updated_at = NOW(),
                  notes = COALESCE(notes, '') || CASE WHEN notes IS NULL OR notes = '' THEN '' ELSE ' | ' END
                          || $3
            WHERE id = $1 AND status = 'pending'`,
          [u.reviewId, u.userId, 'owner: ' + u.reason]
        );
      }
    }

    // Сводное уведомление: ОДНО на человека за день, со ссылкой на очередь.
    //
    // Требование «1 разом все звонки, а не каждый звонок свой крон» держим
    // двумя механизмами: считаем всё за прогон и пишем строку в notifications
    // с dedup_key = <userId>:<день>. Повторный прогон в тот же день не создаст
    // дубль — ON CONFLICT DO NOTHING.
    //
    // Текст — с короткой инструкцией: человек должен понять, что делать,
    // не открывая справку. Только русский, без технических сокращений.
    let notified = 0;
    if (withNotify && !dryRun) {
      const dayKey = new Date().toISOString().slice(0, 10);
      for (const [userId, info] of Object.entries(stats.byUser)) {
        if (!info.count) continue;
        const word = plural(info.count, 'карточка', 'карточки', 'карточек');
        const title = `Карточки клиентов: ${info.count} ${word}`;
        const msg =
          `За вами ${info.count} ${word} клиентов без заполнения.\n` +
          'Как заполнить: откройте «Телефония» → вкладка «Клиенты». ' +
          'В строке звонка впишите ИНН компании и нажмите «Связать». ' +
          'Если звонок был не по делу — нажмите «Не клиент».';
        try {
          await this.db.query(
            `INSERT INTO notifications (user_id, type, kind, title, message, link, day_key, dedup_key, is_read, created_at)
             VALUES ($1, 'client_card', 'client_card_queue', $2, $3, $4, $5, $6, false, NOW())
             ON CONFLICT (dedup_key) WHERE (dedup_key IS NOT NULL AND dedup_key <> '') DO NOTHING`,
            [
              Number(userId),
              title,
              msg,
              '#/telephony?tab=clients',
              dayKey,
              `${userId}:client_cards:${dayKey}`,
            ]
          );
          notified += 1;
        } catch (e) {
          this.log.warn('[ClientCardCron] notify: ' + e.message);
        }
      }
    }

    this.log.info(`[ClientCardCron] очередь=${stats.total} владельцев=${stats.owned} переназначено=${stats.reassigned} коротких=${stats.skipped_short} уведомлено=${notified}`);
    return { ...stats, notified, updates: updates.length };
  }
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

module.exports = { ClientCardQueueCron, WORK_HOURS };
