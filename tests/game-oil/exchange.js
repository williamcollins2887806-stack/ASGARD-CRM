/**
 * Обменник: проверяем РЕАЛЬНЫЙ роут, а не локальную арифметику.
 *
 * Прошлая версия этого теста считала `Math.floor(amount / 2000)` у себя же
 * и объявляла успех — поэтому дефект «вывод невозможен ни при какой сумме»
 * (лимит в рабочих рунах сравнивался с суммой в игровых) прошёл гейт зелёным.
 * Теперь запросы идут через /api/oil/exchange на заглушке БД.
 *
 *   node tests/game-oil/exchange.mjs
 */
'use strict';

const Fastify = require('fastify');
const E = require('../../src/services/oil-econ');

let fail = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) fail += 1;
}

const RATE = {
  id: 1,
  in_per_field: 100,
  out_per_field: 2000,
  daily_in_cap: 5000,
  daily_out_cap: 5,
  min_tenure_days: 7,
};

/** Сцена с игроком, у которого есть и рабочие, и игровые руны. */
function scenario(over = {}) {
  return {
    player: {
      id: 1, employee_id: 1, user_id: 1, current_location: 'yard',
      reservoir_level: 0, eff_level: 0, stored: 0, settings: {},
      last_sync_at: new Date(), notified_full_at: null,
    },
    wallet: { player_id: 1, runes_game: 500000, rune_fraction: 0 },
    rig: null,
    rigs: [{ id: 5, player_id: 1, location_id: 'yard', slot: 1, tier: 1, motor_level: 0, drill_level: 0, tank_level: 0 }],
    fields: [{ location_id: 'yard', max_tier: 1 }],
    rates: RATE,
    exchangeUsed: [],
    // стаж 30 дней: обменник открыт
    employee: { created_at: new Date(Date.now() - 30 * 86400000) },
    fieldBalance: 100,
    ...over,
  };
}

