'use strict';

/**
 * ASGARD OIL — серверный прогресс игры.
 *
 * Клиент присылает НАМЕРЕНИЕ, а не сумму: цена всегда считается здесь
 * по oil-econ.js. Офлайн тоже считает сервер по last_sync_at — иначе
 * «я отсутствовал 30 дней» набирается правкой localStorage.
 *
 * Две валюты:
 *   gamification_wallets.currency='runes' — руны РАБОЧЕГО;
 *   oil_game_wallet.runes_game           — руны ИГРОВЫЕ.
 * Обменник двигает их между собой; курс в oil_game_exchange_rates.
 *
 *   GET  /state            прогресс игрока (создаёт при первом входе)
 *   POST /sync             офлайн-начисление и синхронизация
 *   POST /collect          сбор резервуара (нефть → игровые руны)
 *   POST /rig/buy          новая качалка
 *   POST /rig/tier         апгрейд ступени
 *   POST /module/buy       модуль качалки
 *   POST /reservoir/up     прокачка резервуара поля
 *   POST /field/unlock     открыть локацию
 *   POST /field/switch     перейти на локацию
 *   POST /boost/buy        буст за игровые руны
 *   POST /exchange         обмен рун (вход/выход)
 *   GET  /exchange/status  курс, лимиты, остаток на сегодня
 *   GET  /leaderboard      рейтинг всех игроков
 *   POST /settings         настройки игрока
 *   POST /reset            сброс прогресса
 */

const E = require('../services/oil-econ');

const MSK = 'Europe/Moscow';

function dayMsk(d = new Date()) {
  return d.toLocaleDateString('en-CA', { timeZone: MSK });
}

