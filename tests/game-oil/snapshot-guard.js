/**
 * Проверка правдоподобия снимка через РЕАЛЬНЫЙ роут.
 *
 * Прошлый тест пересчитывал ту же формулу у себя и объявлял успех — поэтому
 * `reply is not defined` (500 вместо 400) и проход greedy-раскладки гейт
 * не увидели. Здесь поднимаем Fastify с настоящим обработчиком и заглушкой
 * БД, которая умеет FOR UPDATE и запоминает записанное.
 *
 *   node tests/game-oil/snapshot-guard.js
 */
'use strict';

const E = require('../../src/services/oil-econ');

let fail = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
};

/** Сколько легитимно стоит поле: качалки + ступени + модули. */
function fieldCost(rigs, locId = 'yard') {
  let cost = 0;
  for (const r of rigs) {
    cost += E.rigCost(r.slot, locId);
    for (let t = 1; t < r.tier; t += 1) cost += E.tierCost(t, r.slot, locId) || 0;
    for (const kind of ['motor', 'drill', 'tank']) {
      for (let m = 0; m < (r[kind] || 0); m += 1) cost += E.moduleCost(m);
    }
  }
  return cost;
}

/** Заглушка БД: профиль игрока с заданным возрастом и кошельком. */
function makeDb({ ageDays = 1, runesGame = 0, unlocked = ['yard'] } = {}) {
  const state = {
    rigs: [],
    player: {
      id: 1, employee_id: 1, user_id: 1, current_location: 'yard',
      reservoir_level: 0, eff_level: 0, stored: 0, settings: {},
      last_sync_at: new Date(), notified_full_at: null,
      created_at: new Date(Date.now() - ageDays * 86400000),
    },
    wallet: { player_id: 1, runes_game: runesGame, rune_fraction: 0 },
    fields: unlocked.map((l) => ({ location_id: l, max_tier: 0 })),
    refunds: [],
  };

  const client = {
    async query(sql, params = []) {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [] };

      if (q.includes('INSERT INTO oil_game_players')) return { rows: [{ ...state.player }] };
      if (q.includes('INSERT INTO oil_game_wallet')) return { rows: [] };
      if (q.includes('FROM oil_game_players WHERE id = $1 FOR UPDATE')) return { rows: [{ ...state.player }] };
      if (q.includes('SELECT id FROM oil_game_players WHERE id = $1 FOR UPDATE')) return { rows: [{ id: 1 }] };
      if (q.includes('EXTRACT(EPOCH FROM (NOW() - created_at))')) {
        return { rows: [{ days: Math.max(1, ageDays) }] };
      }
      if (q.includes('FROM oil_game_wallet')) return { rows: [{ ...state.wallet }] };
      if (q.includes('FROM oil_game_fields WHERE player_id = $1 AND location_id = $2')) {
        const hit = state.fields.find((f) => f.location_id === params[1]);
        return { rows: hit ? [hit] : [] };
      }
      if (q.includes('INSERT INTO oil_game_fields')) {
        if (!state.fields.find((f) => f.location_id === params[1])) {
          state.fields.push({ location_id: params[1], max_tier: 0 });
        }
        return { rows: [] };
      }
      if (q.includes('FROM oil_game_fields')) return { rows: state.fields };
      if (q.includes('UPDATE oil_game_wallet SET runes_game = runes_game - $2')) {
        state.wallet.runes_game -= Number(params[1]);
        return { rows: [] };
      }
      if (q.includes('DELETE FROM oil_game_rigs')) {
        state.rigs = state.rigs.filter((r) => r.location_id !== params[1]);
        return { rows: [] };
      }
      if (q.includes('INSERT INTO oil_game_rigs')) {
        state.rigs.push({
          slot: params[2], tier: params[3],
          motor: params[4], drill: params[5], tank: params[6],
          location_id: params[1],
        });
        return { rows: [] };
      }
      if (q.includes('FROM oil_game_rigs')) {
        // заглушка отдаёт записанное: от этого зависит расчёт потолка резервуара
        return { rows: state.rigs.map((r) => ({
          player_id: 1, location_id: r.location_id, slot: r.slot, tier: r.tier,
          motor_level: r.motor, drill_level: r.drill, tank_level: r.tank,
        })) };
      }
      if (q.includes('UPDATE oil_game_fields')) return { rows: [] };
      if (q.includes('UPDATE oil_game_players')) return { rows: [] };
      if (q.includes('FROM oil_game_exchange_rates')) {
        return { rows: [{ id: 1, in_per_field: 100, out_per_field: 2000, daily_in_cap: 5000, daily_out_cap: 5, min_tenure_days: 7 }] };
      }
      if (q.includes('FROM employees')) return { rows: [{ created_at: new Date() }] };
      return { rows: [] };
    },
    release() {},
  };

  return { state, async query(sql, params) { return client.query(sql, params); }, pool: { connect: async () => client } };
}

