/**
 * Импорт ведомости: краевые случаи из верификации 07.12.2026.
 *  1) пустой остаток НЕ обнуляет перенос и НЕ затирает норму;
 *  2) индивидуальная норма 42 при круге «скачал → вернул» остаётся 42;
 *  3) удалённая строка-пояснение не съедает первого сотрудника (шапка по содержимому);
 *  4) год из заголовка файла ≠ год графика → 409 year_mismatch, в БД ничего;
 *  5) битый файл → 400 bad_xlsx, а не 500;
 *  6) дубль ФИО применяется один раз и попадает в dupes.
 */
const Fastify = require('fastify');
const ExcelJS = require('exceljs');

const STAFF = [
  { id: 1, user_id: 1, name: 'Путков Дмитрий Вадимович', role_tag: 'PM', role: 'PM' },
  { id: 2, user_id: 2, name: 'Тумаева Виктория Анатольевна', role_tag: 'OFFICE_MANAGER', role: 'OFFICE_MANAGER' },
];

const calls = [];
function fakeDb() {
  return {
    query: async (sql, args) => {
      const s = String(sql);
      if (s.includes('FROM staff s') && s.includes('LEFT JOIN users')) return { rows: STAFF };
      if (s.includes('INSERT INTO office_vacation_days')) { calls.push({ sql: s, args }); return { rows: [] }; }
      return { rows: [] };
    },
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
  };
}

/** headRow: с какой строки шапка (по умолчанию 4). */
async function buildFile({ sheetName = 'Отпуска', title = 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год', headRow = 4, rows = [] }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName);
  ws.getRow(1).getCell(1).value = 'ООО «Асгард-Сервис»';
  ws.getRow(2).getCell(1).value = title;
  if (headRow === 4) ws.getRow(3).getCell(1).value = 'пояснение (эту строку могут удалить)';
  const h = ws.getRow(headRow);
  ['№', 'ФИО', 'Должность', 'Отдел', 'Не отгулено', 'Норма', 'Примечание'].forEach((v, i) => { h.getCell(i + 1).value = v; });
  rows.forEach((r, i) => {
    const row = ws.getRow(headRow + 1 + i);
    row.getCell(1).value = i + 1;
    row.getCell(2).value = r.fio;
    row.getCell(3).value = 'Должность';
    row.getCell(4).value = 'Отдел';
    if (r.carry !== undefined && r.carry !== null) row.getCell(5).value = r.carry;
    if (r.norm !== undefined && r.norm !== null) row.getCell(6).value = r.norm;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

function multipart(buf, filename) {
  const boundary = '----asgardtest' + Date.now() + Math.random().toString(16).slice(2);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n', 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, buf, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

(async () => {
  const app = Fastify({ logger: false });
  app.decorate('db', fakeDb());
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async (req) => { req.user = { id: 1, role: 'BUH', name: 'Бух' }; });
  app.decorateRequest('user', null);
  await app.register(require('@fastify/multipart'));
  await app.register(require('../src/routes/vacations'));
  await app.ready();

  let fail = 0;
  const check = (n, ok, ev) => { if (ok) console.log('PASS ' + n); else { fail++; console.log('FAIL ' + n + ' :: ' + ev); } };

  const post = async (buf, url = '/balances/import?year=2027', name = 'ved.xlsx') => {
    const mp = multipart(buf, name);
    return app.inject({
      method: 'POST', url,
      headers: { 'content-type': mp.contentType }, payload: mp.body,
    });
  };

  // 1. Пустой остаток: параметры $3/$4 = null → SQL сохранит текущие значения
  calls.length = 0;
  let res = await post(await buildFile({ rows: [{ fio: 'Путков Дмитрий Вадимович', carry: null, norm: 28 }] }));
  let body = JSON.parse(res.body);
  check('пустой остаток → 200', res.statusCode === 200, res.body.slice(0, 200));
  check('пустой остаток в blank_carry', (body.blank_carry || []).length === 1, JSON.stringify(body.blank_carry));
  check('carry_over_days = null в SQL (значение не перезапишется)',
    calls.length === 1 && calls[0].args[3] === null, JSON.stringify(calls[0] && calls[0].args));

  // 2. Индивидуальная норма 42 не затирается
  calls.length = 0;
  res = await post(await buildFile({ rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 12, norm: 42 }] }));
  check('норма 42 передана в SQL как 42', calls.length === 1 && calls[0].args[2] === 42, JSON.stringify(calls[0] && calls[0].args));
  check('перенос 12 передан как 12', calls.length === 1 && calls[0].args[3] === 12, JSON.stringify(calls[0] && calls[0].args));

  // 3. Удалённая строка-пояснение (шапка на 3-й строке) — оба сотрудника на месте
  calls.length = 0;
  res = await post(await buildFile({
    headRow: 3,
    rows: [
      { fio: 'Путков Дмитрий Вадимович', carry: null, norm: 28 },
      { fio: 'Тумаева Виктория Анатольевна', carry: 10, norm: 28 },
    ],
  }));
  body = JSON.parse(res.body);
  check('шапка найдена по содержимому, не потерян первый',
    res.statusCode === 200 && body.saved === 2, 'saved=' + body.saved + ' ' + res.body.slice(0, 200));

  // 4. Год не совпадает → 409, в БД ничего
  calls.length = 0;
  res = await post(await buildFile({ title: 'ВЕДОМОСТЬ на 2026 год', rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 5, norm: 28 }] }));
  body = JSON.parse(res.body);
  check('год 2026 в файле при графике 2027 → 409 year_mismatch',
    res.statusCode === 409 && body.error === 'year_mismatch', res.body.slice(0, 220));
  check('при несовпадении года в БД не писали', calls.length === 0, 'inserts=' + calls.length);

  // 5. Битый файл → 400, а не 500
  res = await post(Buffer.from('это не xlsx вообще'), '/balances/import?year=2027', 'junk.xlsx');
  body = JSON.parse(res.body);
  check('битый файл → 400 bad_xlsx', res.statusCode === 400 && body.error === 'bad_xlsx', res.body.slice(0, 200));

  // 6. Дубль ФИО применяется один раз
  calls.length = 0;
  res = await post(await buildFile({
    rows: [
      { fio: 'Путков Дмитрий Вадимович', carry: 5, norm: 28 },
      { fio: 'Путков Дмитрий Вадимович', carry: 9, norm: 28 },
    ],
  }));
  body = JSON.parse(res.body);
  check('дубль ФИО: применён один раз, второй в dupes',
    body.saved === 1 && (body.dupes || []).length === 1 && calls.length === 1,
    'saved=' + body.saved + ' dupes=' + (body.dupes || []).length + ' inserts=' + calls.length);

  // 7. Чужой лист — по-прежнему отказ
  calls.length = 0;
  res = await post(await buildFile({ sheetName: 'Лист1', rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 1, norm: 28 }] }));
  body = JSON.parse(res.body);
  check('нет листа «Отпуска» → 400 no_sheet', res.statusCode === 400 && body.error === 'no_sheet', res.body.slice(0, 200));

  await app.close();
  console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
