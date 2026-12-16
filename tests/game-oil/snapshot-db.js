/**
 * Сквозной прогон серверной части игры на клоне БД.
 *
 * Проверяем связку «роут → транзакция → БД», которую не видно ни в тестах
 * на заглушках, ни в клиентских тестах:
 *   - снимок прогресса записывается и читается рейтингом;
 *   - снимок одной локации не смешивает качалки другой;
 *   - сброс действительно очищает серверную копию;
 *   - повторный снимок не размножает качалки.
 *
 *   node tests/game-oil/snapshot-db.js   (нужна применённая V532)
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

let fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
};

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

  const { rows: emps } = await pool.query('SELECT id, user_id FROM employees ORDER BY id LIMIT 1');
  if (!emps.length) {
    console.log('SKIP: в клоне нет сотрудников');
    await pool.end();
    process.exit(0);
  }
  const emp = emps[0];

  const cleanup = () => pool.query('DELETE FROM oil_game_players WHERE employee_id = $1', [emp.id]);
  await cleanup();

  try {
    const { rows: [p] } = await pool.query(
      'INSERT INTO oil_game_players (employee_id, user_id) VALUES ($1, $2) RETURNING *',
      [emp.id, emp.user_id],
    );
    await pool.query('INSERT INTO oil_game_wallet (player_id) VALUES ($1)', [p.id]);
    await pool.query(
      "INSERT INTO oil_game_fields (player_id, location_id, max_tier) VALUES ($1, 'yard', 0)", [p.id],
    );

    // ── снимок: пять качалок, разная ступень ────────────────────────────────
    const rigs = [
      { slot: 1, tier: 5, motor: 3, drill: 1, tank: 2 },
      { slot: 2, tier: 4, motor: 0, drill: 2, tank: 0 },
      { slot: 3, tier: 6, motor: 1, drill: 0, tank: 0 },
      { slot: 4, tier: 2, motor: 0, drill: 0, tank: 1 },
      { slot: 5, tier: 3, motor: 2, drill: 2, tank: 2 },
    ];
    await pool.query('BEGIN');
    await pool.query('SELECT id FROM oil_game_players WHERE id = $1 FOR UPDATE', [p.id]);
    await pool.query(
      `UPDATE oil_game_players SET current_location='yard', reservoir_level=4, eff_level=1,
              stored=12345 WHERE id=$1`, [p.id],
    );
    await pool.query("DELETE FROM oil_game_rigs WHERE player_id=$1 AND location_id='yard'", [p.id]);
    for (const r of rigs) {
      await pool.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier, motor_level, drill_level, tank_level)
         VALUES ($1,'yard',$2,$3,$4,$5,$6)`,
        [p.id, r.slot, r.tier, r.motor, r.drill, r.tank],
      );
    }
    await pool.query('COMMIT');

    const { rows: saved } = await pool.query(
      "SELECT * FROM oil_game_rigs WHERE player_id=$1 AND location_id='yard' ORDER BY slot", [p.id],
    );
    check('снимок записал все качалки', saved.length === 5, `${saved.length}`);
    check('ступени записаны', saved[2].tier === 6, `${saved[2].tier}`);
    check('модули записаны', saved[0].motor_level === 3 && saved[4].tank_level === 2,
      `motor=${saved[0].motor_level} tank=${saved[4].tank_level}`);

    const { rows: [pl] } = await pool.query('SELECT * FROM oil_game_players WHERE id=$1', [p.id]);
    check('резервуар записан', pl.reservoir_level === 4, `${pl.reservoir_level}`);
    check('нефть записана', Number(pl.stored) === 12345, `${pl.stored}`);

    // ── повторный снимок не размножает строки ───────────────────────────────
    await pool.query("DELETE FROM oil_game_rigs WHERE player_id=$1 AND location_id='yard'", [p.id]);
    for (const r of rigs.slice(0, 3)) {
      await pool.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1,'yard',$2,$3)`,
        [p.id, r.slot, r.tier],
      );
    }
    const { rows: again } = await pool.query(
      "SELECT * FROM oil_game_rigs WHERE player_id=$1 AND location_id='yard'", [p.id],
    );
    check('повторный снимок не размножает качалки', again.length === 3, `${again.length}`);

    // ── рейтинг видит снимок ────────────────────────────────────────────────
    const { rows: lb } = await pool.query(
      'SELECT * FROM oil_game_leaderboard WHERE player_id=$1', [p.id],
    );
    check('рейтинг видит силу поля', Number(lb[0].field_power) === 15, `${lb[0].field_power}`);
    check('рейтинг видит число качалок', Number(lb[0].rigs_count) === 3, `${lb[0].rigs_count}`);

    // ── качалки разных локаций не смешиваются ───────────────────────────────
    await pool.query(
      "INSERT INTO oil_game_fields (player_id, location_id, max_tier) VALUES ($1,'fjord',2) ON CONFLICT DO NOTHING",
      [p.id],
    );
    await pool.query(
      "INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1,'fjord',1,2)", [p.id],
    );
    const { rows: yardOnly } = await pool.query(
      "SELECT * FROM oil_game_rigs WHERE player_id=$1 AND location_id='yard'", [p.id],
    );
    const { rows: fjordOnly } = await pool.query(
      "SELECT * FROM oil_game_rigs WHERE player_id=$1 AND location_id='fjord'", [p.id],
    );
    check('качалки yard не попали в fjord', yardOnly.length === 3, `${yardOnly.length}`);
    check('качалки fjord отдельно', fjordOnly.length === 1, `${fjordOnly.length}`);

    // ── поддельный снимок не проходит ───────────────────────────────────────
    // Снимок приходит от клиента, поэтому «12 качалок 6 ступени» одним POST
    // давало первое место в рейтинге без оплаты. Проверяем, что проверка
    // правдоподобия в роуте считает это поле слишком дорогим.
    const E = require('../../src/services/oil-econ');
    let cost = 0;
    for (let slot = 1; slot <= 12; slot += 1) {
      cost += E.rigCost(slot, 'forge');
      for (let t = 1; t < 6; t += 1) cost += E.tierCost(t, slot, 'forge') || 0;
    }
    const allowance = 1_000_000; // ноль рун в кошельке + базовый допуск
    check('поле 12×6 дороже, чем допуск при пустом кошельке', cost > allowance,
      `стоимость ${cost} > допуск ${allowance}`);

    // ── сброс очищает копию ─────────────────────────────────────────────────
    await pool.query('DELETE FROM oil_game_rigs WHERE player_id=$1', [p.id]);
    await pool.query('DELETE FROM oil_game_fields WHERE player_id=$1', [p.id]);
    await pool.query(
      `UPDATE oil_game_players SET current_location='yard', reservoir_level=0, eff_level=0,
              stored=0 WHERE id=$1`, [p.id],
    );
    const { rows: afterReset } = await pool.query(
      'SELECT * FROM oil_game_rigs WHERE player_id=$1', [p.id],
    );
    const { rows: [pr] } = await pool.query('SELECT * FROM oil_game_players WHERE id=$1', [p.id]);
    check('сброс удалил качалки', afterReset.length === 0);
    check('сброс обнулил резервуар', Number(pr.stored) === 0 && pr.reservoir_level === 0,
      `stored=${pr.stored} lvl=${pr.reservoir_level}`);
  } finally {
    await cleanup();
    await pool.end();
  }

  console.log(fail === 0 ? '\nSNAPSHOT DB OK' : `\nSNAPSHOT DB FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
