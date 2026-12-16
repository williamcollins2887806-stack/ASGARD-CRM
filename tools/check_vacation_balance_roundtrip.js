/**
 * Круг «vedomost → import» через НАСТОЯЩИЕ роуты (fastify.inject).
 * Проверяет ровно дефекты из третьей верификации 07.12.2026:
 *  1) норма 42 переживает круг «скачал бланк → вернул без правок»;
 *  2) пояснение «за 2026 год» над заголовком не даёт ложный 409;
 *  3) «2027 г.» / «_2027» / «2027» без слова «год» — год распознаётся;
 *  4) дробные дни (7.5) не принимаются молча;
 *  5) blank_carry / dupes возвращаются наружу (фронт их покажет).
 * Плюс: перенос прошлого года по-прежнему НЕ обнуляется пустой ячейкой.
 */
const Fastify = require('fastify');
const ExcelJS = require('exceljs');

const STAFF = [
  { id: 1, user_id: 1, name: 'Путков Дмитрий Вадимович', role_tag: 'PM', role: 'PM' },
  { id: 2, user_id: 2, name: 'Тумаева Виктория Анатольевна', role_tag: 'OFFICE_MANAGER', role: 'OFFICE_MANAGER' },
];
// Путков — индивидуальная норма 42, Тумаева — перенос 10.
const BALANCES = [
  { employee_id: 1, available_days: 42, carry_over_days: 10 },
  { employee_id: 2, available_days: 28, carry_over_days: 0 },
];

const writes = [];
function fakeDb() {
  return {
    query: async (sql, args) => {
      const s = String(sql);
      if (s.includes('FROM staff s') && s.includes('LEFT JOIN users')) return { rows: STAFF };
      if (s.includes('FROM office_vacation_days')) return { rows: BALANCES };
      if (s.includes('INSERT INTO office_vacation_days')) { writes.push({ sql: s, args }); return { rows: [] }; }
      return { rows: [] };
    },
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
  };
}

function makeApp() {
  const app = Fastify({ logger: false });
  app.decorate('db', fakeDb());
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async (req) => { req.user = { id: 1, role: 'BUH', name: 'Бух' }; });
  app.decorateRequest('user', null);
  app.register(require('@fastify/multipart'));
  app.register(require('../src/routes/vacations'));
  return app;
}

