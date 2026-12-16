/**
 * src/services/closing-cron.js
 *
 * V500: ежечасный планировщик контура истребования закрывающих.
 *
 * ГЛАВНОЕ ОГРАНИЧЕНИЕ (заказчик 17.11.2026): «стоп, автоматом ничего не
 * отправляем». Здесь НЕТ отправки писем. Планировщик только:
 *   • помечает запросы, у которых вышел срок ответа (`expired`);
 *   • создаёт задачи ответственному «пора отправить этап 2 по контрагенту X»;
 *   • обновляет счётчик на кнопке в реестре.
 *
 * Почему так: письмо контрагенту — действие с юридическими последствиями.
 * Если оно уйдёт само в 3 часа ночи по «расписанию», компания окажется
 * в положении, которое никто не выбирал. Ручной запуск — не «недоделка»,
 * а требование, записанное в постановке.
 */

'use strict';

const cron = require('node-cron');

let started = false;

/** Один прогон: без отправки, только состояние и напоминания. */
async function tick(db, opts) {
  const o = opts || {};
  const log = o.log || console;
  const result = { expired: 0, reminders_created: 0, errors: [] };

  try {
    const closingReplies = require('./closing-replies');
    const t = await closingReplies.tickReminders(db);
    result.expired = t.expired || 0;
    if (t.error) result.errors.push(t.error);

    // Задача ответственному. Не дублируем: проверяем открытую задачу по
    // этому запросу за последние сутки.
    for (const rem of t.reminders || []) {
      if (!rem.user_id) continue;
      try {
        const dup = await db.query(
          `SELECT id FROM tasks
            WHERE assignee_id = $1
              AND status NOT IN ('done','cancelled')
              AND title LIKE $2
              AND created_at > NOW() - INTERVAL '1 day'
            LIMIT 1`,
          [rem.user_id, `%${rem.counterparty || ''}%`]);
        if (dup.rows[0]) continue;

        const nextLabel = rem.next_stage === 2 ? 'официальное письмо на бланке'
          : rem.next_stage === 3 ? 'претензия'
            : 'письмо';
        await db.query(
          `INSERT INTO tasks (title, description, assignee_id, status, priority, created_at, updated_at)
           VALUES ($1,$2,$3,'todo','normal',NOW(),NOW())`,
          [
            `Закрывающие: ${rem.counterparty} — пора отправить этап ${rem.next_stage}`,
            `Срок ответа по запросу истёк. Следующий шаг — ${nextLabel}. `
            + `Открыть реестр документов → «Запросить закрывающие». Отправка только вручную.`,
            rem.user_id,
          ]);
        result.reminders_created++;
      } catch (e) {
        result.errors.push('task: ' + (e && e.message));
      }
    }
  } catch (e) {
    result.errors.push(e && e.message);
  }

  if (result.expired || result.reminders_created) {
    log.info?.(`[ClosingCron] просрочено ${result.expired}, напоминаний ${result.reminders_created}`);
  }
  return result;
}

/**
 * Запуск планировщика. Каждый час.
 * В тестах и на стенде не стартует: CLOSING_CRON !== '0'.
 */
function start(db, opts) {
  if (started) return null;
  if (process.env.CLOSING_CRON === '0') return null;
  const o = opts || {};
  const log = o.log || console;

  // 5 минут после начала часа: не толкаемся с другими тяжёлыми джобами.
  const job = cron.schedule('5 * * * *', () => {
    tick(db, { log }).catch((e) => log.warn?.('[ClosingCron] ' + (e && e.message)));
  }, { scheduled: true });

  started = true;
  log.info?.('[ClosingCron] hourly reminder tick started (send is manual only)');
  return job;
}

function stop() {
  started = false;
}

module.exports = { tick, start, stop };
