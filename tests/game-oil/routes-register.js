/**
 * Роуты /api/oil/*: регистрация, схемы и главное — сервер считает цену сам.
 *
 * Клиент может прислать cost: 1 в теле запроса, но списано будет ровно то,
 * что посчитал oil-econ.js. Это проверяется по фактическим SQL-запросам.
 *
 *   node tests/game-oil/routes-register.js
 */
'use strict';

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

const E = require('../../src/services/oil-econ');

/** Заглушка БД с переключаемой сценой: подменяем данные, а не сам объект. */
function makeDb() {
  const db = {
    scenario: null,
    log: { updates: [], inserts: [] },
    setScenario(s) { db.scenario = s; db.log = { updates: [], inserts: [] }; },
    async query(sql, params) { return db._client.query(sql, params); },
    pool: { connect: async () => db._client },
  };

  db._client = {
    released: false,
    async query(sql, params = []) {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      const s = db.scenario;
      const log = db.log;

      if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [] };

      // ensurePlayer: INSERT ... RETURNING * должен вернуть строку игрока
      if (q.includes('INSERT INTO oil_game_players')) return { rows: [{ ...s.player }] };
      if (q.includes('INSERT INTO oil_game_wallet')) return { rows: [] };
      if (q.includes('INSERT INTO oil_game_fields')) return { rows: [] };
      if (q.includes('INSERT INTO oil_game_rigs')) {
        log.inserts.push({ table: 'rigs', slot: params[2] });
        return { rows: [] };
      }
      if (q.includes('FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 ORDER BY slot')) {
        return { rows: s.rigs || [] };
      }
      if (q.includes('FROM oil_game_players WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ ...s.player }] };
      }
      if (q.includes('FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE')) {
        return { rows: [{ ...s.wallet }] };
      }
      if (q.includes('FROM oil_game_rigs WHERE player_id = $1 AND location_id = $2 AND slot = $3 FOR UPDATE')) {
        return { rows: s.rig ? [{ ...s.rig }] : [] };
      }
      if (q.includes('FROM oil_game_fields WHERE player_id = $1')) {
        return { rows: s.fields || [] };
      }
      if (q.includes('FROM oil_game_exchange_rates')) {
        return { rows: [s.rates || { id: 1, in_per_field: 100, out_per_field: 2000, daily_in_cap: 5000, daily_out_cap: 5, min_tenure_days: 7 }] };
      }
      if (q.includes('FROM oil_game_exchange')) {
        return { rows: s.exchangeUsed || [] };
      }
      if (q.includes('UPDATE oil_game_wallet SET runes_game = runes_game - $2')) {
        log.updates.push({ table: 'wallet', delta: -Number(params[1]) });
        return { rows: [] };
      }
      if (q.includes('UPDATE oil_game_wallet SET runes_game = runes_game + $2')) {
        log.updates.push({ table: 'wallet', delta: Number(params[1]) });
        return { rows: [] };
      }
      if (q.includes('UPDATE oil_game_rigs SET tier = tier + 1')) {
        log.updates.push({ table: 'rigs', tier: 1 });
        return { rows: [] };
      }
      if (q.includes('UPDATE oil_game_fields')) return { rows: [] };
      if (q.includes('UPDATE oil_game_players SET stored')) {
        log.updates.push({ table: 'players', stored: -Number(params[1]) });
        return { rows: [] };
      }
      if (q.includes('INSERT INTO oil_game_exchange')) {
        log.inserts.push({ table: 'exchange', params });
        return { rows: [] };
      }
      if (q.includes('INSERT INTO gamification_currency_ledger')) {
        log.inserts.push({ table: 'ledger', params });
        return { rows: [] };
      }
      if (q.includes('INSERT INTO gamification_wallets')) {
        return { rows: [{ balance: 10 }] };
      }
      if (q.includes('UPDATE gamification_wallets SET balance = balance - $2')) {
        log.updates.push({ table: 'field_wallet', delta: -Number(params[1]) });
        return { rows: [{ balance: 100 }] };
      }
      if (q.includes('FROM gamification_wallets')) return { rows: [{ balance: 100 }] };
      if (q.includes('FROM employees')) {
        return { rows: [s.employee || { field_last_login: new Date(Date.now() - 30 * 86400000), created_at: new Date(Date.now() - 30 * 86400000) }] };
      }
      return { rows: [] };
    },
    release() { this.released = true; },
  };

  return db;
}

function baseScenario(over = {}) {
  return {
    player: {
      id: 1, employee_id: 1, user_id: 1, current_location: 'yard',
      reservoir_level: 0, eff_level: 0, stored: 100000, settings: {},
      last_sync_at: new Date(), notified_full_at: null,
    },
    wallet: { player_id: 1, runes_game: 100000, rune_fraction: 0 },
    rig: { id: 5, player_id: 1, location_id: 'yard', slot: 1, tier: 1, motor_level: 0, drill_level: 0, tank_level: 0 },
    rigs: [{ id: 5, player_id: 1, location_id: 'yard', slot: 1, tier: 1, motor_level: 0, drill_level: 0, tank_level: 0 }],
    fields: [{ location_id: 'yard', max_tier: 1 }],
    ...over,
  };
}