const YARD6 = Array.from({ length: 12 }, (_, i) => ({
  slot: i + 1, tier: 6, motor: 0, drill: 0, tank: 0,
}));

async function main() {
  const Fastify = require('fastify');

  async function boot(scenario) {
    const app = Fastify({ logger: false });
    const db = makeDb(scenario);
    app.decorate('db', db);
    app.decorate('fieldAuthenticate', async (req) => { req.fieldEmployee = { id: 1, user_id: 1 }; });
    await app.register(require('../../src/routes/oil-game'), { prefix: '/api/oil' });
    await app.ready();
    return { app, db };
  }

  const H = { authorization: 'Bearer test' };

  // ── модули входят в стоимость ─────────────────────────────────────────────
  const plain = fieldCost([{ slot: 1, tier: 4, motor: 0, drill: 0, tank: 0 }]);
  const withMods = fieldCost([{ slot: 1, tier: 4, motor: 20, drill: 20, tank: 20 }]);
  check('модули 20/20/20 дороже одного поля 4-й ступени', withMods > plain * 5,
    `${plain} -> ${withMods}`);

  // ── новый игрок не может объявить поле 12×6 ───────────────────────────────
  {
    const { app } = await boot({ ageDays: 1 });
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 0, stored: 0, rigs: YARD6 },
    });
    check('новый игрок: поле 12×6 отклонено с 400, а не 500', res.statusCode === 400,
      `${res.statusCode} ${res.body.slice(0, 110)}`);
    const body = res.statusCode === 400 ? JSON.parse(res.body) : {};
    check('в отказе есть reason = «поле слишком дорогое»', /дорогое/.test(body.error || ''), body.error);
    check('в отказе есть required и allowance',
      typeof body.required === 'number' && typeof body.allowance === 'number',
      `required=${body.required} allowance=${body.allowance}`);
    await app.close();
  }

  // ── модули ограничены баррельным допуском ────────────────────────────────
  // Допуск считается по реальному доходу резервуара (3.7 млн баррелей в день
  // на 12 качалках 6 ступени). Модули 20/20/20 на ОДНУ качалку — 1 млн
  // баррелей, это меньше дневного дохода, поэтому они проходят: ограничение
  // должно отсекать невозможное, а не легитимное. Проверяем невозможное
  // И проверяем ТЕЛО отказа: статус 400 отдаёт и падение (TDZ, 500-класс),
  // поэтому одного статуса мало — нужен осмысленный контракт.
  {
    const { app } = await boot({ ageDays: 1 });
    const cheat = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1, tier: 1, motor: 20, drill: 20, tank: 20,
    }));
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 0, stored: 0, rigs: cheat },
    });
    check('модули 20/20/20 на 12 качалках в первый день отклонены',
      res.statusCode === 400, `${res.statusCode} ${res.body.slice(0, 100)}`);
    const body = res.statusCode === 400 ? JSON.parse(res.body) : {};
    check('отказ объясняет причину, а не падает',
      /модули слишком дорогие/.test(body.error || ''), body.error || res.body.slice(0, 90));
    check('в баррельном отказе есть requiredBarrels и allowanceBarrels',
      typeof body.requiredBarrels === 'number' && typeof body.allowanceBarrels === 'number',
      `requiredBarrels=${body.requiredBarrels} allowanceBarrels=${body.allowanceBarrels}`);
    check('в баррельном отказе есть и рунные поля',
      typeof body.allowance === 'number', `allowance=${body.allowance}`);
    await app.close();
  }

  // ── «меньше, но выше»: 6 качалок 6-й ступени на новом аккаунте ───────────
  {
    const { app } = await boot({ ageDays: 1 });
    const six = YARD6.slice(0, 6);
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 0, stored: 0, rigs: six },
    });
    check('новый игрок: 6 качалок 6-й ступени отклонены', res.statusCode === 400,
      `${res.statusCode} ${res.body.slice(0, 90)}`);
    await app.close();
  }

  // ── легитимный игрок 30-го дня проходит со ступенями 6 ───────────────────
  {
    const { app, db } = await boot({ ageDays: 30, unlocked: ['yard'] });
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 5, effLevel: 0, stored: 1000, rigs: YARD6 },
    });
    check('30-й день: поле 12×6 принято (200)', res.statusCode === 200,
      `${res.statusCode} ${res.body.slice(0, 110)}`);
    check('записано 12 качалок', db.state.rigs.length === 12, `${db.state.rigs.length}`);
    await app.close();
  }

  // ── обычный игрок первых дней проходит ───────────────────────────────────
  {
    const { app } = await boot({ ageDays: 3 });
    const early = Array.from({ length: 4 }, (_, i) => ({ slot: i + 1, tier: 2, motor: 0, drill: 0, tank: 0 }));
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 1, effLevel: 0, stored: 500, rigs: early },
    });
    check('3-й день: 4 качалки 2-й ступени приняты', res.statusCode === 200,
      `${res.statusCode} ${res.body.slice(0, 90)}`);
    await app.close();
  }

  // ── закрытая локация не открывается снимком ──────────────────────────────
  {
    const { app } = await boot({ ageDays: 40, unlocked: ['yard'] });
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'forge', reservoirLevel: 5, effLevel: 0, stored: 0, rigs: [{ slot: 1, tier: 1 }] },
    });
    check('Кузня без оплаты не открывается снимком', res.statusCode === 400,
      `${res.statusCode} ${res.body.slice(0, 110)}`);
    await app.close();
  }

  // ── отказ не пишет данные ────────────────────────────────────────────────
  // ensurePlayer создаёт одну стартовую качалку, поэтому после отказа в поле
  // должна остаться РОВНО одна — ни одной из снимка.
  {
    const { app, db } = await boot({ ageDays: 1 });
    await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 0, stored: 0, rigs: YARD6 },
    });
    check('после отказа в поле только стартовая качалка', db.state.rigs.length <= 1,
      `${db.state.rigs.length}`);
    await app.close();
  }

  // ── единицы не смешаны: модули в баррелях, качалки в рунах ────────────────
  // Наивная сумма завышала цену в 1.77 раза и отбивала легитимного игрока
  // до 56-го дня вместо 32-го.
  {
    const E = require('../../src/services/oil-econ');
    let runes = 0;
    let barrels = 0;
    for (let s = 1; s <= 12; s += 1) {
      runes += E.rigCost(s, 'yard');
      for (let t = 1; t < 6; t += 1) runes += E.tierCost(t, s, 'yard') || 0;
      for (const k of [0, 1, 2]) for (let m = 0; m < 20; m += 1) barrels += E.moduleCost(m);
    }
    const correct = runes + Math.round(barrels / 10);
    check('полностью прокачанное поле в правильных единицах проходит на 32-й день',
      correct <= 200_000 + 32 * 450_000, `${correct} <= ${200_000 + 32 * 450_000}`);
  }

  // ── effLevel с потолком ──────────────────────────────────────────────────
  {
    const { app } = await boot({ ageDays: 40 });
    const over = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 5, effLevel: 32767, stored: 0, rigs: [{ slot: 1, tier: 1 }] },
    });
    check('effLevel 32767 отвергается схемой, а не роняет 500', over.statusCode === 400, `${over.statusCode}`);

    const ok = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 5, effLevel: 10, stored: 0, rigs: [{ slot: 1, tier: 1 }] },
    });
    check('effLevel 10 проходит (это максимум таланта)', ok.statusCode === 200, `${ok.statusCode}`);
    await app.close();
  }

  // ── stored не может быть выдуман ─────────────────────────────────────────
  {
    const { app, db } = await boot({ ageDays: 40 });
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: {
        currentLocation: 'yard', reservoirLevel: 5, effLevel: 0,
        stored: 99_000_000, rigs: [{ slot: 1, tier: 1 }],
      },
    });
    check('выдуманные 99 млн баррелей не проходят', res.statusCode === 400, `${res.statusCode}`);
    await app.close();
  }

  // ── 32-й день: поле с модулями не должно отвергаться ─────────────────────
  // Именно этого сценария не было в тесте, и заниженный баррельный допуск
  // резал легитимного игрока до 49-го дня.
  {
    const { app } = await boot({ ageDays: 32 });
    const maxed = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1, tier: 6, motor: 20, drill: 20, tank: 20,
    }));
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 5, effLevel: 10, stored: 0, rigs: maxed },
    });
    check('32-й день: полностью прокачанное поле с модулями принято', res.statusCode === 200,
      `${res.statusCode} ${res.statusCode !== 200 ? res.body.slice(0, 140) : ''}`);
    await app.close();
  }

  // ── потолок резервуара не поднимается сверх физического предела ──────────
  // Полностью прокачанное поле (моторы 20) законно держит 143.6 млн баррелей:
  // пассив 2493 б/с × 16 ч. Проверяем, что БОЛЬШЕ этого не проходит.
  {
    const { app } = await boot({ ageDays: 32 });
    const maxed = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1, tier: 6, motor: 20, drill: 20, tank: 20,
    }));
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 5, effLevel: 10, stored: 400_000_000, rigs: maxed },
    });
    check('выше физического потолка резервуара не проходит', res.statusCode === 400,
      `${res.statusCode} ${res.body.slice(0, 120)}`);
    await app.close();
  }

  // ── потолок привязан к ФАКТИЧЕСКИМ моторам ───────────────────────────────
  // Раньше потолок всегда умножался на максимум моторов (1.18^20), поэтому
  // 143 млн проходили и при нуле купленных моторов. Проверяем: без моторов
  // потолок ~5.2 млн, и 143 млн обязан быть отклонён.
  {
    const { app } = await boot({ ageDays: 32 });
    const noMotors = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1, tier: 6, motor: 0, drill: 0, tank: 0,
    }));
    const res = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 5, effLevel: 10, stored: 143_000_000, rigs: noMotors },
    });
    check('без моторов 143 млн баррелей не проходят', res.statusCode === 400,
      `${res.statusCode} ${res.body.slice(0, 120)}`);
    const body = res.statusCode === 400 ? JSON.parse(res.body) : {};
    check('потолок без моторов около 5.2 млн', body.maxBarrels > 5_000_000 && body.maxBarrels < 6_000_000,
      `${body.maxBarrels}`);
    await app.close();
  }

  // ── уровень резервуара ограничивает ёмкость ──────────────────────────────
  // Потолок считался по reservoirHours(5) всегда, поэтому резервуар 0 держал
  // ёмкость уровня 5: 5.24 млн против физических 1.97 млн (перебор 2.67×).
  {
    const { app } = await boot({ ageDays: 32 });
    const maxed = Array.from({ length: 12 }, (_, i) => ({
      slot: i + 1, tier: 6, motor: 0, drill: 0, tank: 0,
    }));
    // ёмкость уровня 5 с полным талантом — на резервуаре 0 это неправда
    const tooMuch = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 10, stored: 5_242_403, rigs: maxed },
    });
    check('резервуар 0 не держит ёмкость уровня 5', tooMuch.statusCode === 400,
      `${tooMuch.statusCode} ${tooMuch.body.slice(0, 110)}`);

    // а своя ёмкость уровня 0 проходит
    const ownCap = await app.inject({
      headers: H, method: 'POST', url: '/api/oil/snapshot',
      payload: { currentLocation: 'yard', reservoirLevel: 0, effLevel: 10, stored: 1_900_000, rigs: maxed },
    });
    check('резервуар 0 держит свою ёмкость (1.9 млн)', ownCap.statusCode === 200,
      `${ownCap.statusCode} ${ownCap.statusCode !== 200 ? ownCap.body.slice(0, 110) : ''}`);
    await app.close();
  }

  console.log(fail === 0 ? '\nSNAPSHOT GUARD OK' : `\nSNAPSHOT GUARD FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
