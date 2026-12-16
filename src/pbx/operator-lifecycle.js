'use strict';

/**
 * Фоновая гигиена линии: stale heartbeat → offline; конец work_hours / duty_until;
 * автопостановка дежурного РП в рабочее окно.
 */

const {
  isWithinWorkHours,
  isWithinDutyWindow,
  resolveDutyUntilMinutes,
  getTzParts,
} = require('./dial-engine');
const { loadDutyUserIdMsk, normalizePbxConfig } = require('./call-lifecycle');

const STALE_INTERVAL = '5 minutes';

/**
 * Дежурный РП из ростера — единственный, кого ставим на линию автоматически.
 * В рабочее окно / duty_until: on_line=true, receive_mode=mobile, heartbeat NOW.
 * Вне окна снимаем ТОЛЬКО его (обычных сотрудников не трогаем).
 *
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @param {{ now?: Date, cfg?: object }} [opts]
 */
async function ensureDutyOnLine(db, { now = new Date(), cfg: rawConfig } = {}) {
  const cfg = rawConfig ? normalizePbxConfig(rawConfig) : await loadPbxConfigFromDb(db);
  const tz = cfg.timezone || 'Europe/Moscow';
  const dutyUserId = await loadDutyUserIdMsk(db);
  if (!dutyUserId) {
    return { action: 'no_duty', dutyUserId: null, on_line: false };
  }

  const withinWork = isWithinWorkHours(cfg.work_hours, now, tz);
  const withinDuty = isWithinDutyWindow(cfg, now, tz);
  const keep = withinWork || withinDuty;

  if (keep) {
    await db.query(
      `INSERT INTO pbx_operators (user_id, on_line, receive_mode, last_seen_at, updated_at)
       VALUES ($1, true, 'mobile', NOW(), NOW())
       ON CONFLICT (user_id) DO UPDATE SET
         on_line = true,
         receive_mode = 'mobile',
         last_seen_at = NOW(),
         updated_at = NOW()`,
      [dutyUserId]
    );
    return { action: 'duty_on_line', dutyUserId, on_line: true, withinWork, withinDuty };
  }

  const { rows } = await db.query(
    `UPDATE pbx_operators SET on_line = false, updated_at = NOW()
     WHERE user_id = $1 AND on_line = true
     RETURNING user_id`,
    [dutyUserId]
  );
  return {
    action: 'duty_off_line',
    dutyUserId,
    on_line: false,
    cleared: rows.map((r) => r.user_id),
  };
}

/**
 * Снять с линии операторов без heartbeat, если нет активного звонка.
 *
 * ИНЦИДЕНТ 27.10.2026: раньше порог был 2 минуты И заодно сбрасывался
 * webrtc_registered=false. Из-за этого подвисшая вкладка (свёрнутый браузер,
 * долгий GC, спящий ноутбук) теряла линию уже через 2 минуты, а сброшенный
 * флаг заставлял dial-engine считать оператора недоступным — звонок уходил
 * мимо него. Теперь: порог 5 минут, и webrtc_registered НЕ трогаем — если SIP-
 * контакт в Asterisk жив, оператор снова подхватит звонки после возврата.
 *
 * РЕЖИМ mobile (24.11.2026): heartbeat из браузера НЕ нужен — телефон доступен
 * и при закрытой вкладке. Снятие только конец смены / кнопка «Сойти с линии».
 *
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @param {number[]} [activeUserIds] — user_id с активным каналом (не трогать)
 * @param {number[]} [protectExtra] — доп. защита (дежурный)
 */
async function applyStaleOffline(db, activeUserIds = [], protectExtra = []) {
  const protect = [...(activeUserIds || []), ...(protectExtra || [])]
    .filter((id) => Number.isFinite(Number(id)))
    .map(Number);
  const { rows } = await db.query(
    `UPDATE pbx_operators SET
       on_line = false,
       updated_at = NOW()
     WHERE on_line = true
       AND COALESCE(receive_mode, 'browser') <> 'mobile'
       AND (last_seen_at IS NULL OR last_seen_at < NOW() - $1::interval)
       AND NOT (user_id = ANY($2::int[]))
     RETURNING user_id`,
    [STALE_INTERVAL, protect]
  );
  return rows.map((r) => r.user_id);
}

