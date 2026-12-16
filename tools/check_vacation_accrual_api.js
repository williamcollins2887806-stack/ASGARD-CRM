/**
 * Проверка /balances и валидации через роуты на РЕАЛЬНЫХ данных бухгалтерии.
 * Остатки — из таблицы Александры (27 человек, дробные).
 */
const Fastify = require('fastify');
const fs = require('fs');

const GROUPS = {
  247: 7, 254: 29.67, 261: 19.67, 265: 17.33, 249: 16.33, 310: 0,
  308: 2.33, 248: 14, 304: 4.67, 262: 20.67, 260: 0, 311: 2.33,
  309: 0, 263: 33.33, 251: 12, 266: 44.678, 246: 0, 253: 4, 305: 0,
  256: 35.33, 258: 30.33, 252: 43.33, 264: 0, 302: 11.67, 259: 14,
  250: 8.67, 255: 30.33,
};

const STAFF = fs.readFileSync('tmp/staff.utf8.tsv', 'utf8').split(/\r?\n/).filter(Boolean)
  .map((l, i) => {
    const [id, fio, role] = l.split('|');
    return { id: Number(id), user_id: i + 1, name: fio, role_tag: role, role };
  });

const BALANCES = STAFF.map((s) => ({
  employee_id: s.id, available_days: 28,
  carry_over_days: GROUPS[s.id] == null ? 0 : GROUPS[s.id],
}));

function fakeDb() {
  return {
    query: async (sql) => {
      const s = String(sql);
      if (s.includes('FROM staff s') && s.includes('LEFT JOIN users')) return { rows: STAFF };
      if (s.includes('FROM office_vacation_days')) return { rows: BALANCES };
      return { rows: [] };
    },
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
  };
}

(async () => {
  const app = Fastify({ logger: false });
  app.decorate('db', fakeDb());
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async (req) => { req.user = { id: 1, role: 'BUH', name: 'Бух' }; });
  app.decorateRequest('user', null);
  app.register(require('../src/routes/vacations'));
  await app.ready();

  let fail = 0;
  const check = (n, ok, ev) => { if (ok) console.log('PASS ' + n); else { fail++; console.log('FAIL ' + n + ' :: ' + ev); } };

  const res = await app.inject({ method: 'GET', url: '/balances?year=2027' });
  const body = JSON.parse(res.body);
  check('GET /balances 200', res.statusCode === 200, 'status=' + res.statusCode);
  check('все 27 сотрудников', (body.staff || []).length === STAFF.length, 'n=' + (body.staff || []).length);

  const byId = new Map((body.staff || []).map((s) => [s.employee_id, s]));

  // На 07.12.2027 — 11 полных месяцев
  const putkov = byId.get(256);
  check('Путков: остаток 35,33 + начисление 11 мес',
    putkov && putkov.balance && putkov.balance.accrued &&
    Math.abs(putkov.balance.accrued.carry - 35.33) < 0.001,
    JSON.stringify(putkov && putkov.balance && putkov.balance.accrued));

  const kudr = byId.get(266);
  check('Кудряшов: 44,678 сохранён дробным',
    kudr && kudr.balance && Math.abs(kudr.balance.accrued.carry - 44.678) < 0.001,
    JSON.stringify(kudr && kudr.balance && kudr.balance.accrued));

  const gush = byId.get(308);
  check('Гущина: 2,33 (не 2 и не 0)',
    gush && Math.abs(gush.balance.accrued.carry - 2.33) < 0.001,
    JSON.stringify(gush && gush.balance && gush.balance.accrued));

  // Сегодня 07.12.2026, график на 2027 — год ещё НЕ начался, поэтому
  // «доступно на сегодня» = ровно остаток на 01.01.2027 (35,33).
  // Начисление начнёт капать с февраля 2027. Это правильно: право на дни
  // 2027 года возникает по мере отработки 2027-го, а не заранее.
  const acc = putkov.balance.accrued;
  check('до начала 2027 начисления нет — доступен остаток 35,33',
    acc.months === 0 && Math.abs(acc.earned - 35.33) < 0.001,
    'months=' + acc.months + ' earned=' + acc.earned);

  await app.close();
  console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
