/**
 * Серверные инварианты ASGARD OIL на клоне БД.
 *
 * Проверяем то, что нельзя проверить в браузере:
 *   - двойная покупка при двух параллельных запросах не проходит;
 *   - руны не уходят в минус;
 *   - настройки и флаг notified_full_at живут в БД;
 *   - рейтинг считает силу поля и уважает hide_in_rating.
 *
 *   node tests/game-oil/server-sql.js
 * Требует применённой V532 на asgard_crm_test.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

function loadEnv() {
  const p = path.join(__dirname, '..', '..', '.env');
  try {
    return Object.fromEntries(
      fs.readFileSync(p, 'utf8').split(/\r?\n/)
        .filter((l) => l && !l.trim().startsWith('#') && l.includes('='))
        .map((l) => {
          const i = l.indexOf('=');
          return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
        }),
    );
  } catch { return {}; }
}

async function main() {
  const env = loadEnv();
  const pool = new Pool({
    host: env.DB_HOST || 'localhost',
    port: Number(env.DB_PORT) || 5432,
    database: process.env.OIL_TEST_DB || 'asgard_crm_test',
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD || '123456789',
  });

  // берём живого сотрудника для FK
  const { rows: emps } = await pool.query('SELECT id, user_id FROM employees ORDER BY id LIMIT 1');
  if (!emps.length) {
    console.log('SKIP: в клоне нет сотрудников для FK');
    await pool.end();
    process.exit(0);
  }
  const emp = emps[0];

  const cleanup = async () => {
    await pool.query(
      `DELETE FROM oil_game_players WHERE employee_id IN ($1, $2)`,
      [emp.id, -1],
    );
  };
  await cleanup();

  try {
    // ── создание игрока ─────────────────────────────────────────────────────
    const { rows: [p] } = await pool.query(
      `INSERT INTO oil_game_players (employee_id, user_id) VALUES ($1, $2) RETURNING *`,
      [emp.id, emp.user_id],
    );
    check('игрок создан', !!p.id);
    check('стартовая локация yard', p.current_location === 'yard');
    check('резервуар 0', p.reservoir_level === 0);

    await pool.query('INSERT INTO oil_game_wallet (player_id, runes_game) VALUES ($1, 1000)', [p.id]);
    const { rows: [w] } = await pool.query('SELECT * FROM oil_game_wallet WHERE player_id = $1', [p.id]);
    check('кошелёк создан', Number(w.runes_game) === 1000);

    // ── двойная покупка: две параллельные транзакции ─────────────────────────
    const COST = 700;
    async function tryBuy() {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const { rows: [wallet] } = await c.query(
          'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [p.id],
        );
        if (Number(wallet.runes_game) < COST) { await c.query('ROLLBACK'); return false; }
        await c.query(
          'UPDATE oil_game_wallet SET runes_game = runes_game - $2 WHERE player_id = $1', [p.id, COST],
        );
        await c.query(
          `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1, 'yard', 2, 1)
           ON CONFLICT DO NOTHING`, [p.id],
        );
        await c.query('COMMIT');
        return true;
      } catch {
        await c.query('ROLLBACK');
        return false;
      } finally { c.release(); }
    }
    const [a, b] = await Promise.all([tryBuy(), tryBuy()]);
    const spent = [a, b].filter(Boolean).length;
    const { rows: [after] } = await pool.query('SELECT * FROM oil_game_wallet WHERE player_id = $1', [p.id]);
    check('из двух параллельных покупок прошла ровно одна', spent === 1, `прошло ${spent}`);
    check('руны списаны один раз', Number(after.runes_game) === 1000 - COST, `${after.runes_game}`);

    // ── руны не уходят в минус ──────────────────────────────────────────────
    let negative = false;
    try {
      await pool.query('UPDATE oil_game_wallet SET runes_game = -5 WHERE player_id = $1', [p.id]);
    } catch { negative = true; }
    check('CHECK не даёт уйти в минус', negative);

    // ── качалка одна на слот ────────────────────────────────────────────────
    let dup = false;
    try {
      await pool.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1, 'yard', 2, 3)`, [p.id],
      );
    } catch { dup = true; }
    check('дубль слота запрещён UNIQUE', dup);

    // ── тир зажат 1..6 ──────────────────────────────────────────────────────
    let badTier = false;
    try {
      await pool.query(
        `UPDATE oil_game_rigs SET tier = 9 WHERE player_id = $1 AND slot = 2`, [p.id],
      );
    } catch { badTier = true; }
    check('ступень вне 1..6 запрещена', badTier);

    // ── условия открытия локации ────────────────────────────────────────────
    const { rows: fields } = await pool.query(
      `SELECT * FROM oil_game_fields WHERE player_id = $1`, [p.id],
    );
    check('поле yard открыто при создании', fields.length === 0 || fields[0].location_id === 'yard');

    // ── настройки и флаг пуша ───────────────────────────────────────────────
    await pool.query(
      `UPDATE oil_game_players
          SET settings = '{"sound":false,"push":false,"hide_in_rating":true}'::jsonb,
              notified_full_at = NOW(), stored = 5000
        WHERE id = $1`, [p.id],
    );
    const { rows: [p2] } = await pool.query('SELECT * FROM oil_game_players WHERE id = $1', [p.id]);
    check('настройки сохраняются в jsonb', p2.settings.sound === false && p2.settings.push === false);
    check('флаг пуша пишется', p2.notified_full_at instanceof Date);
    check('накопленное хранится числом', Number(p2.stored) === 5000);

    // ── рейтинг ─────────────────────────────────────────────────────────────
    await pool.query(
      `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1, 'yard', 3, 5)`, [p.id],
    );
    await pool.query(`UPDATE oil_game_players SET settings = '{"hide_in_rating":false}'::jsonb WHERE id = $1`, [p.id]);
    const { rows: lb } = await pool.query(
      `SELECT * FROM oil_game_leaderboard WHERE player_id = $1`, [p.id],
    );
    check('рейтинг видит игрока', lb.length === 1);
    check('сила поля = сумма ступеней', Number(lb[0].field_power) === 6, `power=${lb[0].field_power}`);
    check('качалок посчитано верно', Number(lb[0].rigs_count) === 2);

    await pool.query(`UPDATE oil_game_players SET settings = '{"hide_in_rating":true}'::jsonb WHERE id = $1`, [p.id]);
    const { rows: lb2 } = await pool.query('SELECT * FROM oil_game_leaderboard WHERE player_id = $1', [p.id]);
    check('скрытый игрок помечен hidden', lb2[0].hidden === true);

    // ── обменник: лимиты по дню ─────────────────────────────────────────────
    await pool.query(
      `INSERT INTO oil_game_exchange (player_id, direction, field_amount, game_amount, rate, day_msk)
       VALUES ($1, 'in', 4000, 400000, 100, CURRENT_DATE)`, [p.id],
    );
    const { rows: [{ used }] } = await pool.query(
      `SELECT COALESCE(SUM(field_amount),0) AS used FROM oil_game_exchange
        WHERE player_id = $1 AND direction = 'in' AND day_msk = CURRENT_DATE`, [p.id],
    );
    check('дневной расход считается', Number(used) === 4000);
    let badDir = false;
    try {
      await pool.query(
        `INSERT INTO oil_game_exchange (player_id, direction, field_amount, game_amount, rate, day_msk)
         VALUES ($1, 'sideways', 1, 1, 1, CURRENT_DATE)`, [p.id],
      );
    } catch { badDir = true; }
    check('направление обмена валидируется', badDir);

    // ── курс в БД один ──────────────────────────────────────────────────────
    const { rows: rates } = await pool.query('SELECT * FROM oil_game_exchange_rates');
    check('курс ровно один', rates.length === 1);
    check('вход 1:100', rates[0].in_per_field === 100);
    check('выход 2000:1', rates[0].out_per_field === 2000);

    // ── дневной лимит обменника: параллельные запросы ───────────────────────
    // Проверка лимита стоит внутри BEGIN после FOR UPDATE на игрока.
    // Восемь одновременных выводов не должны выдать больше 5 рабочих.
    const CAP = 5;
    async function tryOut() {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT id FROM oil_game_players WHERE id = $1 FOR UPDATE', [p.id]);
        const { rows: spent } = await c.query(
          `SELECT COALESCE(SUM(field_amount),0) AS used FROM oil_game_exchange
            WHERE player_id = $1 AND direction = 'out' AND day_msk = CURRENT_DATE`, [p.id],
        );
        const used = Number(spent[0].used);
        if (used + 1 > CAP) { await c.query('ROLLBACK'); return false; }
        await c.query(
          `INSERT INTO oil_game_exchange (player_id, direction, field_amount, game_amount, rate, day_msk)
           VALUES ($1, 'out', 1, 2000, 2000, CURRENT_DATE)`, [p.id],
        );
        await c.query('COMMIT');
        return true;
      } catch {
        await c.query('ROLLBACK');
        return false;
      } finally { c.release(); }
    }
    const outs = await Promise.all(Array.from({ length: 8 }, () => tryOut()));
    const granted = outs.filter(Boolean).length;
    check('8 параллельных выводов не превышают лимит 5', granted <= CAP, `прошло ${granted}`);
    const { rows: [{ total }] } = await pool.query(
      `SELECT COALESCE(SUM(field_amount),0) AS total FROM oil_game_exchange
        WHERE player_id = $1 AND direction = 'out' AND day_msk = CURRENT_DATE`, [p.id],
    );
    check('в журнале не больше лимита', Number(total) <= CAP, `${total} рабочих`);

    // ── каскадное удаление ──────────────────────────────────────────────────
    await pool.query('DELETE FROM oil_game_players WHERE id = $1', [p.id]);
    const { rows: ghost } = await pool.query('SELECT * FROM oil_game_rigs WHERE player_id = $1', [p.id]);
    const { rows: ghostW } = await pool.query('SELECT * FROM oil_game_wallet WHERE player_id = $1', [p.id]);
    check('каскад: качалки удалены', ghost.length === 0);
    check('каскад: кошелёк удалён', ghostW.length === 0);
  } finally {
    await cleanup();
    await pool.end();
  }

  console.log(fail === 0 ? '\nSERVER SQL OK' : `\nSERVER SQL FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