function multipart(buf, filename) {
  const boundary = '----asgard' + Date.now() + Math.random().toString(16).slice(2);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    'Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n', 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, buf, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Бланк вручную: как Excel после ручной правки (годы/шапка/строки под контролем). */
async function craft({ title, headRow = 3, rows = [], withId = true }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Отпуска');
  ws.getRow(1).getCell(1).value = 'ООО «Асгард-Сервис»';
  ws.getRow(2).getCell(1).value = title;
  const head = ws.getRow(headRow);
  const cols = ['№', 'ФИО', 'Должность', 'Отдел', 'Не отгулено за 2026 (дн.)', 'Норма 2027 (дн.)', 'Примечание'];
  if (withId) cols.push('employee_id');
  cols.forEach((v, i) => { head.getCell(i + 1).value = v; });
  rows.forEach((r, i) => {
    const row = ws.getRow(headRow + 1 + i);
    row.getCell(1).value = i + 1;
    row.getCell(2).value = r.fio;
    row.getCell(3).value = 'Руководитель проектов';
    row.getCell(4).value = 'Руководители проектов';
    if (r.carry !== undefined && r.carry !== null) row.getCell(5).value = r.carry;
    if (r.norm !== undefined && r.norm !== null) row.getCell(6).value = r.norm;
    if (withId && r.id != null) row.getCell(8).value = r.id;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

(async () => {
  const app = makeApp();
  await app.ready();

  let fail = 0;
  const check = (n, ok, ev) => { if (ok) console.log('PASS ' + n); else { fail++; console.log('FAIL ' + n + ' :: ' + ev); } };
  const post = async (buf, url = '/balances/import?year=2027') => {
    const mp = multipart(buf, 'ved.xlsx');
    return app.inject({ method: 'POST', url, headers: { 'content-type': mp.contentType }, payload: mp.body });
  };

  // ── 1. КРУГ: скачали бланк из роута, вернули как есть -> норма 42 уцелела ──
  const dl = await app.inject({ method: 'GET', url: '/balances/xlsx?year=2027' });
  check('GET /balances/xlsx → 200', dl.statusCode === 200, 'status=' + dl.statusCode);
  const wbFile = new ExcelJS.Workbook();
  await wbFile.xlsx.load(dl.rawPayload);
  const wsFile = wbFile.getWorksheet('Отпуска');
  let pRow = null;
  wsFile.eachRow({ includeEmpty: false }, (row, rn) => {
    if (String(row.getCell(2).value || '').includes('Путков')) pRow = { rn, carry: row.getCell(5).value, norm: row.getCell(6).value, id: row.getCell(8).value };
  });
  check('в бланке у Путкова норма = 42 (реальная, не 28)', pRow && Number(pRow.norm) === 42, JSON.stringify(pRow));
  check('в бланке у Путкова «не отгулено» пусто', pRow && (pRow.carry == null || pRow.carry === ''), JSON.stringify(pRow));
  check('в бланке есть скрытый employee_id', pRow && Number(pRow.id) === 1, JSON.stringify(pRow && pRow.id));

  writes.length = 0;
  const back = await post(dl.rawPayload);
  const backBody = JSON.parse(back.body);
  check('возврат бланка без правок → 200', back.statusCode === 200, back.body.slice(0, 200));
  const pw = writes.find((w) => w.args[0] === 1);
  check('норма 42 передана обратно как 42 (НЕ 28)',
    pw && pw.args[2] === 42, JSON.stringify(pw && pw.args));
  check('перенос пустой → null (не обнулит 10)', pw && pw.args[3] === null, JSON.stringify(pw && pw.args));
  check('пустой перенос отмечен в blank_carry', (backBody.blank_carry || []).length >= 1, JSON.stringify(backBody.blank_carry));

  // ── 2. Пояснение «за 2026 год» НАД заголовком не даёт ложный 409 ──
  const wbMix = new ExcelJS.Workbook();
  const wsMix = wbMix.addWorksheet('Отпуска');
  wsMix.getRow(1).getCell(1).value = 'Остаток за 2026 год бухгалтерия переносит вручную';
  wsMix.getRow(2).getCell(1).value = 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год';
  ['№', 'ФИО', 'Должность', 'Отдел', 'Не отгулено за 2026 (дн.)', 'Норма 2027 (дн.)', 'Примечание'].forEach((v, i) => {
    wsMix.getRow(3).getCell(i + 1).value = v;
  });
  wsMix.getRow(4).getCell(2).value = 'Путков Дмитрий Вадимович';
  wsMix.getRow(4).getCell(5).value = 5;
  wsMix.getRow(4).getCell(6).value = 42;
  const mixBuf = Buffer.from(await wbMix.xlsx.writeBuffer());
  writes.length = 0;
  const mixRes = await post(mixBuf);
  check('пояснение «за 2026» выше заголовка не ломает файл 2027',
    mixRes.statusCode === 200, 'status=' + mixRes.statusCode + ' ' + mixRes.body.slice(0, 200));

  // ── 3. Год в разных написаниях распознаётся (при несовпадении — 409) ──
  for (const t of ['ВЕДОМОСТЬ ОСТАТКОВ 2026', 'ВЕДОМОСТЬ_2026', 'Ведомость остатков отпусков за 2026 г.']) {
    const b = await craft({ title: t, rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 1, norm: 28 }] });
    writes.length = 0;
    const r = await post(b);
    const body = JSON.parse(r.body);
    check('год распознан: «' + t + '» → 409',
      r.statusCode === 409 && body.error === 'year_mismatch' && writes.length === 0,
      'status=' + r.statusCode + ' writes=' + writes.length);
  }

  // ── 4. Дробные дни — теперь НОРМА (2,33/мес, остатки 29,67) ──
  writes.length = 0;
  const frac = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 29.67, norm: 28 }],
  }));
  const fracBody = JSON.parse(frac.body);
  check('дробный остаток 29,67 принимается и сохраняется как дробь',
    frac.statusCode === 200 && writes.length === 1 && Number(writes[0].args[3]) === 29.67,
    'status=' + frac.statusCode + ' args=' + JSON.stringify(writes[0] && writes[0].args));

  // Дробную норму тоже держим (индивидуальные 28,5).
  writes.length = 0;
  const fracNorm = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 5, norm: 30.5 }],
  }));
  check('дробная норма 30,5 сохраняется',
    fracNorm.statusCode === 200 && writes.length === 1 && Number(writes[0].args[2]) === 30.5,
    'args=' + JSON.stringify(writes[0] && writes[0].args));

  // ── 5. Дубли: вторая строка в dupes, применена одна ──
  writes.length = 0;
  const dup = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [
      { fio: 'Путков Дмитрий Вадимович', carry: 5, norm: 42 },
      { fio: 'Путков Дмитрий Вадимович', carry: 9, norm: 42 },
    ],
  }));
  const dupBody = JSON.parse(dup.body);
  check('дубль: saved=1, dupes=1', dupBody.saved === 1 && (dupBody.dupes || []).length === 1,
    'saved=' + dupBody.saved + ' dupes=' + (dupBody.dupes || []).length);

  // ── 6. Строки в файле переставлены, но ФИО и id едут вместе → всё верно ──
  writes.length = 0;
  const mixed = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [
      { fio: 'Тумаева Виктория Анатольевна', carry: 3, norm: 28, id: 2 },
      { fio: 'Путков Дмитрий Вадимович', carry: 9, norm: 42, id: 1 },
    ],
  }));
  const mixedBody = JSON.parse(mixed.body);
  const w1 = writes.find((w) => w.args[0] === 1);
  const w2 = writes.find((w) => w.args[0] === 2);
  check('перестановка строк (ФИО+id вместе): Путков получил 9, Тумаева 3',
    w1 && w1.args[3] === 9 && w2 && w2.args[3] === 3,
    JSON.stringify({ saved: mixedBody.saved, invalid: mixedBody.invalid, emp1: w1 && w1.args, emp2: w2 && w2.args }));

  // ── 7. НОВОЕ: нет колонки «не отгулено» → отказ, а не запись стажа ──
  const wbWrong = new ExcelJS.Workbook();
  const wsWrong = wbWrong.addWorksheet('Отпуска');
  wsWrong.getRow(1).getCell(1).value = 'ВЕДОМОСТЬ на 2027 год';
  ['№', 'ФИО', 'Должность', 'Отдел', 'Стаж (лет)', 'Норма 2027 (дн.)', 'Примечание']
    .forEach((v, i) => { wsWrong.getRow(2).getCell(i + 1).value = v; });
  wsWrong.getRow(3).getCell(2).value = 'Путков Дмитрий Вадимович';
  wsWrong.getRow(3).getCell(5).value = 7;       // стаж под видом «не отгулено»
  wsWrong.getRow(3).getCell(6).value = 28;
  writes.length = 0;
  const wrongRes = await post(Buffer.from(await wbWrong.xlsx.writeBuffer()));
  const wrongBody = JSON.parse(wrongRes.body);
  check('нет колонки «не отгулено» → 400 no_column, в БД ничего',
    wrongRes.statusCode === 400 && wrongBody.error === 'no_column' && writes.length === 0,
    'status=' + wrongRes.statusCode + ' error=' + wrongBody.error + ' writes=' + writes.length);

  // ── 8. НОВОЕ: шапка «ФИО (полностью)» распознаётся ──
  const wbParen = new ExcelJS.Workbook();
  const wsParen = wbParen.addWorksheet('Отпуска');
  wsParen.getRow(1).getCell(1).value = 'ВЕДОМОСТЬ на 2027 год';
  ['№', 'ФИО (полностью)', 'Должность', 'Отдел', 'Не отгулено за 2026 (дн.)', 'Норма 2027 (дн.)', 'Примечание']
    .forEach((v, i) => { wsParen.getRow(2).getCell(i + 1).value = v; });
  wsParen.getRow(3).getCell(2).value = 'Путков Дмитрий Вадимович';
  wsParen.getRow(3).getCell(5).value = 4;
  wsParen.getRow(3).getCell(6).value = 42;
  writes.length = 0;
  const parenRes = await post(Buffer.from(await wbParen.xlsx.writeBuffer()));
  check('шапка «ФИО (полностью)» принимается',
    parenRes.statusCode === 200 && writes.length === 1 && writes[0].args[3] === 4,
    'status=' + parenRes.statusCode + ' ' + parenRes.body.slice(0, 160));

  // ── 9. НОВОЕ: норма вне 0..365 не обрезается молча ──
  writes.length = 0;
  const oob = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [{ fio: 'Путков Дмитрий Вадимович', carry: 0, norm: 999 }],
  }));
  const oobBody = JSON.parse(oob.body);
  check('норма 999 → invalid, в БД не пишем',
    oob.statusCode === 400 && (oobBody.invalid || []).length === 1 && writes.length === 0,
    'status=' + oob.statusCode + ' invalid=' + JSON.stringify(oobBody.invalid));

  // ── 10. НОВОЕ (круг 5): сортировка A:G разводит id и ФИО → отказ, а не чужие дни ──
  writes.length = 0;
  const sorted = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [
      // Как после сортировки по ФИО с выделением A:G: ФИО переехало, id — от старой строки.
      { fio: 'Тумаева Виктория Анатольевна', carry: 3, norm: 28, id: 1 },   // id Путкова
      { fio: 'Путков Дмитрий Вадимович', carry: 7, norm: 28, id: 2 },       // id Тумаевой
    ],
  }));
  const sortedBody = JSON.parse(sorted.body);
  check('сортировка A:G: рассинхрон id↔ФИО → invalid, в БД не пишем',
    (sortedBody.invalid || []).length === 2 && writes.length === 0 &&
    /служебный id/.test(JSON.stringify(sortedBody.invalid)),
    'saved=' + sortedBody.saved + ' invalid=' + JSON.stringify(sortedBody.invalid) + ' writes=' + writes.length);

  // ── 11. Опечатка в ФИО, id верный → принимается по id ──
  writes.length = 0;
  const typo = await post(await craft({
    title: 'ВЕДОМОСТЬ ОСТАТКОВ ОТПУСКОВ на 2027 год',
    rows: [{ fio: 'Путков Дмитрий Вадиович', carry: 6, norm: 42, id: 1 }],   // опечатка
  }));
  const typoBody = JSON.parse(typo.body);
  check('опечатка в ФИО лечится служебным id',
    typo.statusCode === 200 && writes.length === 1 && writes[0].args[0] === 1 && writes[0].args[3] === 6,
    'status=' + typo.statusCode + ' ' + JSON.stringify(writes.map((w) => w.args)));

  await app.close();
  console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