/**
 * Вне work_hours: всех on_line=false, кроме текущего дежурного в окне duty_until.
 * Если duty_until прошёл — дежурного тоже снять.
 *
 * ВАЖНО (27.10.2026): тех, у кого идёт активный разговор, не трогаем — иначе
 * сброс webrtc_registered в конце смены может оборвать вызов у оператора.
 *
 * @param {import('pg').Pool|import('pg').PoolClient} db
 * @param {object} rawConfig
 * @param {Date} [now]
 * @param {number[]} [activeUserIds] — user_id с активным каналом (не трогать)
 */
async function applyWorkHoursOffline(db, rawConfig, now = new Date(), activeUserIds = []) {
  const cfg = normalizePbxConfig(rawConfig || {});
  const tz = cfg.timezone || 'Europe/Moscow';
  const within = isWithinWorkHours(cfg.work_hours, now, tz);
  if (within) {
    return { action: 'within_hours', offline: [] };
  }

  const protect = (activeUserIds || []).filter((id) => Number.isFinite(Number(id))).map(Number);
  const dutyUserId = await loadDutyUserIdMsk(db);
  const dutyOk = dutyUserId && isWithinDutyWindow(cfg, now, tz);

  let rows;
  if (dutyOk) {
    const r = await db.query(
      `UPDATE pbx_operators SET on_line = false, webrtc_registered = false, updated_at = NOW()
       WHERE on_line = true AND user_id <> $1
         AND NOT (user_id = ANY($2::int[]))
       RETURNING user_id`,
      [dutyUserId, protect]
    );
    rows = r.rows;
    return { action: 'after_hours_keep_duty', dutyUserId, offline: rows.map((x) => x.user_id) };
  }

  const r = await db.query(
    `UPDATE pbx_operators SET on_line = false, webrtc_registered = false, updated_at = NOW()
     WHERE on_line = true
       AND NOT (user_id = ANY($1::int[]))
     RETURNING user_id`,
    [protect]
  );
  rows = r.rows;
  return {
    action: dutyUserId ? 'duty_until_expired' : 'after_hours_all',
    dutyUserId: dutyUserId || null,
    offline: rows.map((x) => x.user_id),
  };
}

async function loadPbxConfigFromDb(db) {
  const { rows } = await db.query(
    `SELECT value_json FROM settings WHERE key = 'pbx_config' LIMIT 1`
  );
  let raw = rows[0]?.value_json || {};
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch (_) { raw = {}; }
  }
  return normalizePbxConfig(raw);
}

/**
 * Один тик обслуживания (раз в минуту).
 * Порядок: ensureDutyOnLine → applyStaleOffline (с protect дежурного) → work hours.
 */
async function runOperatorMaintenance(db, { now = new Date(), activeUserIds = [] } = {}) {
  const cfg = await loadPbxConfigFromDb(db);
  const duty = await ensureDutyOnLine(db, { now, cfg });
  const protect = [
    ...(activeUserIds || []),
    ...(duty.on_line && duty.dutyUserId ? [duty.dutyUserId] : []),
  ];
  const stale = await applyStaleOffline(db, protect, []);
  const hours = await applyWorkHoursOffline(db, cfg, now, activeUserIds);
  const tz = cfg.timezone || 'Europe/Moscow';
  const parts = getTzParts(now, tz);
  const dutyUntil = resolveDutyUntilMinutes(cfg, parts.key);
  return { duty, stale, hours, duty_until_minutes: dutyUntil, at: now.toISOString() };
}

module.exports = {
  ensureDutyOnLine,
  applyStaleOffline,
  applyWorkHoursOffline,
  runOperatorMaintenance,
  loadPbxConfigFromDb,
  STALE_INTERVAL,
};