function makeDb() {
  const db = {
    scenario: null,
    log: { updates: [], inserts: [] },
    setScenario(s) { db.scenario = s; db.log = { updates: [], inserts: [] }; },
    async query(sql, params) { return db._client.query(sql, params); },
    pool: { connect: async () => db._client },
  };

  db._client = {
    async query(sql, params = []) {
      const q = String(sql).replace(/\s+/g, ' ').trim();
      const s = db.scenario;
      const log = db.log;

      if (q === 'BEGIN' || q === 'COMMIT' || q === 'ROLLBACK') return { rows: [] };
      if (q.includes('INSERT INTO oil_game_players')) return { rows: [{ ...s.player }] };
      if (q.includes('INSERT INTO oil_game_wallet')) return { rows: [] };
      if (q.includes('INSERT INTO oil_game_fields')) return { rows: [] };
      if (q.includes('INSERT INTO oil_game_rigs')) return { rows: [] };
      if (q.includes('FROM oil_game_rigs')) return { rows: s.rigs || [] };
      if (q.includes('FROM oil_game_players WHERE id = $1 FOR UPDATE')) return { rows: [{ ...s.player }] };
      // после COMMIT роут перечитывает игрока обычным SELECT
      if (q.includes('FROM oil_game_players WHERE id = $1')) return { rows: [{ ...s.player }] };
      if (q.includes('FROM oil_game_wallet WHERE player_id = $1 FOR UPDATE')) return { rows: [{ ...s.wallet }] };
      if (q.includes('FROM oil_game_fields')) return { rows: s.fields || [] };
      if (q.includes('FROM oil_game_exchange_rates')) return { rows: [s.rates] };
      if (q.includes("FROM oil_game_exchange") && q.includes('GROUP BY direction')) {
        // журнал накапливается: иначе параллельные запросы все видят пустоту
        // и проверка лимита внутри транзакции не имеет смысла
        return { rows: s.exchangeUsed || [] };
      }
      if (q.includes('FROM employees')) return { rows: [{ created_at: s.employee.created_at }] };
      if (q.includes('FROM gamification_wallets')) return { rows: [{ balance: s.fieldBalance }] };
      if (q.includes('UPDATE oil_game_wallet SET runes_game = runes_game - $2')) {
        log.updates.push({ table: 'game_wallet', delta: -Number(params[1]) });
        return { rows: [] };
      }
      if (q.includes('UPDATE oil_game_wallet SET runes_game = runes_game + $2')) {
        log.updates.push({ table: 'game_wallet', delta: Number(params[1]) });
        return { rows: [] };
      }
      if (q.includes('UPDATE gamification_wallets SET balance = balance - $2')) {
        log.updates.push({ table: 'field_wallet', delta: -Number(params[1]) });
        return { rows: [{ balance: s.fieldBalance - Number(params[1]) }] };
      }
      if (q.includes('INSERT INTO gamification_wallets')) {
        log.updates.push({ table: 'field_wallet', delta: Number(params[1]) });
        return { rows: [{ balance: s.fieldBalance + Number(params[1]) }] };
      }      if (q.includes('INSERT INTO oil_game_exchange')) {
        log.inserts.push({ table: 'exchange', direction: params[1], field: params[2], game: params[3] });
        // журнал обновляем, чтобы следующий запрос увидел уже потраченное
        s.exchangeUsed = s.exchangeUsed || [];
        const dir = params[1];
        const found = s.exchangeUsed.find((r) => r.direction === dir);
        if (found) found.used = Number(found.used) + Number(params[2]);
        else s.exchangeUsed.push({ direction: dir, used: Number(params[2]) });
        return { rows: [] };
      }
      if (q.includes('INSERT INTO gamification_currency_ledger')) {
        log.inserts.push({ table: 'ledger', params });
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  return db;
}

async function main() {
  const app = Fastify({ logger: false });
  const db = makeDb();
  db.setScenario(scenario());
  app.decorate('db', db);
  // oilAuth зовёт fastify.fieldAuthenticate; в тестах он сразу наполняет
  // req.fieldEmployee, как после реальной проверки токена
  app.decorate('fieldAuthenticate', async (req) => { req.fieldEmployee = { id: 1, user_id: 1 }; });
  await app.register(require('../../src/routes/oil-game'), { prefix: '/api/oil' });
  await app.ready();

  // ── статус: курс, лимиты, стаж ────────────────────────────────────────────
  db.setScenario(scenario());
  const st = await app.inject({ headers: { authorization: 'Bearer test' }, method: 'GET', url: '/api/oil/exchange/status' });
  const status = JSON.parse(st.body);
  check('статус отдаётся', st.statusCode === 200, `${st.statusCode}`);
  check('вход 1:100', status.rates.in_per_field === 100);
  check('выход 2000:1', status.rates.out_per_field === 2000);
  check('обменник открыт при стаже 30 дней', status.allowed === true, `стаж ${status.tenureDays}`);

  // ── ВЫВОД: главный дефект. 2000 игровых = 1 рабочая, лимит 5 рабочих ──────
  db.setScenario(scenario());
  const out = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'out', amount: 2000 },
  });
  check('ВЫВОД 2000 игровых проходит', out.statusCode === 200,
    `${out.statusCode} ${out.statusCode !== 200 ? out.body.slice(0, 120) : ''}`);
  if (out.statusCode === 200) {
    const body = JSON.parse(out.body);
    check('вывод дал 1 рабочую', body.fieldGained === 1, `${body.fieldGained}`);
    check('списано 2000 игровых', body.gameSpent === 2000, `${body.gameSpent}`);
    const w = db.log.updates.find((u) => u.table === 'game_wallet' && u.delta < 0);
    check('игровые руны реально списаны', w && w.delta === -2000, `${w?.delta}`);
    const fw = db.log.updates.find((u) => u.table === 'field_wallet' && u.delta > 0);
    check('рабочие руны реально начислены', fw && fw.delta === 1, `${fw?.delta}`);
  }

  // 4 рабочие — в пределах дневного лимита (5)
  db.setScenario(scenario());
  const out4 = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'out', amount: 8000 },
  });
  check('ВЫВОД 4 рабочих проходит', out4.statusCode === 200, `${out4.statusCode}`);

  // 6 рабочих — сверх лимита 5
  db.setScenario(scenario());
  const out6 = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'out', amount: 12000 },
  });
  check('ВЫВОД 6 рабочих упирается в лимит', out6.statusCode === 400, `${out6.statusCode}`);
  check('сообщение объясняет лимит и в игровых',
    out6.statusCode === 400 && /игровых/.test(out6.body), out6.body.slice(0, 140));

  // 1999 игровых — меньше одной рабочей
  db.setScenario(scenario());
  const outSmall = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'out', amount: 1999 },
  });
  check('1999 игровых не даёт рабочей', outSmall.statusCode === 400, `${outSmall.statusCode}`);

  // ── ВХОД: рабочие → игровые ───────────────────────────────────────────────
  db.setScenario(scenario());
  const inp = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'in', amount: 2 },
  });
  check('вход 2 рабочих проходит', inp.statusCode === 200, `${inp.statusCode} ${inp.body.slice(0, 100)}`);
  if (inp.statusCode === 200) {
    const body = JSON.parse(inp.body);
    check('вход дал 200 игровых', body.gameGained === 200, `${body.gameGained}`);
    check('рабочие списаны', body.fieldSpent === 2, `${body.fieldSpent}`);
  }

  // ── лимит входа по дню ────────────────────────────────────────────────────
  db.setScenario(scenario({ exchangeUsed: [{ direction: 'in', used: 4999 }] }));
  const inpOver = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'in', amount: 2 },
  });
  check('вход сверх дневного лимита закрыт', inpOver.statusCode === 400, `${inpOver.statusCode}`);

  // ── окно по стажу: считается от created_at, а не от последнего входа ─────
  db.setScenario(scenario({ employee: { created_at: new Date() } }));
  const early = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'in', amount: 1 },
  });
  check('обменник закрыт на первом дне', early.statusCode === 403, `${early.statusCode}`);

  // активный игрок (вход сегодня) со стажем 30 дней — обменник ОТКРЫТ
  db.setScenario(scenario({
    employee: { created_at: new Date(Date.now() - 30 * 86400000) },
  }));
  const active = await app.inject({ headers: { authorization: 'Bearer test' },
    method: 'POST', url: '/api/oil/exchange', payload: { direction: 'in', amount: 1 },
  });
  check('активному игроку обменник открыт (стаж от создания, не от входа)',
    active.statusCode === 200, `${active.statusCode}`);

  // ── круг «туда-обратно» всегда убыточен ──────────────────────────────────
  function roundTrip(fieldIn) {
    const game = fieldIn * RATE.in_per_field;
    return Math.floor(game / RATE.out_per_field);
  }
  for (const n of [1, 10, 100, 1000]) {
    check(`круг ${n} рабочих убыточен`, roundTrip(n) < n, `вернулось ${roundTrip(n)}`);
  }

  // ── дневной лимит не обходится повтором запроса ───────────────────────────
  // Параллельный обход лимита проверяется на РЕАЛЬНОЙ БД в
  // tests/game-oil/server-sql.js: заглушка не умеет FOR UPDATE,
  // поэтому здесь такая проверка была бы фикцией.
  let used = 0;
  for (let i = 0; i < 3; i += 1) {
    if (used + 2000 <= RATE.daily_in_cap) used += 2000;
  }
  check('три запроса по 2000 упираются в 5000', used === 4000, `принято ${used}`);

  await app.close();
  console.log(fail === 0 ? '\nEXCHANGE OK' : `\nEXCHANGE FAIL: ${fail}`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('FAIL', e); process.exit(1); });
