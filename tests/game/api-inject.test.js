'use strict';
/**
 * Inject-тест /api/field/game на asgard_crm_test без полного index.js.
 */
require('dotenv').config();
const assert = require('assert');
const Fastify = require('fastify');
const { Pool } = require('pg');
const {
  buildWeldParams,
  scoreWeldSession,
} = require('../../src/services/game-jobs');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.APPLY_DB || process.env.DB_NAME || 'asgard_crm_test',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || 'password',
});

function synthTracks(params) {
  return ['root', 'fill', 'cap'].map((pass) => {
    const passDef = params.passes.find((p) => p.key === pass);
    const samples = [];
    for (let i = 0; i < 50; i++) {
      const progress = i / 49;
      const idealX = 0.5
        + passDef.amp * Math.sin(progress * Math.PI * 2 * passDef.freq + passDef.phase);
      samples.push({
        t: progress * 3800,
        x: idealX,
        y: 0.88 - progress * 0.76,
        temp: (params.greenLo + params.greenHi) / 2,
        beat: pass === 'cap' && i % 7 === 0 ? 1 : 0,
      });
    }
    return { pass, samples };
  });
}

async function main() {
  const emp = await pool.query(
    `SELECT id FROM employees WHERE is_active IS DISTINCT FROM FALSE ORDER BY id LIMIT 1`
  );
  if (!emp.rows[0]) {
    console.log('SKIP: no employees in asgard_crm_test');
    await pool.end();
    return;
  }
  const eid = emp.rows[0].id;

  const app = Fastify({ logger: false });
  app.decorate('db', pool);
  app.decorate('fieldAuthenticate', async (req) => {
    req.fieldEmployee = { id: eid };
  });
  await app.register(require('../../src/routes/game'), { prefix: '/api/field/game' });
  await app.ready();

  const boot = await app.inject({ method: 'GET', url: '/api/field/game/bootstrap' });
  assert.equal(boot.statusCode, 200, boot.body);
  const bootJson = boot.json();
  assert.ok(bootJson.player);

  // сброс first_win для чистого контракта позывного
  await pool.query(
    `UPDATE game_players SET callsign = NULL, first_win_at = NULL WHERE employee_id = $1`,
    [eid]
  );
  const earlyCs = await app.inject({
    method: 'POST',
    url: '/api/field/game/callsign',
    payload: { callsign: 'ТестВоин' },
  });
  assert.equal(earlyCs.statusCode, 400);
  assert.equal(earlyCs.json().code, 'NEED_FIRST_WIN');

  const day = await app.inject({ method: 'GET', url: '/api/field/game/day' });
  assert.equal(day.statusCode, 200);

  const start = await app.inject({
    method: 'POST',
    url: '/api/field/game/job/start',
    payload: { job_key: 'weld' },
  });
  assert.equal(start.statusCode, 200, start.body);
  const s = start.json();
  assert.ok(s.token && s.session_id);

  const noToken = await app.inject({
    method: 'POST',
    url: '/api/field/game/job/finish',
    payload: { session_id: s.session_id, tracks: [] },
  });
  assert.equal(noToken.statusCode, 403);

  const badTrack = await app.inject({
    method: 'POST',
    url: '/api/field/game/job/finish',
    payload: { session_id: s.session_id, token: s.token, tracks: [{ pass: 'root', samples: [] }] },
  });
  assert.equal(badTrack.statusCode, 400);

  // новая сессия для честного финиша
  const start2 = await app.inject({
    method: 'POST',
    url: '/api/field/game/job/start',
    payload: { job_key: 'weld' },
  });
  const s2 = start2.json();
  const tracks = synthTracks(s2.params);
  const scored = scoreWeldSession(s2.params, tracks);
  assert.equal(scored.ok, true);

  const finish = await app.inject({
    method: 'POST',
    url: '/api/field/game/job/finish',
    payload: { session_id: s2.session_id, token: s2.token, tracks },
  });
  assert.equal(finish.statusCode, 200, finish.body);
  const fin = finish.json();
  assert.ok(fin.stars >= 1);
  assert.ok(fin.mimir?.text);

  const again = await app.inject({
    method: 'POST',
    url: '/api/field/game/job/finish',
    payload: { session_id: s2.session_id, token: s2.token, tracks },
  });
  assert.equal(again.statusCode, 409);

  const map = await app.inject({ method: 'GET', url: '/api/field/game/map' });
  assert.equal(map.statusCode, 200);

  console.log('api-inject.test.js OK', { stars: fin.stars, score: fin.score });
  await app.close();
  await pool.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