async function main() {
  const Fastify = require('fastify');
  const app = Fastify({ logger: false });
  const db = makeDb();
  db.setScenario(baseScenario());
  app.decorate('db', db);
  app.decorate('fieldAuthenticate', async (req) => {
    req.fieldEmployee = { id: 1, user_id: 1 };
  });
  await app.register(require('../../src/routes/oil-game'), { prefix: '/api/oil' });
  await app.ready();

  // ── регистрация ───────────────────────────────────────────────────────────
  const expected = [
    'GET /api/oil/state', 'POST /api/oil/sync', 'POST /api/oil/collect',
    'POST /api/oil/rig/buy', 'POST /api/oil/rig/tier', 'POST /api/oil/module/buy',
    'POST /api/oil/reservoir/up', 'POST /api/oil/field/unlock', 'POST /api/oil/field/switch',
    'POST /api/oil/boost/buy', 'POST /api/oil/exchange', 'GET /api/oil/exchange/status',
    'GET /api/oil/leaderboard', 'POST /api/oil/settings', 'POST /api/oil/reset',
  ];
  for (const route of expected) {
    const [method, url] = route.split(' ');
    const res = await app.inject({ headers: { authorization: 'Bearer test' }, method, url, payload: method === 'POST' ? {} : undefined });
    check(`есть роут ${route}`, res.statusCode !== 404, `${res.statusCode}`);
  }

  // ── схемы ─────────────────────────────────────────────────────────────────
  const noSlot = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/rig/tier', payload: {} });
  check('схема требует slot', noSlot.statusCode === 400, `${noSlot.statusCode}`);

  const badSlot = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/rig/tier', payload: { slot: 99 } });
  check('слот вне 1..12 отвергнут', badSlot.statusCode === 400, `${badSlot.statusCode}`);

  const badKind = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/module/buy', payload: { slot: 1, kind: 'turbo' },
  });
  check('модуль только известный', badKind.statusCode === 400, `${badKind.statusCode}`);

  const badDir = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'sideways', amount: 10 },
  });
  check('направление обмена валидируется', badDir.statusCode === 400, `${badDir.statusCode}`);

  // ── подмена цены: клиент шлёт cost=1, сервер списывает своё ────────────────
  db.setScenario(baseScenario());
  const realCost = E.tierCost(1, 1, 'yard');
  const spoof = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/rig/tier',
    payload: { slot: 1, cost: 1, price: 1, amount: 1 },
  });
  check('запрос с подменённой ценой не падает', spoof.statusCode === 200 || spoof.statusCode === 400, `${spoof.statusCode}`);
  const spent = db.log.updates.filter((u) => u.table === 'wallet' && u.delta < 0);
  check('списана серверная цена, а не клиентская',
    spent.length === 1 && Math.abs(spent[0].delta) === realCost,
    `списано ${spent[0]?.delta}, ожидалось ${-realCost}`);

  // ── покупка качалки: цена серверная ───────────────────────────────────────
  db.setScenario(baseScenario());
  const rigCostExpected = E.rigCost(2, 'yard');
  const buy = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/rig/buy', payload: { cost: 1 } });
  check('покупка качалки прошла', buy.statusCode === 200, `${buy.statusCode}`);
  const rigSpent = db.log.updates.filter((u) => u.table === 'wallet' && u.delta < 0);
  check('за качалку списана серверная цена',
    rigSpent.length === 1 && Math.abs(rigSpent[0].delta) === rigCostExpected,
    `списано ${rigSpent[0]?.delta}, ожидалось ${-rigCostExpected}`);

  // ── не хватает рун: 400 и ничего не списано ───────────────────────────────
  db.setScenario(baseScenario({ wallet: { player_id: 1, runes_game: 1, rune_fraction: 0 } }));
  const poor = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/rig/buy', payload: {} });
  check('без рун покупка отклонена', poor.statusCode === 400, `${poor.statusCode}`);
  check('при отказе руны не списаны', db.log.updates.length === 0, `${db.log.updates.length}`);

  // ── ступень на максимуме ──────────────────────────────────────────────────
  db.setScenario(baseScenario({ rig: { ...baseScenario().rig, tier: 6 } }));
  const maxed = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/rig/tier', payload: { slot: 1 } });
  check('ступень 6 дальше не качается', maxed.statusCode === 400, `${maxed.statusCode}`);

  // ── модуль покупается нефтью из резервуара ────────────────────────────────
  db.setScenario(baseScenario());
  const mod = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/module/buy', payload: { slot: 1, kind: 'motor' } });
  check('модуль куплен', mod.statusCode === 200, `${mod.statusCode}`);
  const oilSpent = db.log.updates.filter((u) => u.table === 'players' && u.stored < 0);
  check('модуль списал нефть, а не руны',
    oilSpent.length === 1 && Math.abs(oilSpent[0].stored) === E.moduleCost(0),
    `нефти ${oilSpent[0]?.stored}`);

  // ── обменник: окно по стажу ───────────────────────────────────────────────
  db.setScenario(baseScenario({ employee: { field_last_login: new Date(), created_at: new Date() } }));
  const early = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'POST', url: '/api/oil/exchange', payload: { direction: 'in', amount: 10 } });
  check('обменник закрыт на первом дне', early.statusCode === 403, `${early.statusCode}`);

  await app.close();

  console.log(fail === 0 ? '\nROUTES OK' : `\nROUTES FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