async function routes(fastify) {
  const db = fastify.db;

  /** Игрок по employee_id, создаётся при первом обращении. */
  async function ensurePlayer(employeeId, userId = null) {
    const { rows } = await db.query(
      `INSERT INTO oil_game_players (employee_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (employee_id) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [employeeId, userId],
    );
    const player = rows[0];
    await db.query(
      `INSERT INTO oil_game_wallet (player_id) VALUES ($1) ON CONFLICT (player_id) DO NOTHING`,
      [player.id],
    );
    await db.query(
      `INSERT INTO oil_game_fields (player_id, location_id, max_tier)
       VALUES ($1, $2, 0) ON CONFLICT (player_id, location_id) DO NOTHING`,
      [player.id, player.current_location || 'yard'],
    );
    const { rows: rigRows } = await db.query(
      `SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 ORDER BY slot`,
      [player.id, player.current_location || 'yard'],
    );
    if (rigRows.length === 0) {
      await db.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier)
         VALUES ($1, $2, 1, 1) ON CONFLICT DO NOTHING`,
        [player.id, player.current_location || 'yard'],
      );
    }
    return player;
  }

  async function loadField(playerId, locationId) {
    const { rows } = await db.query(
      `SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 ORDER BY slot`,
      [playerId, locationId],
    );
    return rows;
  }

  async function loadWallet(playerId) {
    const { rows } = await db.query('SELECT * FROM oil_game_wallet WHERE player_id = $1', [playerId]);
    return rows[0] || { runes_game: 0, rune_fraction: 0 };
  }

  async function loadRates() {
    const { rows } = await db.query('SELECT * FROM oil_game_exchange_rates WHERE id = 1');
    return rows[0];
  }

  /** Полное состояние для клиента. */
  async function buildState(player) {
    const rigs = await loadField(player.id, player.current_location);
    const wallet = await loadWallet(player.id);
    const { rows: fields } = await db.query(
      'SELECT location_id, max_tier FROM oil_game_fields WHERE player_id = $1',
      [player.id],
    );
    const unlocked = {};
    for (const f of fields) unlocked[f.location_id] = f.max_tier;

    const cap = E.fieldCap(rigs, player.reservoir_level, player.eff_level);
    return {
      server: true,
      player: {
        id: player.id,
        currentLocation: player.current_location,
        reservoirLevel: player.reservoir_level,
        effLevel: player.eff_level,
        stored: Number(player.stored),
        settings: player.settings,
        jarlId: (player.settings && player.settings.jarlId) || 'oleg-s',
        lastSyncAt: player.last_sync_at,
      },
      runesGame: Number(wallet.runes_game),
      runeFraction: Number(wallet.rune_fraction),
      rigs: rigs.map((r) => ({
        slot: r.slot,
        index: r.slot,
        location: r.location_id,
        tier: r.tier,
        mods: { motor: r.motor_level, drill: r.drill_level, tank: r.tank_level },
      })),
      unlocked,
      capacity: cap,
      hours: E.reservoirHours(player.reservoir_level, player.eff_level),
      locations: E.LOCATIONS,
      rates: await loadRates(),
    };
  }

  // ── состояние ─────────────────────────────────────────────────────────────
  /**
   * Авторизация игры: годится и Field-токен рабочего (мобильное приложение),
   * и CRM-токен (десктоп). У них разные секреты подписи.
   *
   * Важно: проверять типы токена НАДО по секрету, а не по результату вызова
   * fieldAuthenticate. Тот при ошибке отвечает reply.send(401), а не бросает
   * исключение, поэтому обёртка try/catch вокруг него не перехватывала отказ,
   * и фолбэк на CRM-токен никогда не срабатывал.
   */
  async function oilAuth(req, reply) {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return reply.code(401).send({ error: 'Требуется авторизация' });
    }
    const token = header.slice(7);

    // 1) CRM-токен: сначала пробуем его, потому что декоратор для field
    //    отвечает, а не бросает, и портит ответ при несовпадении секрета
    try {
      const jwt = require('jsonwebtoken');
      const payload = jwt.verify(token, process.env.JWT_SECRET);
      const userId = payload?.id || payload?.userId || payload?.user_id;
      if (userId) {
        const { rows } = await db.query(
          `SELECT id, fio, phone, city, position, role_tag, is_active, user_id
             FROM employees WHERE user_id = $1 AND is_active = true LIMIT 1`,
          [userId],
        );
        if (!rows.length) {
          return reply.code(403).send({ error: 'Игра доступна только работникам с карточкой сотрудника' });
        }
        req.fieldEmployee = rows[0];
        return undefined;
      }
    } catch { /* не CRM-токен — проверяем как field */ }

    // 2) Field-токен: штатная проверка (она же даёт fieldEmployee)
    return fastify.fieldAuthenticate(req, reply);
  }

  // ── снимок прогресса ──────────────────────────────────────────────────────
  /**
   * POST /snapshot — клиент присылает свой прогресс ВВЕРХ.
   *
   * Почему именно так, а не наоборот. Поле живёт локально: тапы и пассив
   * считаются в браузере, подтверждать каждый тап на сервере невозможно.
   * Значит источник истины по полю — КЛИЕНТ, а сервер хранит снимок, чтобы
   * считался рейтинг, работал пуш «хранилища полны» и была видна активность.
   *
   * Обратный поток (сервер отдавал прогресс вниз) дал целый класс дефектов:
   * /sync затирал 12 качалок до одной; серверный резервуар «оживал» после
   * продажи, и баррели продавались дважды; сброс прогресса отменялся первым
   * же sync; качалки одной локации привязывались к другой, и доход расходился
   * с ценой в 3.5 раза. Однонаправленный поток снимает все четыре: сервер
   * физически не может понизить состояние клиента.
   *
   * Деньги — отдельно: обменник рун считается ТОЛЬКО на сервере.
   */
  fastify.post('/snapshot', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object',
        properties: {
          currentLocation: { type: 'string' },
          reservoirLevel: { type: 'integer', minimum: 0, maximum: 5 },
          // талант офлайн-эффективности упирается в 100% уже на 10-м уровне
          // (0.8 + 0.02 × level). Уровни 11+ не дают ничего, поэтому потолок 10.
          effLevel: { type: 'integer', minimum: 0, maximum: 10 },
          // накопленное в резервуаре: физический максимум — пассив поля за
          // 16 ч (резервуар 5 + полный талант). Точный потолок считается
          // ниже по фактическому пассиву снимка; здесь грубая отсечка,
          // чтобы 999 999 999 не доходило до БД.
          stored: { type: 'number', minimum: 0, maximum: 500_000_000 },
          runeFraction: { type: 'number', minimum: 0, maximum: 0.999 },
          rigs: {
            type: 'array',
            maxItems: 12,
            items: {
              type: 'object',
              properties: {
                slot: { type: 'integer', minimum: 1, maximum: 12 },
                tier: { type: 'integer', minimum: 1, maximum: 6 },
                motor: { type: 'integer', minimum: 0, maximum: 20 },
                drill: { type: 'integer', minimum: 0, maximum: 20 },
                tank: { type: 'integer', minimum: 0, maximum: 20 },
              },
            },
          },
        },
      },
    },
  }, async (req, reply) => {
    const employeeId = req.fieldEmployee.id;
    const player = await ensurePlayer(employeeId, req.fieldEmployee.user_id || null);
    const b = req.body || {};
    const locId = E.LOCATIONS[b.currentLocation] ? b.currentLocation : player.current_location;

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id]);

      // локация считается открытой по факту снимка, но не бесплатно:
      // закрытую локацию нельзя объявить, иначе один запрос открывает
      // «Кузню Тора» без 150 000 рун. Первая локация — всегда можно.
      const { rows: known } = await client.query(
        'SELECT 1 FROM oil_game_fields WHERE player_id = $1 AND location_id = $2',
        [player.id, locId],
      );
      if (!known.length && locId !== 'yard') {
        const unlock = E.LOCATIONS[locId]?.unlock;
        const need = unlock?.runes || 0;
        const { rows: [w2] } = await client.query(
          'SELECT runes_game FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [player.id],
        );
        if (Number(w2?.runes_game || 0) < need) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: `Локация не открыта: нужно ᚱ ${need}`, need });
        }
        await client.query(
          `UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW()
            WHERE player_id = $1`, [player.id, need],
        );
      }
      await client.query(
        `INSERT INTO oil_game_fields (player_id, location_id, max_tier) VALUES ($1, $2, 0)
         ON CONFLICT DO NOTHING`, [player.id, locId],
      );

      await client.query(
        `UPDATE oil_game_players
            SET current_location = $2, reservoir_level = $3, eff_level = $4,
                stored = $5, updated_at = NOW()
          WHERE id = $1`,
        [player.id, locId, Number(b.reservoirLevel) || 0, Number(b.effLevel) || 0, Number(b.stored) || 0],
      );
      if (Array.isArray(b.rigs)) {
        // ── проверка правдоподобия ─────────────────────────────────────────
        // Снимок приходит от клиента, поэтому принимать его слепо нельзя:
        // иначе один запрос с tier 6 на всех слотах даёт первое место в
        // рейтинге без оплаты. Считаем полную стоимость поля — качалки,
        // ступени И модули (модули забыть было ошибкой: 20/20/20 на всех
        // двенадцати качалках дороже самого поля и пишутся бесплатно).
        const { rows: [wallet] } = await client.query(
          'SELECT runes_game FROM oil_game_wallet WHERE player_id = $1', [player.id],
        );
        const earnedTotal = Number(wallet?.runes_game || 0);

        // Сколько игрок мог реально потратить: проданная нефть проходит
        // через кошелёк только обменником, поэтому опираться на runes_game
        // бессмысленно — он почти всегда ноль. Считаем по журналу обмена
        // и по числу дней существования профиля: это то, что сервер знает сам.
        const { rows: [ageRow] } = await client.query(
          `SELECT GREATEST(1, EXTRACT(EPOCH FROM (NOW() - created_at)) / 86400)::int AS days
             FROM oil_game_players WHERE id = $1`, [player.id],
        );
        const days = Math.max(1, Number(ageRow?.days) || 1);

        let costRunes = 0;
        let costBarrels = 0;
        for (const r of b.rigs.slice(0, E.MAX_RIGS)) {
          const slot = Math.max(1, Math.min(12, Number(r.slot) || 1));
          const tier = Math.max(1, Math.min(E.MAX_TIER, Number(r.tier) || 1));
          // качалки и ступени стоят РУНЫ
          costRunes += E.rigCost(slot, locId);
          for (let t = 1; t < tier; t += 1) costRunes += E.tierCost(t, slot, locId) || 0;
          // модули стоят БАРРЕЛИ (клиент платит ими из резервуара), поэтому
          // складывать их с рунами нельзя: это разные валюты, и наивная сумма
          // завышала цену поля в 1.77 раза, отбивая легионного игрока
          for (const kind of ['motor', 'drill', 'tank']) {
            const lvl = Math.max(0, Math.min(20, Number(r[kind]) || 0));
            for (let m = 0; m < lvl; m += 1) costBarrels += E.moduleCost(m);
          }
        }
        // сравниваем в рунах: баррели переводим по курсу текущей локации
        const bpr = E.loc(locId).bpr || 10;
        const costTotal = costRunes + Math.round(costBarrels / bpr);

        // Допуск в рунах. Считаем ДО обеих проверок: раньше он объявлялся
        // ниже баррельной ветки, и та падала с «Cannot access 'allowance'
        // before initialization» — то есть отказ вместо понятного 400.
        //
        // Замеры стоимости поля (двор ярла), чтобы порог был не на глаз:
        //   4 качалки 2-й ступени        955
        //   12 качалок 2-й ступени   260 082
        //   6 качалок 6-й ступени    718 337
        //   12 качалок 6-й ступени 12 964 788
        // Поле 12×6 стоит 13 млн и по плану достигается к 29-32 дню, то есть
        // ~430 тыс рун в день. Допуск = 200 тыс + 450 тыс × день: в первый
        // день 650 тыс — шесть качалок 6-й ступени (718 тыс) уже не проходят,
        // к 30-му дню 13.7 млн — поле 12×6 проходит с запасом.
        const allowance = 200_000 + days * 450_000 + earnedTotal * 2;

        // Модули покупаются БАРРЕЛЯМИ, а не рунами, поэтому руновый допуск
        // их толком не ограничивает: 20/20/20 на одной качалке — это всего
        // 101 тыс рун по курсу, но 1 млн баррелей, а резервуар столько
        // не вмещает. Проверяем баррели отдельно.
        const { rows: rigsNow } = await client.query(
          'SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2',
          [player.id, locId],
        );
        const idleNow = E.totalIdle(rigsNow);
        const perDay = Math.max(3_700_000, idleNow * 16 * 3600 * E.offlineEfficiency(100));
        const barrelAllowance = days * perDay;
        if (costBarrels > barrelAllowance) {
          await client.query('ROLLBACK');
          return reply.code(400).send({
            error: 'Снимок не сходится с прогрессом: модули слишком дорогие',
            requiredBarrels: costBarrels,
            allowanceBarrels: barrelAllowance,
            required: costTotal,
            allowance,
          });
        }

        if (costTotal > allowance) {
          await client.query('ROLLBACK');
          return reply.code(400).send({
            error: 'Снимок не сходится с прогрессом: поле слишком дорогое',
            required: costTotal,
            allowance,
            hint: 'Допуск растёт со временем игры: 450 тыс рун в день',
          });
        }

        await client.query(
          'DELETE FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2',
          [player.id, locId],
        );
        let maxTier = 0;
        for (const r of b.rigs.slice(0, E.MAX_RIGS)) {
          const tier = Math.max(1, Math.min(E.MAX_TIER, Number(r.tier) || 1));
          maxTier = Math.max(maxTier, tier);
          await client.query(
            `INSERT INTO oil_game_rigs
               (player_id, location_id, slot, tier, motor_level, drill_level, tank_level)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (player_id, location_id, slot) DO UPDATE
               SET tier = EXCLUDED.tier, motor_level = EXCLUDED.motor_level,
                   drill_level = EXCLUDED.drill_level, tank_level = EXCLUDED.tank_level`,
            [
              player.id, locId, Math.max(1, Math.min(12, Number(r.slot) || 1)), tier,
              Math.max(0, Math.min(20, Number(r.motor) || 0)),
              Math.max(0, Math.min(20, Number(r.drill) || 0)),
              Math.max(0, Math.min(20, Number(r.tank) || 0)),
            ],
          );
        }
        await client.query(
          `UPDATE oil_game_fields SET max_tier = GREATEST(max_tier, $3)
            WHERE player_id = $1 AND location_id = $2`,
          [player.id, locId, maxTier],
        );
      }

      // ── потолок накопленного ──────────────────────────────────────────────
      // Считаем по ФАКТИЧЕСКИМ моторам из уже записанного поля. Прежний
      // вариант умножал пассив на максимум моторов (1.18^20) всегда,
      // и потолок выходил 143 млн даже при нуле купленных моторов —
      // через это подделанное хранилище проходило на любом поле.
      // Моторы теперь входят ровно настолько, насколько куплены: право на
      // объём связано с оплатой модулей баррельным допуском выше.
      const { rows: finalRigs } = await client.query(
        'SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2',
        [player.id, locId],
      );
      const idleReal = E.totalIdle(finalRigs);
      // и уровень резервуара, и талант берём из САМОГО снимка. Константа 5
      // здесь была дефектом: игрок с резервуаром 0 заявлял ёмкость уровня 5
      // (5.24 млн при физических 1.97 млн — перебор в 2.67 раза) и снова
      // становился кандидатом пуша с объёмом, которого его бак не держит.
      const levelSent = Math.max(0, Math.min(5, Number(b.reservoirLevel) || 0));
      const effSent = Math.max(0, Math.min(10, Number(b.effLevel) || 0));
      const maxStored = Math.max(
        1000,
        idleReal * E.reservoirHours(levelSent, effSent) * 3600 * E.offlineEfficiency(effSent),
      );
      const wanted = Number(b.stored) || 0;
      if (wanted > maxStored * 1.05) {
        await client.query('ROLLBACK');
        return reply.code(400).send({
          error: 'Снимок не сходится с прогрессом: в резервуаре больше, чем он вмещает',
          requiredBarrels: Math.round(wanted),
          maxBarrels: Math.round(maxStored),
          hint: 'Резервуар держит пассив поля за 4-16 часов',
        });
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
    // прогресс обратно не отдаём: только то, что нужно рейтингу и обмену
    return { ok: true, rates: (await loadRates()) };
  });

  fastify.get('/state', { preHandler: [oilAuth] }, async (req) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    return buildState(player);
  });

  // ── синхронизация и офлайн ────────────────────────────────────────────────
  fastify.post('/sync', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object',
        properties: {
          // клиент сообщает локальное накопление, но решает сервер
          stored: { type: 'number', minimum: 0 },
        },
      },
    },
  }, async (req) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const rigs = await loadField(player.id, player.current_location);
    const awaySec = Math.max(0, (Date.now() - new Date(player.last_sync_at).getTime()) / 1000);
    const gain = E.offlineGain(rigs, awaySec, player.eff_level, player.reservoir_level);
    const cap = E.fieldCap(rigs, player.reservoir_level, player.eff_level);
    const nextStored = Math.min(cap, Number(player.stored) + gain.barrels);

    await db.query(
      `UPDATE oil_game_players
          SET stored = $2, last_sync_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [player.id, nextStored],
    );
    const updated = { ...player, stored: nextStored };
    const state = await buildState(updated);
    return { ...state, offline: { barrels: gain.barrels, seconds: gain.seconds, capped: gain.capped } };
  });

  // ── сбор резервуара ───────────────────────────────────────────────────────
  fastify.post('/collect', { preHandler: [oilAuth] }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [p] } = await client.query(
        'SELECT * FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id],
      );
      const wallet = (await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [p.id],
      )).rows[0];

      const stored = Number(p.stored);
      if (stored <= 0) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Резервуар пуст' });
      }
      const bpr = E.loc(p.current_location).bpr;
      const value = stored / bpr + Number(wallet?.rune_fraction || 0);
      const whole = Math.floor(value);
      const frac = value - whole;

      await client.query(
        `UPDATE oil_game_wallet
            SET runes_game = runes_game + $2, rune_fraction = $3, updated_at = NOW()
          WHERE player_id = $1`,
        [p.id, whole, frac],
      );
      await client.query(
        `UPDATE oil_game_players
            SET stored = 0, last_sync_at = NOW(),
                notified_full_at = NULL, updated_at = NOW()
          WHERE id = $1`,
        [p.id],
      );
      await client.query('COMMIT');

      const updated = { ...p, stored: 0 };
      const state = await buildState(updated);
      return { ...state, collected: { barrels: stored, runes: whole } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── качалки и ступени ─────────────────────────────────────────────────────
  fastify.post('/rig/buy', { preHandler: [oilAuth] }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [p] } = await client.query(
        'SELECT * FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id],
      );
      const { rows: rigs } = await client.query(
        'SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 ORDER BY slot',
        [p.id, p.current_location],
      );
      if (rigs.length >= E.MAX_RIGS) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `На поле ${E.MAX_RIGS} качалок — предел` });
      }
      const slot = rigs.length + 1;
      // цену считает СЕРВЕР: присланная клиентом сумма игнорируется
      const cost = E.rigCost(slot, p.current_location);
      const { rows: [w] } = await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [p.id],
      );
      if (Number(w.runes_game) < cost) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${cost} рун`, need: cost, have: Number(w.runes_game) });
      }
      await client.query(
        'UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW() WHERE player_id = $1',
        [p.id, cost],
      );
      await client.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier)
         VALUES ($1, $2, $3, 1) ON CONFLICT DO NOTHING`,
        [p.id, p.current_location, slot],
      );
      await client.query('COMMIT');
      const state = await buildState(p);
      return { ...state, bought: { slot, cost } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  fastify.post('/rig/tier', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object',
        required: ['slot'],
        properties: { slot: { type: 'integer', minimum: 1, maximum: 12 } },
      },
    },
  }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const { slot } = req.body;
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [p] } = await client.query(
        'SELECT * FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id],
      );
      const { rows: [rig] } = await client.query(
        'SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 AND slot = $3 FOR UPDATE',
        [p.id, p.current_location, slot],
      );
      if (!rig) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Нет такой качалки' }); }
      if (rig.tier >= E.MAX_TIER) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Максимум' }); }

      const cost = E.tierCost(rig.tier, rig.slot, p.current_location);
      const { rows: [w] } = await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [p.id],
      );
      if (Number(w.runes_game) < cost) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${cost} рун`, need: cost });
      }
      await client.query(
        'UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW() WHERE player_id = $1',
        [p.id, cost],
      );
      await client.query('UPDATE oil_game_rigs SET tier = tier + 1 WHERE id = $1', [rig.id]);
      await client.query(
        `UPDATE oil_game_fields SET max_tier = GREATEST(max_tier, $3)
          WHERE player_id = $1 AND location_id = $2`,
        [p.id, p.current_location, rig.tier + 1],
      );
      await client.query('COMMIT');
      const state = await buildState(p);
      return { ...state, upgraded: { slot, tier: rig.tier + 1, cost } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  fastify.post('/module/buy', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object',
        required: ['slot', 'kind'],
        properties: {
          slot: { type: 'integer', minimum: 1, maximum: 12 },
          kind: { type: 'string', enum: ['motor', 'drill', 'tank'] },
        },
      },
    },
  }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const { slot, kind } = req.body;
    const col = { motor: 'motor_level', drill: 'drill_level', tank: 'tank_level' }[kind];
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [p] } = await client.query(
        'SELECT * FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id],
      );
      const { rows: [rig] } = await client.query(
        'SELECT * FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 AND slot = $3 FOR UPDATE',
        [p.id, p.current_location, slot],
      );
      if (!rig) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Нет такой качалки' }); }
      const level = rig[col] || 0;
      if (level >= E.MODULES[kind].max) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Максимум' }); }

      const cost = E.moduleCost(level);
      // модули покупаются нефтью из резервуара, а не рунами
      if (Number(p.stored) < cost) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${cost} баррелей в резервуаре`, need: cost });
      }
      await client.query(
        `UPDATE oil_game_players SET stored = stored - $2, updated_at = NOW() WHERE id = $1`,
        [p.id, cost],
      );
      await client.query(`UPDATE oil_game_rigs SET ${col} = ${col} + 1 WHERE id = $1`, [rig.id]);
      await client.query('COMMIT');
      const state = await buildState({ ...p, stored: Number(p.stored) - cost });
      return { ...state, module: { slot, kind, level: level + 1, cost } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── резервуар ─────────────────────────────────────────────────────────────
  fastify.post('/reservoir/up', { preHandler: [oilAuth] }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [p] } = await client.query(
        'SELECT * FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id],
      );
      const cost = E.reservoirCost(p.reservoir_level);
      if (cost == null) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Максимум' }); }
      const { rows: [w] } = await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [p.id],
      );
      if (Number(w.runes_game) < cost) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${cost} рун`, need: cost });
      }
      await client.query(
        'UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW() WHERE player_id = $1',
        [p.id, cost],
      );
      await client.query(
        'UPDATE oil_game_players SET reservoir_level = reservoir_level + 1, updated_at = NOW() WHERE id = $1',
        [p.id],
      );
      await client.query('COMMIT');
      const updated = { ...p, reservoir_level: p.reservoir_level + 1 };
      const state = await buildState(updated);
      return { ...state, reservoir: { level: p.reservoir_level + 1, cost, hours: E.reservoirHours(p.reservoir_level + 1, p.eff_level) } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── локации ───────────────────────────────────────────────────────────────
  fastify.post('/field/unlock', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object', required: ['location'],
        properties: { location: { type: 'string' } },
      },
    },
  }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const locId = req.body.location;
    if (!E.LOCATIONS[locId]) return reply.code(404).send({ error: 'Нет такой локации' });

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [p] } = await client.query(
        'SELECT * FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id],
      );
      const { rows: already } = await client.query(
        'SELECT 1 FROM oil_game_fields WHERE player_id = $1 AND location_id = $2', [p.id, locId],
      );
      if (already.length) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Уже открыта' }); }

      const rigs = await loadField(p.id, p.current_location);
      const { rows: fields } = await client.query(
        'SELECT location_id, max_tier FROM oil_game_fields WHERE player_id = $1', [p.id],
      );
      const fieldTiers = {};
      for (const f of fields) fieldTiers[f.location_id] = f.max_tier;
      const { rows: [w] } = await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [p.id],
      );

      const st = E.unlockState(locId, { rigs, runes: Number(w.runes_game), fieldTiers });
      if (!st.ok) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: 'Не выполнены условия', progress: st.progress });
      }
      const need = E.LOCATIONS[locId].unlock?.runes || 0;
      if (Number(w.runes_game) < need) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${need} рун`, need });
      }
      await client.query(
        'UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW() WHERE player_id = $1',
        [p.id, need],
      );
      await client.query(
        `INSERT INTO oil_game_fields (player_id, location_id, max_tier) VALUES ($1, $2, 0)
         ON CONFLICT DO NOTHING`, [p.id, locId],
      );
      await client.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1, $2, 1, 1)
         ON CONFLICT DO NOTHING`, [p.id, locId],
      );
      await client.query('COMMIT');
      return buildState(p);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  fastify.post('/field/switch', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object', required: ['location'],
        properties: { location: { type: 'string' } },
      },
    },
  }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const locId = req.body.location;
    const { rows: open } = await db.query(
      'SELECT 1 FROM oil_game_fields WHERE player_id = $1 AND location_id = $2', [player.id, locId],
    );
    if (!open.length) return reply.code(403).send({ error: 'Локация закрыта' });
    await db.query(
      'UPDATE oil_game_players SET current_location = $2, stored = 0, updated_at = NOW() WHERE id = $1',
      [player.id, locId],
    );
    const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
    return buildState(p);
  });

  // ── бусты ─────────────────────────────────────────────────────────────────
  const BOOSTS = {
    rush: { name: 'Ускорение', mult: 2.0, hours: 4, cost: 400 },
    lucky: { name: 'Удача', mult: 1.5, hours: 8, cost: 900 },
    hands: { name: 'Золотые руки', mult: 1.25, hours: 6, cost: 600 },
  };

  fastify.post('/boost/buy', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object', required: ['kind'],
        properties: { kind: { type: 'string', enum: ['rush', 'lucky', 'hands'] } },
      },
    },
  }, async (req, reply) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const b = BOOSTS[req.body.kind];
    if (!b) return reply.code(404).send({ error: 'Нет такого буста' });

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: [w] } = await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [player.id],
      );
      if (Number(w.runes_game) < b.cost) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${b.cost} рун`, need: b.cost });
      }
      await client.query(
        'UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW() WHERE player_id = $1',
        [player.id, b.cost],
      );
      await client.query(
        `INSERT INTO oil_game_boosts (player_id, kind, multiplier, expires_at)
         VALUES ($1, $2, $3, NOW() + ($4 || ' hours')::interval)`,
        [player.id, req.body.kind, b.mult, b.hours],
      );
      await client.query('COMMIT');
      const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
      return { ...(await buildState(p)), boost: { ...b, kind: req.body.kind } };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── обменник ──────────────────────────────────────────────────────────────
  async function exchangeStatus(playerId, employeeId) {
    const rates = await loadRates();
    const today = dayMsk();
    const { rows } = await db.query(
      `SELECT direction, COALESCE(SUM(field_amount),0) AS used
         FROM oil_game_exchange
        WHERE player_id = $1 AND day_msk = $2
        GROUP BY direction`,
      [playerId, today],
    );
    const used = { in: 0, out: 0 };
    for (const r of rows) used[r.direction] = Number(r.used);

    // Стаж игрока — от создания ИГРОВОГО профиля, а не от field_last_login
    // (перезаписывается при входе, стаж всегда был бы 0) и не от даты найма
    // в CRM (ветеран с двухлетним стажем открыл бы обмен в первый день игры).
    const { rows: emp } = await db.query(
      'SELECT created_at FROM employees WHERE id = $1', [employeeId],
    );
    const { rows: [pl] } = await db.query(
      'SELECT created_at FROM oil_game_players WHERE id = $1', [playerId],
    );
    const start = pl?.created_at || emp[0]?.created_at;
    const tenureDays = start ? Math.floor((Date.now() - new Date(start).getTime()) / 86400000) : 0;

    const { rows: [w] } = await db.query(
      'SELECT balance FROM gamification_wallets WHERE employee_id = $1 AND currency = $2', [employeeId, 'runes'],
    );

    return {
      rates,
      today,
      used,
      remaining: {
        in: Math.max(0, rates.daily_in_cap - used.in),
        out: Math.max(0, rates.daily_out_cap - used.out),
      },
      tenureDays,
      allowed: tenureDays >= rates.min_tenure_days,
      fieldRunes: Number(w?.balance || 0),
    };
  }

  fastify.get('/exchange/status', { preHandler: [oilAuth] }, async (req) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const st = await exchangeStatus(player.id, req.fieldEmployee.id);
    const wallet = await loadWallet(player.id);
    return { ...st, runesGame: Number(wallet.runes_game) };
  });

  fastify.post('/exchange', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object',
        required: ['direction', 'amount'],
        properties: {
          direction: { type: 'string', enum: ['in', 'out'] },
          // сколько рун рабочих списываем (in) или игровых (out)
          amount: { type: 'integer', minimum: 1 },
        },
      },
    },
  }, async (req, reply) => {
    const employeeId = req.fieldEmployee.id;
    const player = await ensurePlayer(employeeId, req.fieldEmployee.user_id || null);
    const { direction, amount } = req.body;
    const rate = await loadRates();
    const status = await exchangeStatus(player.id, employeeId);
    const today = status.today;

    if (!status.allowed) {
      return reply.code(403).send({
        error: `Обменник откроется на ${rate.min_tenure_days}-й день. Сейчас ${status.tenureDays}.`,
        tenureDays: status.tenureDays,
      });
    }

    const outFieldAmount = Math.floor(amount / rate.out_per_field);
    if (direction === 'out' && outFieldAmount < 1) {
      return reply.code(400).send({
        error: `Минимум ${rate.out_per_field} игровых рун для 1 рабочей`,
        minGame: rate.out_per_field,
      });
    }

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');

      // Блокируем строку игрока ПЕРЕД проверкой лимита. Раньше лимит
      // проверялся до BEGIN, поэтому восемь параллельных запросов проходили
      // проверку на пустом журнале и выводили 8 рабочих при лимите 5.
      await client.query('SELECT id FROM oil_game_players WHERE id = $1 FOR UPDATE', [player.id]);

      const { rows: spentRows } = await client.query(
        `SELECT direction, COALESCE(SUM(field_amount),0) AS used
           FROM oil_game_exchange
          WHERE player_id = $1 AND day_msk = $2
          GROUP BY direction`,
        [player.id, today],
      );
      const used = { in: 0, out: 0 };
      for (const r of spentRows) used[r.direction] = Number(r.used);

      if (direction === 'in') {
        if (used.in + amount > rate.daily_in_cap) {
          await client.query('ROLLBACK');
          const left = Math.max(0, rate.daily_in_cap - used.in);
          return reply.code(400).send({ error: `Дневной лимит входа: осталось ${left}`, remaining: left });
        }
      } else if (used.out + outFieldAmount > rate.daily_out_cap) {
        await client.query('ROLLBACK');
        const left = Math.max(0, rate.daily_out_cap - used.out);
        return reply.code(400).send({
          error: `Дневной лимит вывода: осталось ${left} рабочих (${left * rate.out_per_field} игровых)`,
          remaining: left,
          remainingGame: left * rate.out_per_field,
        });
      }

      const { rows: [w] } = await client.query(
        'SELECT * FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE', [player.id],
      );

      if (direction === 'in') {
        // рабочие → игровые: 1 рабочих = 100 игровых
        const gameAmount = amount * rate.in_per_field;
        const { rows: [fw] } = await client.query(
          `UPDATE gamification_wallets SET balance = balance - $2, updated_at = NOW()
            WHERE employee_id = $1 AND currency = 'runes' AND balance >= $2
            RETURNING balance`, [employeeId, amount],
        );
        if (!fw) {
          await client.query('ROLLBACK');
          return reply.code(400).send({ error: 'Недостаточно рабочих рун' });
        }
        await client.query(
          'UPDATE oil_game_wallet SET runes_game = runes_game + $2, updated_at = NOW() WHERE player_id = $1',
          [player.id, gameAmount],
        );
        await client.query(
          `INSERT INTO oil_game_exchange (player_id, direction, field_amount, game_amount, rate, day_msk)
           VALUES ($1, 'in', $2, $3, $4, $5)`,
          [player.id, amount, gameAmount, rate.in_per_field, today],
        );
        await client.query(
          `INSERT INTO gamification_currency_ledger (employee_id, currency, amount, balance_after, operation, note)
           VALUES ($1, 'runes', $2, $3, 'oil_exchange', $4)`,
          [employeeId, -amount, fw.balance, `Обмен в игру: ${amount} ᚱ → ${gameAmount} игровых`],
        );
        await client.query('COMMIT');
        const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
        return { ok: true, direction, fieldSpent: amount, gameGained: gameAmount, ...(await buildState(p)) };
      }

      // игровые → рабочие: 2000 игровых = 1 рабочая
      const fieldAmount = outFieldAmount;
      const gameSpent = fieldAmount * rate.out_per_field;
      if (Number(w.runes_game) < gameSpent) {
        await client.query('ROLLBACK');
        return reply.code(400).send({ error: `Нужно ${gameSpent} игровых рун`, need: gameSpent });
      }
      await client.query(
        'UPDATE oil_game_wallet SET runes_game = runes_game - $2, updated_at = NOW() WHERE player_id = $1',
        [player.id, gameSpent],
      );
      const { rows: [fw] } = await client.query(
        `INSERT INTO gamification_wallets (employee_id, currency, balance)
         VALUES ($1, 'runes', $2)
         ON CONFLICT (employee_id, currency) DO UPDATE
           SET balance = gamification_wallets.balance + $2, updated_at = NOW()
         RETURNING balance`, [employeeId, fieldAmount],
      );
      await client.query(
        `INSERT INTO oil_game_exchange (player_id, direction, field_amount, game_amount, rate, day_msk)
         VALUES ($1, 'out', $2, $3, $4, $5)`,
        [player.id, fieldAmount, gameSpent, rate.out_per_field, today],
      );
      await client.query(
        `INSERT INTO gamification_currency_ledger (employee_id, currency, amount, balance_after, operation, note)
         VALUES ($1, 'runes', $2, $3, 'oil_exchange', $4)`,
        [employeeId, fieldAmount, fw.balance, `Вывод из игры: ${gameSpent} игровых → ${fieldAmount} ᚱ`],
      );
      await client.query('COMMIT');
      const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
      return { ok: true, direction, gameSpent, fieldGained: fieldAmount, ...(await buildState(p)) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });

  // ── рейтинг ───────────────────────────────────────────────────────────────
  // Пороги по ДОСТИЖИМОЙ шкале: сила поля = сумма ступеней всех качалок
  // на одной локации, максимум 12×6 = 72. Пороги вроде 180 были недостижимы,
  // и четыре старших титула не получал никто.
  const RANKS = [
    { min: 1, title: 'Трэль' },
    { min: 12, title: 'Карл' },
    { min: 24, title: 'Хускарл' },
    { min: 36, title: 'Дружинник' },
    { min: 48, title: 'Витязь' },
    { min: 60, title: 'Ярл' },
    { min: 72, title: 'Конунг' },
  ];
  function rankOf(power) {
    let r = RANKS[0];
    for (const x of RANKS) if (power >= x.min) r = x;
    return r.title;
  }

  fastify.get('/leaderboard', { preHandler: [oilAuth] }, async (req) => {
    const limit = Math.min(200, Math.max(10, Number(req.query?.limit) || 100));
    const { rows } = await db.query(
      `SELECT player_id, employee_id, name, field_power, rigs_count, max_tier, runes_game, hidden, current_location
         FROM oil_game_leaderboard
        WHERE hidden = false
        ORDER BY field_power DESC, runes_game DESC, created_at ASC
        LIMIT $1`, [limit],
    );
    const me = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const { rows: mine } = await db.query(
      `SELECT player_id, field_power, runes_game, hidden FROM oil_game_leaderboard WHERE player_id = $1`,
      [me.id],
    );
    const my = mine[0];
    // место считаем по всей таблице, а не по странице: игрок должен видеть
    // свой реальный ранг, даже если он в конце
    const { rows: [{ rank }] } = await db.query(
      `SELECT COUNT(*)::int + 1 AS rank FROM oil_game_leaderboard
        WHERE hidden = false AND (field_power, runes_game) > ($1, $2)`,
      [Number(my?.field_power || 0), Number(my?.runes_game || 0)],
    );

    return {
      season: { month: new Date().toISOString().slice(0, 7), title: 'Месяц' },
      players: rows.map((r, i) => ({
        place: i + 1,
        playerId: r.player_id,
        name: r.name,
        power: Number(r.field_power),
        rigs: Number(r.rigs_count),
        maxTier: Number(r.max_tier),
        runes: Number(r.runes_game),
        rank: rankOf(Number(r.field_power)),
        isMe: r.player_id === me.id,
      })),
      me: {
        place: Number(my?.hidden ? null : rank) || null,
        power: Number(my?.field_power || 0),
        runes: Number(my?.runes_game || 0),
        rank: rankOf(Number(my?.field_power || 0)),
        hidden: !!my?.hidden,
      },
    };
  });

  // ── настройки и сброс ─────────────────────────────────────────────────────
  fastify.post('/settings', {
    preHandler: [oilAuth],
    schema: {
      body: {
        type: 'object',
        properties: {
          sound: { type: 'boolean' },
          music: { type: 'boolean' },
          vibration: { type: 'boolean' },
          push: { type: 'boolean' },
          hide_in_rating: { type: 'boolean' },
          // выбранный ярл: храним рядом с настройками, чтобы игра на другом
          // устройстве открывалась за того же директора
          jarlId: { type: 'string', maxLength: 24 },
        },
      },
    },
  }, async (req) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    // ярл живёт в settings: отдельной колонки нет, а миграция ради одного
    // поля не нужна — settings и так jsonb на игрока
    const next = { ...player.settings, ...(req.body || {}) };
    await db.query(
      'UPDATE oil_game_players SET settings = $2::jsonb, updated_at = NOW() WHERE id = $1',
      [player.id, JSON.stringify(next)],
    );
    const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
    return buildState(p);
  });

  fastify.post('/reset', { preHandler: [oilAuth] }, async (req) => {
    const player = await ensurePlayer(req.fieldEmployee.id, req.fieldEmployee.user_id || null);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM oil_game_rigs WHERE player_id = $1', [player.id]);
      await client.query('DELETE FROM oil_game_fields WHERE player_id = $1', [player.id]);
      await client.query('DELETE FROM oil_game_boosts WHERE player_id = $1', [player.id]);
      await client.query(
        `UPDATE oil_game_wallet SET runes_game = 0, rune_fraction = 0, updated_at = NOW() WHERE player_id = $1`,
        [player.id],
      );
      await client.query(
        `UPDATE oil_game_players
            SET current_location = 'yard', reservoir_level = 0, eff_level = 0,
                stored = 0, rage = 0, notified_full_at = NULL, last_sync_at = NOW(), updated_at = NOW()
          WHERE id = $1`, [player.id],
      );
      await client.query(
        `INSERT INTO oil_game_fields (player_id, location_id, max_tier) VALUES ($1, 'yard', 0)
         ON CONFLICT DO NOTHING`, [player.id],
      );
      await client.query(
        `INSERT INTO oil_game_rigs (player_id, location_id, slot, tier) VALUES ($1, 'yard', 1, 1)
         ON CONFLICT DO NOTHING`, [player.id],
      );
      await client.query('COMMIT');
      const { rows: [p] } = await db.query('SELECT * FROM oil_game_players WHERE id = $1', [player.id]);
      return buildState(p);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  });
}

module.exports = routes;
