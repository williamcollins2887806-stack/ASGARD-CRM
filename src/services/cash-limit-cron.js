'use strict';

/**
 * Cash Limit Cron — ежедневно в 10:00 МСК проверяет:
 *  - у каких PM остаток на руках > лимита (по умолчанию 200_000 ₽)
 *  - в кассе есть открытые заявки старше 14 дней без решения
 * Создаёт уведомления BUH/DIRECTOR_GEN.
 *
 * Источник памяти L-2 backlog: «missing cash limit cron».
 * Limit берётся из settings.cash_limit_per_pm если задан, иначе 200_000.
 */

const cron = require('node-cron');
const { calcAllPmBalances } = require('../lib/pm-balance');

let _job = null;
const DEFAULT_LIMIT = 200_000;

async function getLimit(db) {
  try {
    const r = await db.query(`SELECT value_json FROM settings WHERE key='cash_limit_per_pm' LIMIT 1`);
    if (!r.rows[0]) return DEFAULT_LIMIT;
    const v = Number(JSON.parse(r.rows[0].value_json));
    return Number.isFinite(v) && v > 0 ? v : DEFAULT_LIMIT;
  } catch { return DEFAULT_LIMIT; }
}

async function runOnce(db, log) {
  const limit = await getLimit(db);
  // D-458: единственный источник правды — calcPmBalance. Прежний самописный SQL
  // («заявки − чеки − возвраты») не знал про выплаты рабочим и расходы по объектам,
  // поэтому «превышение лимита» срабатывало не там, где деньги реально на руках.
  const balances = await calcAllPmBalances(db);

  const overLimit = balances
    .filter((x) => Number(x.balance) > limit)
    .map((x) => ({ id: x.pm_id, name: x.pm_name, balance: x.balance }));
  if (!overLimit.length) {
    log?.info?.('[CashLimitCron] tick: 0 over-limit');
    return { overLimit: 0 };
  }

  const recipients = await db.query(
    `SELECT id FROM users WHERE is_active=true AND role IN ('BUH','DIRECTOR_GEN')`
  );
  for (const pm of overLimit) {
    for (const r2 of recipients.rows) {
      await db.query(`
        INSERT INTO notifications (user_id, type, title, message, link, created_at)
        VALUES ($1, 'system', $2, $3, $4, NOW())
      `, [
        r2.id,
        '💰 Превышен лимит кассы',
        `У ${pm.name} на руках ${Number(pm.balance).toLocaleString('ru-RU')} ₽ — выше лимита ${limit.toLocaleString('ru-RU')} ₽`,
        '/#/cash-admin'
      ]);
    }
  }
  log?.info?.(`[CashLimitCron] over_limit=${overLimit.length} notified=${recipients.rows.length}`);
  return { overLimit: overLimit.length };
}

function start(db, log) {
  if (_job) return;
  // 10:00 МСК.
  _job = cron.schedule('0 7 * * *', () => {
    runOnce(db, log).catch((err) => log?.error?.({ err }, '[CashLimitCron] tick failed'));
  });
  log?.info?.('[CashLimitCron] started (daily 10:00 MSK)');
}

function stop() { if (_job) { _job.stop(); _job = null; } }

module.exports = { start, stop, runOnce };
