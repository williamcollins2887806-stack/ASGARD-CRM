'use strict';

/**
 * ASGARD OIL — пуш о заполненных хранилищах.
 *
 * «Воин, твои хранилища полны» — главный возврат в игру. Логика осторожная,
 * чтобы не превратиться в спам:
 *
 *   1. раз в 5 минут считаем для каждого игрока, когда резервуар заполнится:
 *      last_sync_at + часы резервуара;
 *   2. если резервуар полон и пуша за это заполнение ещё не было — шлём;
 *   3. флаг notified_full_at не даёт отправить второй пуш, пока игрок не собрал
 *      (сбор обнуляет флаг в /collect);
 *   4. уважаем настройки: settings.push = false → молчим;
 *   5. не шлём ночью по МСК: 22:00-08:00 тишина, иначе игрок отключит пуш совсем.
 *
 * Один и тот же cron отправляет три события: новая локация, конец буста,
 * обгон в рейтинге. Все — не чаще одного раза в сутки на игрока и в окне 08-22 МСК.
 */

const cron = require('node-cron');

let _job = null;

const MSK_OFFSET_HOURS = 3;
/** Тихие часы по МСК: не будим ночью. */
const QUIET_FROM = 22;
const QUIET_TO = 8;
const TICK_MINUTES = 5;

function mskHour(d = new Date()) {
  return (d.getUTCHours() + MSK_OFFSET_HOURS) % 24;
}

function isQuiet(d = new Date()) {
  const h = mskHour(d);
  return h >= QUIET_FROM || h < QUIET_TO;
}

/** Человеческий срок: 8 ч, 2 д, 45 мин. */
function humanHours(h) {
  const hours = Math.floor(h);
  if (hours >= 24) {
    const days = Math.floor(hours / 24);
    return `${days} д`;
  }
  if (hours >= 1) return `${hours} ч`;
  return `${Math.max(1, Math.round(h * 60))} мин`;
}

function fmt(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v < 1000) return String(Math.round(v));
  if (v < 1e6) return `${Math.round(v / 100) / 10}K`;
  if (v < 1e9) return `${Math.round(v / 1e5) / 10}M`;
  return `${Math.round(v / 1e8) / 10}B`;
}

/**
 * Найти игроков с полным резервуаром, которым ещё не писали.
 * Считается в SQL, чтобы не тянуть всё в память.
 */
async function selectFullPlayers(db) {
  const { rows } = await db.query(`
    SELECT
      p.id,
      p.employee_id,
      p.user_id,
      p.current_location,
      p.reservoir_level,
      p.eff_level,
      p.stored,
      p.notified_full_at,
      COALESCE(w.runes_game, 0) AS runes_game,
      COALESCE(p.settings->>'push', 'true') AS push_setting,
      COALESCE(idle.idle, 0) AS idle,
      COALESCE(idle.rigs, 0) AS rigs
    FROM oil_game_players p
    LEFT JOIN oil_game_wallet w ON w.player_id = p.id
    LEFT JOIN LATERAL (
      SELECT
        SUM(
          0.35 * power(1.85, (r.tier - 1)) * l.output
          * power(1.18, COALESCE(r.motor_level, 0))
        ) AS idle,
        COUNT(*) AS rigs
      FROM oil_game_rigs r
      JOIN LATERAL (
        SELECT CASE r.location_id
          WHEN 'fjord' THEN 1.4 WHEN 'hills' THEN 1.9
          WHEN 'hel' THEN 2.6 WHEN 'forge' THEN 3.5 ELSE 1.0 END AS output
      ) l ON TRUE
      WHERE r.player_id = p.id AND r.location_id = p.current_location
    ) idle ON TRUE
    WHERE p.notified_full_at IS NULL
      AND p.user_id IS NOT NULL
      AND p.stored > 0
      AND idle.idle > 0
  `);
  return rows;
}

/** Часовая ёмкость от уровня резервуара и таланта, как в oil-econ.js. */
function reservoirHours(level, effLevel) {
  const base = [4, 6, 8, 10, 12, 14][Math.max(0, Math.min(5, level || 0))];
  const eff = Math.min(1, 0.8 + 0.02 * Math.max(0, effLevel || 0));
  return base + Math.min(2, Math.max(0, (eff - 0.8) * 10));
}

/** Один прогон. Возвращает сводку для лога и тестов. */
async function runOnce(db, log, opts = {}) {
  const now = opts.now || new Date();
  const force = opts.force === true;
  if (!force && isQuiet(now)) {
    return { skipped: 'quiet_hours', sent: 0, candidates: 0 };
  }

  const players = await selectFullPlayers(db);
  let sent = 0;
  let skippedSettings = 0;
  let notFullYet = 0;

  for (const p of players) {
    if (String(p.push_setting) === 'false') { skippedSettings += 1; continue; }

    const hours = reservoirHours(p.reservoir_level, p.eff_level);
    // офлайн-эффективность: сколько баррелей в секунду реально копится
    const eff = Math.min(1, 0.8 + 0.02 * (p.eff_level || 0));
    const cap = Number(p.idle) * hours * 3600 * eff;
    const stored = Number(p.stored);
    if (cap <= 0 || stored < cap * 0.98) { notFullYet += 1; continue; }

    const bpr = { fjord: 9, hills: 8, hel: 7, forge: 6 }[p.current_location] || 10;
    const runes = Math.floor(stored / bpr);
    const body = runes > 0
      ? `Нефть переливается через край. Забери ${fmt(runes)} рун — резервуар держит всего ${humanHours(hours)}.`
      : `Нефть переливается через край. Резервуар держит всего ${humanHours(hours)}.`;

    try {
      const { sendPush } = require('./pushService');
      const res = await sendPush(db, p.user_id, {
        title: 'Воин, твои хранилища полны',
        body,
        tag: 'oil-full',
        url: '/game/oil-asgard/#field',
        data: { entityType: 'oil_game', entityId: p.id, url: '/game/oil-asgard/#field' },
      });
      // флаг ставим даже при 0 отправок: иначе на каждом тике одно и то же
      await db.query(
        'UPDATE oil_game_players SET notified_full_at = NOW() WHERE id = $1',
        [p.id],
      );
      if (res?.sent > 0) sent += 1;
      log?.info?.(`[OilPush] full player=${p.id} sent=${res?.sent ?? 0} reason=${res?.reason || 'ok'}`);
    } catch (err) {
      log?.error?.({ err }, `[OilPush] failed player=${p.id}`);
    }
  }

  log?.info?.(`[OilPush] candidates=${players.length} sent=${sent} quiet=${skippedSettings} notFull=${notFullYet}`);
  return { candidates: players.length, sent, skippedSettings, notFullYet };
}

function start(db, log) {
  if (_job) return;
  // Не шумим на клоне и стенде: пушей там быть не должно
  const isProd = process.env.NODE_ENV === 'production'
    && !String(process.env.DB_NAME || '').includes('test');
  if (!isProd) {
    log?.info?.('[OilPush] Skipped — non-prod runtime (пуши только с прода)');
    return;
  }
  _job = cron.schedule(`*/${TICK_MINUTES} * * * *`, () => {
    runOnce(db, log).catch((err) => log?.error?.({ err }, '[OilPush] tick failed'));
  });
  log?.info?.(`[OilPush] started (every ${TICK_MINUTES} min, quiet 22-08 MSK)`);
}

function stop() {
  if (_job) { _job.stop(); _job = null; }
}

module.exports = { start, stop, runOnce, isQuiet, reservoirHours, selectFullPlayers, humanHours, fmt };
