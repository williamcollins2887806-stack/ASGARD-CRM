'use strict';
/**
 * /api/field/game — аркада «Вахта»
 */
const crypto = require('crypto');
const {
  buildWeldParams,
  scoreWeldSession,
  rewardsForStars,
} = require('../services/game-jobs');
const {
  buildDayBrief,
  generateDayIntro,
  generateMimirVerdict,
  suggestCallsigns,
  validateCallsign,
  weatherForDate,
} = require('../services/game-director');

const MSK = 'Europe/Moscow';
const DAILY_SESSION_CAP = 12;

function tokenSecret() {
  const s = process.env.GAME_HMAC_SECRET
    || process.env.FIELD_JWT_SECRET
    || process.env.JWT_SECRET
    || '';
  if (!s) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('GAME_HMAC_SECRET (или JWT_SECRET) обязателен для /api/field/game');
    }
    // только локалка/тесты — детерминированный, но не «тихий» прод-фолбэк
    return 'vahta-dev-only-not-for-prod';
  }
  return s;
}

function signSession(sessionId, seed, employeeId) {
  const payload = `${sessionId}|${seed}|${employeeId}`;
  return crypto.createHmac('sha256', tokenSecret()).update(payload).digest('hex');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function mskDate(db) {
  const { rows: [r] } = await db.query(
    `SELECT (NOW() AT TIME ZONE $1)::date::text AS d`,
    [MSK]
  );
  return r.d;
}

async function ensurePlayer(db, employeeId) {
  await db.query(
    `INSERT INTO game_players (employee_id) VALUES ($1)
     ON CONFLICT (employee_id) DO UPDATE SET last_seen = NOW()`,
    [employeeId]
  );
  const { rows: [p] } = await db.query(
    `SELECT p.*, r.name AS rank_name
     FROM game_players p
     LEFT JOIN game_ranks r ON r.level = p.level
     WHERE p.employee_id = $1`,
    [employeeId]
  );
  return p;
}

function levelFromXp(xp) {
  // синхронно с game_ranks; грубый расчёт на клиенте/сервере
  const table = [
    [10, 7500], [9, 5200], [8, 3600], [7, 2400], [6, 1500],
    [5, 900], [4, 500], [3, 250], [2, 100], [1, 0],
  ];
  for (const [lvl, min] of table) {
    if (xp >= min) return lvl;
  }
  return 1;
}

async function ensureDay(db, dayDate) {
  const { rows: [existing] } = await db.query(
    `SELECT * FROM game_days WHERE day_date = $1`,
    [dayDate]
  );
  if (existing) {
    return {
      day_date: existing.day_date,
      site_key: existing.site_key,
      weather: existing.weather,
      modifier: existing.modifier,
      jobs: existing.jobs,
      mimir_intro: existing.mimir_intro,
      fallback: existing.fallback,
    };
  }
  // Сразу фолбэк — вход не ждёт ИИ 4 с. Живой текст подменяем фоном.
  const brief = buildDayBrief(dayDate);
  await db.query(
    `INSERT INTO game_days (day_date, site_key, weather, modifier, jobs, mimir_intro, fallback)
     VALUES ($1::date, $2, $3, $4::jsonb, $5::jsonb, $6, TRUE)
     ON CONFLICT (day_date) DO NOTHING`,
    [
      dayDate,
      brief.site_key,
      brief.weather,
      JSON.stringify(brief.modifier || {}),
      JSON.stringify(brief.jobs || []),
      brief.mimir_intro,
    ]
  );
  setImmediate(() => {
    generateDayIntro(dayDate, brief.weather)
      .then(async (live) => {
        if (!live || live.fallback || !live.mimir_intro) return;
        await db.query(
          `UPDATE game_days SET mimir_intro = $2, fallback = FALSE
           WHERE day_date = $1::date AND fallback IS TRUE`,
          [dayDate, live.mimir_intro]
        );
      })
      .catch(() => {});
  });
  return { ...brief, fallback: true };
}

async function routes(fastify) {
  const db = fastify.db;
  const auth = { preHandler: [fastify.fieldAuthenticate] };

  fastify.get('/bootstrap', auth, async (req) => {
    const eid = req.fieldEmployee.id;
    const player = await ensurePlayer(db, eid);
    const dayDate = await mskDate(db);
    const { rows: [daily] } = await db.query(
      `SELECT * FROM game_runs_daily WHERE employee_id = $1 AND day_date = $2::date`,
      [eid, dayDate]
    );
    return {
      player: {
        callsign: player.callsign,
        title: player.title,
        level: player.level,
        xp: player.xp,
        silver: player.silver,
        rank_name: player.rank_name || 'Трэль',
        avatar_key: player.avatar_key,
        needs_callsign: !player.callsign && !!player.first_win_at,
        has_first_win: !!player.first_win_at,
        allow_stand_in: player.allow_stand_in,
      },
      daily: daily || { sessions: 0, silver: 0, xp: 0, streak: 0 },
      feature: { enabled: true },
      art_base: '/game/art',
    };
  });

  fastify.post('/callsign', auth, async (req, reply) => {
    const eid = req.fieldEmployee.id;
    const player = await ensurePlayer(db, eid);
    if (!player.first_win_at) {
      return reply.code(400).send({ error: 'Сначала выиграй первую смену', code: 'NEED_FIRST_WIN' });
    }
    if (player.callsign) {
      return reply.code(409).send({ error: 'Позывной уже задан', code: 'CALLSIGN_SET' });
    }
    const check = validateCallsign(req.body?.callsign);
    if (!check.ok) return reply.code(400).send({ error: check.message, code: 'BAD_CALLSIGN' });
    try {
      await db.query(
        `UPDATE game_players SET callsign = $2, last_seen = NOW() WHERE employee_id = $1`,
        [eid, check.callsign]
      );
    } catch (e) {
      if (e.code === '23505') {
        return reply.code(409).send({ error: 'Такой позывной занят', code: 'CALLSIGN_TAKEN' });
      }
      throw e;
    }
    return { ok: true, callsign: check.callsign, suggestions: suggestCallsigns(5) };
  });

  fastify.get('/callsign/suggestions', auth, async () => ({
    suggestions: suggestCallsigns(8),
  }));

  fastify.get('/day', auth, async (req) => {
    const eid = req.fieldEmployee.id;
    await ensurePlayer(db, eid);
    const dayDate = await mskDate(db);
    return await ensureDay(db, dayDate);
  });

  fastify.get('/map', auth, async (req) => {
    const eid = req.fieldEmployee.id;
    await ensurePlayer(db, eid);
    const dayDate = await mskDate(db);
    const brief = await ensureDay(db, dayDate);
    const { rows: sites } = await db.query(
      `SELECT s.*, j.job_key, j.name AS job_name, j.active, j.teaser_art, j.stage
       FROM game_sites s
       LEFT JOIN game_jobs_catalog j ON j.site_key = s.site_key
       ORDER BY s.unlock_day, s.site_key`
    );
    return {
      day_date: dayDate,
      weather: brief.weather,
      marker_site: brief.site_key,
      mimir_intro: brief.mimir_intro,
      art: '/game/art/map/isometric.svg',
      sites: sites.map((s) => ({
        site_key: s.site_key,
        name: s.name,
        kind: s.kind,
        x: Number(s.map_x),
        y: Number(s.map_y),
        job_key: s.job_key,
        job_name: s.job_name,
        active: !!s.active,
        teaser_art: s.teaser_art ? `/game/art/${s.teaser_art}` : null,
        is_today: s.site_key === brief.site_key,
      })),
    };
  });

  fastify.post('/job/start', auth, async (req, reply) => {
    const eid = req.fieldEmployee.id;
    await ensurePlayer(db, eid);
    const jobKey = String(req.body?.job_key || 'weld');
    if (jobKey !== 'weld') {
      return reply.code(400).send({ error: 'Работа ещё закрыта', code: 'JOB_LOCKED' });
    }
    const dayDate = await mskDate(db);
    const brief = await ensureDay(db, dayDate);

    const { rows: [daily] } = await db.query(
      `SELECT sessions FROM game_runs_daily WHERE employee_id = $1 AND day_date = $2::date`,
      [eid, dayDate]
    );
    if (daily && daily.sessions >= DAILY_SESSION_CAP) {
      return reply.code(429).send({ error: 'Лимит смен на сегодня', code: 'DAILY_CAP' });
    }

    const seed = crypto.randomBytes(6).readUIntBE(0, 6);
    const params = buildWeldParams(seed, brief.weather);
    const { rows: [session] } = await db.query(
      `INSERT INTO game_sessions (employee_id, job_key, day_date, seed, params, token_hash)
       VALUES ($1, $2, $3::date, $4, $5::jsonb, 'pending')
       RETURNING id, seed, expires_at`,
      [eid, jobKey, dayDate, seed, JSON.stringify(params)]
    );
    const token = signSession(session.id, seed, eid);
    await db.query(
      `UPDATE game_sessions SET token_hash = $2 WHERE id = $1`,
      [session.id, hashToken(token)]
    );

    return {
      session_id: session.id,
      token,
      seed: String(seed),
      expires_at: session.expires_at,
      params,
      weather: brief.weather,
      mimir_intro: brief.mimir_intro,
    };
  });

  fastify.post('/job/finish', auth, async (req, reply) => {
    const eid = req.fieldEmployee.id;
    const { session_id: sessionId, token, tracks } = req.body || {};
    if (!sessionId || !token) {
      return reply.code(403).send({ error: 'Нет токена', code: 'NO_TOKEN' });
    }

    // fastify.db — обёртка; клиент транзакции берём из pool (как в tkp/inbox)
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [session] } = await client.query(
        `SELECT * FROM game_sessions WHERE id = $1 AND employee_id = $2 FOR UPDATE`,
        [sessionId, eid]
      );
      if (!session) {
        await client.query('ROLLBACK');
        return reply.code(404).send({ error: 'Сессия не найдена', code: 'NO_SESSION' });
      }
      if (session.finished_at) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'Уже сдано', code: 'ALREADY_FINISHED' });
      }
      if (new Date(session.expires_at).getTime() < Date.now()) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Время сессии вышло', code: 'TTL' });
      }
      const expected = signSession(session.id, session.seed, eid);
      if (hashToken(token) !== session.token_hash || token !== expected) {
        await client.query(
          `INSERT INTO game_events (employee_id, kind, payload)
           VALUES ($1, 'bad_token', $2::jsonb)`,
          [eid, JSON.stringify({ session_id: sessionId })]
        );
        await client.query('COMMIT');
        return reply.code(403).send({ error: 'Плохой токен', code: 'BAD_TOKEN' });
      }

      const params = typeof session.params === 'string'
        ? JSON.parse(session.params)
        : session.params;
      const scored = scoreWeldSession(params, tracks);
      if (!scored.ok) {
        await client.query(
          `INSERT INTO game_events (employee_id, kind, payload)
           VALUES ($1, 'bad_track', $2::jsonb)`,
          [eid, JSON.stringify({ code: scored.code, session_id: sessionId })]
        );
        await client.query('COMMIT');
        return reply.code(400).send({ error: scored.message, code: scored.code });
      }

      const dayDate = session.day_date;
      const { rows: [dailyPrev] } = await client.query(
        `SELECT * FROM game_runs_daily WHERE employee_id = $1 AND day_date = $2::date FOR UPDATE`,
        [eid, dayDate]
      );
      const streakPrev = dailyPrev?.streak || 0;
      const streakNext = scored.stars >= 1 ? streakPrev + 1 : 0;
      const reward = rewardsForStars(scored.stars, streakPrev);

      await client.query(
        `UPDATE game_sessions
         SET finished_at = NOW(), score = $2, stars = $3, result = $4::jsonb
         WHERE id = $1`,
        [sessionId, scored.score, scored.stars, JSON.stringify({ ...scored, reward })]
      );

      await client.query(
        `INSERT INTO game_runs_daily (employee_id, day_date, sessions, silver, xp, streak)
         VALUES ($1, $2::date, 1, $3, $4, $5)
         ON CONFLICT (employee_id, day_date) DO UPDATE SET
           sessions = game_runs_daily.sessions + 1,
           silver = game_runs_daily.silver + EXCLUDED.silver,
           xp = game_runs_daily.xp + EXCLUDED.xp,
           streak = EXCLUDED.streak`,
        [eid, dayDate, reward.silver, reward.xp, streakNext]
      );

      const { rows: [player] } = await client.query(
        `SELECT * FROM game_players WHERE employee_id = $1 FOR UPDATE`,
        [eid]
      );
      const newXp = (player.xp || 0) + reward.xp;
      const newLevel = levelFromXp(newXp);
      const firstWin = !player.first_win_at && scored.stars >= 1;

      await client.query(
        `UPDATE game_players SET
           silver = silver + $2,
           xp = $3,
           level = $4,
           first_win_at = COALESCE(first_win_at, CASE WHEN $5 THEN NOW() ELSE NULL END),
           last_seen = NOW()
         WHERE employee_id = $1`,
        [eid, reward.silver, newXp, newLevel, firstWin]
      );

      await client.query('COMMIT');

      const playerAfter = await ensurePlayer(db, eid);
      const verdict = await generateMimirVerdict({
        stars: scored.stars,
        score: scored.score,
        burned: scored.burned,
        weather: params.weather,
        callsign: playerAfter.callsign,
      });

      return {
        ok: true,
        score: scored.score,
        stars: scored.stars,
        burned: scored.burned,
        reward,
        passes: Object.fromEntries(
          Object.entries(scored.passes || {}).map(([k, v]) => [k, {
            score: v.score, stars: v.stars, parts: v.parts, burned: v.burned,
          }])
        ),
        mimir: verdict,
        player: {
          callsign: playerAfter.callsign,
          level: playerAfter.level,
          xp: playerAfter.xp,
          silver: playerAfter.silver,
          rank_name: playerAfter.rank_name,
          needs_callsign: !playerAfter.callsign && !!playerAfter.first_win_at,
          has_first_win: !!playerAfter.first_win_at,
        },
        share: {
          title: `${playerAfter.callsign || 'Дружинник'} — ${scored.stars}★ на шве`,
          text: `Вахта: ${scored.score.toFixed(0)} баллов, ${scored.stars}★. ${verdict.text}`,
        },
      };
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      req.log?.error?.({ err: e }, 'game/job/finish failed');
      // eslint-disable-next-line no-console
      console.error('[game/job/finish]', e && (e.stack || e.message || e));
      throw e;
    } finally {
      client.release();
    }
  });
}

module.exports = routes;
