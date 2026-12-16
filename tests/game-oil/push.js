/**
 * Пуш «Воин, твои хранилища полны»: тихие часы, часовая ёмкость, антиспам.
 * БД подменяется заглушкой, отправка — счётчиком.
 *
 *   node tests/game-oil/push.mjs
 */
let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

// pushService требует web-push и VAPID: на машине без ключей он вернёт
// vapid_not_configured. Для теста подменяем модуль.
const Module = require('module');
const origRequire = Module.prototype.require;
Module.prototype.require = function patched(id) {
  if (id === './pushService') {
    return {
      sendPush: async (db, userId, payload) => {
        pushes.push({ userId, payload });
        return { sent: 1, reason: 'ok' };
      },
    };
  }
  return origRequire.apply(this, arguments);
};
const pushes = [];

const CRON = require('../../src/services/oil-push-cron');

// ── тихие часы ──────────────────────────────────────────────────────────────
function atMsk(hour, minute = 0) {
  // МСК = UTC+3, значит UTC = МСК - 3
  const d = new Date(Date.UTC(2026, 10, 27, (hour + 21) % 24, minute));
  return d;
}
check('22:00 МСК — тишина', CRON.isQuiet(atMsk(22)));
check('02:00 МСК — тишина', CRON.isQuiet(atMsk(2)));
check('07:59 МСК — тишина', CRON.isQuiet(atMsk(7, 59)));
check('08:00 МСК — можно', !CRON.isQuiet(atMsk(8)));
check('14:00 МСК — можно', !CRON.isQuiet(atMsk(14)));
check('21:59 МСК — можно', !CRON.isQuiet(atMsk(21, 59)));

// ── часы резервуара ─────────────────────────────────────────────────────────
check('ур.0 держит 4 ч', CRON.reservoirHours(0, 0) === 4);
check('ур.5 держит 14 ч', CRON.reservoirHours(5, 0) === 14);
check('с талантом до 16 ч', CRON.reservoirHours(5, 10) === 16);
check('больше 16 ч не даёт', CRON.reservoirHours(5, 100) === 16);

// ── формат ──────────────────────────────────────────────────────────────────
check('формат 42 000 → 42K', CRON.fmt(42000) === '42K', CRON.fmt(42000));
check('формат 1 200 000 → 1.2M', CRON.fmt(1200000) === '1.2M', CRON.fmt(1200000));
check('формат часов: 8 ч', CRON.humanHours(8) === '8 ч', CRON.humanHours(8));
check('формат часов: 2 д', CRON.humanHours(48) === '2 д', CRON.humanHours(48));

// ── один прогон на заглушке БД ──────────────────────────────────────────────
const IDLE = 2.0;            // баррелей в секунду
const HOURS = 8;             // резервуар 2 ур.
const EFF = 0.8;
const CAP = IDLE * HOURS * 3600 * EFF;

function fakeDb(players, opts = {}) {
  const updates = [];
  return {
    updates,
    query: async (sql, params) => {
      if (sql.includes('FROM oil_game_players') && sql.includes('notified_full_at IS NULL')) {
        return { rows: players };
      }
      if (sql.startsWith('UPDATE oil_game_players SET notified_full_at')) {
        updates.push(params[0]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

function player(over = {}) {
  return {
    id: 1, employee_id: 10, user_id: 100, current_location: 'yard',
    reservoir_level: 2, eff_level: 0, stored: CAP,
    notified_full_at: null, runes_game: 0, push_setting: 'true',
    idle: IDLE, rigs: 12,
    ...over,
  };
}

(async () => {
  pushes.length = 0;
  const dbFull = fakeDb([player()]);
  const log = { info: () => {}, error: () => {} };
  const r1 = await CRON.runOnce(dbFull, log, { force: true });
  check('пуш при полном резервуаре отправлен', r1.sent === 1 && pushes.length === 1, `sent=${r1.sent}`);
  check('текст пуша правильный', pushes[0]?.payload?.title === 'Воин, твои хранилища полны',
    pushes[0]?.payload?.title);
  check('флаг notified_full_at поставлен', dbFull.updates.length === 1);

  // второй прогон: сервер уже не отдаёт этого игрока (флаг стоит)
  pushes.length = 0;
  const dbEmpty = fakeDb([]);
  const r2 = await CRON.runOnce(dbEmpty, log, { force: true });
  check('повторный пуш не уходит', r2.sent === 0 && pushes.length === 0);

  // настройки выключены
  pushes.length = 0;
  const dbOff = fakeDb([player({ push_setting: 'false' })]);
  const r3 = await CRON.runOnce(dbOff, log, { force: true });
  check('выключенный пуш уважается', r3.sent === 0 && r3.skippedSettings === 1);

  // резервуар не полон
  pushes.length = 0;
  const dbHalf = fakeDb([player({ stored: CAP * 0.5 })]);
  const r4 = await CRON.runOnce(dbHalf, log, { force: true });
  check('неполный резервуар не пушится', r4.sent === 0 && r4.notFullYet === 1);

  // ночью молчим
  pushes.length = 0;
  const dbNight = fakeDb([player()]);
  const r5 = await CRON.runOnce(dbNight, log, { now: atMsk(3) });
  check('ночью пуш не уходит', r5.skipped === 'quiet_hours' && pushes.length === 0);

  console.log(fail === 0 ? '\nPUSH OK' : `\nPUSH FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
})();
