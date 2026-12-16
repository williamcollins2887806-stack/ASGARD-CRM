/**
 * Проверка ведомости СИЛАМИ РОУТА (а не хардкода):
 * поднимаем fastify.inject с фейковым db, дёргаем GET /balances/xlsx
 * и разбираем ровно тот буфер, который уйдёт бухгалтерии.
 *
 * Ловит класс «в хардкоде 28/пусто, а роут отдаёт из БД» (верификатор 07.12.2026).
 */
const Fastify = require('fastify');

const STAFF = [
  { id: 1, user_id: 1, name: 'Путков Дмитрий Вадимович', role_tag: 'PM', role: 'PM' },
  { id: 2, user_id: 2, name: 'Гущина Олеся Витальевна', role_tag: 'HEAD_TO', role: 'HEAD_TO' },
  { id: 3, user_id: 3, name: 'Тумаева Виктория Анатольевна', role_tag: 'OFFICE_MANAGER', role: 'OFFICE_MANAGER' },
];
// Намеренно «грязная» БД: у Гущиной норма 0, у Путкова перенос 12.
const BALANCES = [
  { employee_id: 1, available_days: 28, carry_over_days: 12 },
  { employee_id: 2, available_days: 0, carry_over_days: 0 },
];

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

  await app.register(require('../src/routes/vacations'));
  await app.ready();

  const res = await app.inject({ method: 'GET', url: '/balances/xlsx?year=2027' });
  if (res.statusCode !== 200) {
    console.log('FAIL: status ' + res.statusCode + ' ' + res.body.slice(0, 300));
    process.exit(1);
  }

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(res.rawPayload);
  const ws = wb.getWorksheet('Отпуска');
  if (!ws) { console.log('FAIL: нет листа «Отпуска»'); process.exit(1); }

  const rows = [];
  ws.eachRow({ includeEmpty: false }, (row, rn) => {
    if (rn <= 4) return;
    const fio = row.getCell(2).value;
    if (!fio) return;
    rows.push({ fio: String(fio), carry: row.getCell(5).value, norm: row.getCell(6).value });
  });

  let fail = 0;
  const check = (name, ok, ev) => {
    if (ok) console.log('PASS ' + name);
    else { fail++; console.log('FAIL ' + name + ' :: ' + ev); }
  };

  check('строк ровно по числу сотрудников', rows.length === STAFF.length, 'rows=' + rows.length);
  check('колонка «не отгулено» ПУСТАЯ у всех (даже если в БД 12)',
    rows.every((r) => r.carry == null || r.carry === ''), JSON.stringify(rows.map((r) => r.carry)));
  check('в шапке есть employee_id (скрытая колонка)',
    String(ws.getRow(4).getCell(8).value || '') === 'employee_id', 'H4=' + ws.getRow(4).getCell(8).value);
  check('id сотрудника записан в строке',
    Number(ws.getRow(5).getCell(8).value) === STAFF[0].id, 'H5=' + ws.getRow(5).getCell(8).value);
  // Норма — РЕАЛЬНАЯ из БД, иначе 28. Путков 28, Гущина 0 → 28 (дефолт ТК),
  // Тумаева 28. Раньше гейт требовал «28 у всех» и не заметил бы потерю 42.
  check('норма берётся из БД, нулевая заменяется на 28',
    Number(rows.find((r) => r.fio.includes('Путков')).norm) === 28 &&
    Number(rows.find((r) => r.fio.includes('Гущина')).norm) === 28 &&
    Number(rows.find((r) => r.fio.includes('Тумаева')).norm) === 28,
    JSON.stringify(rows.map((r) => [r.fio.split(' ')[0], r.norm])));
  check('ФИО на месте', rows.some((r) => r.fio.includes('Путков')), JSON.stringify(rows.map((r) => r.fio)));

  await app.close();
  console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
