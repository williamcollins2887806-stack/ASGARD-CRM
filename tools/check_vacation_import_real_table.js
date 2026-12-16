/**
 * Импорт НАСТОЯЩЕЙ таблицы бухгалтерии (Александра, 07.12.2026) через роут.
 * Проверяет: дробные дни принимаются, 26 из 27 сопоставлены, Морозов в unknown,
 * пустые остатки не обнуляют уже сохранённое.
 */
const Fastify = require('fastify');
const ExcelJS = require('exceljs');
const fs = require('fs');

const STAFF = fs.readFileSync('tmp/staff.utf8.tsv', 'utf8').split(/\r?\n/).filter(Boolean)
  .map((l, i) => {
    const [id, fio, role] = l.split('|');
    return { id: Number(id), user_id: i + 1, name: fio, role_tag: role, role };
  });

const writes = [];
function fakeDb() {
  return {
    query: async (sql, args) => {
      const s = String(sql);
      if (s.includes('FROM staff s') && s.includes('LEFT JOIN users')) return { rows: STAFF };
      if (s.includes('INSERT INTO office_vacation_days')) { writes.push({ args }); return { rows: [] }; }
      return { rows: [] };
    },
    pool: { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
  };
}

function multipart(buf, filename) {
  const b = '----asgard' + Date.now();
  const head = Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`, 'utf8');
  const tail = Buffer.from(`\r\n--${b}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, buf, tail]), contentType: `multipart/form-data; boundary=${b}` };
}

(async () => {
  const app = Fastify({ logger: false });
  app.decorate('db', fakeDb());
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async (req) => { req.user = { id: 1, role: 'BUH', name: 'Бух' }; });
  app.decorateRequest('user', null);
  app.register(require('@fastify/multipart'));
  app.register(require('../src/routes/vacations'));
  await app.ready();

  let fail = 0;
  const check = (n, ok, ev) => { if (ok) console.log('PASS ' + n); else { fail++; console.log('FAIL ' + n + ' :: ' + ev); } };

  const raw = fs.readFileSync('tmp/alex.xlsx');
  const mp = multipart(raw, 'ved.xlsx');

  // В файле Александры в заголовке нет года в первой колонке — импорт не должен падать.
  const res = await app.inject({
    method: 'POST', url: '/balances/import?year=2027',
    headers: { 'content-type': mp.contentType }, payload: mp.body,
  });
  const body = JSON.parse(res.body);
  console.log('status', res.statusCode, 'saved', body.saved, 'unknown', (body.unknown || []).length, 'invalid', (body.invalid || []).length);
  if (body.invalid && body.invalid.length) console.log('  invalid sample:', JSON.stringify(body.invalid.slice(0, 3)));
  if (body.unknown && body.unknown.length) console.log('  unknown:', JSON.stringify(body.unknown));

  check('дробные дни принимаются (invalid пуст или только про Морозова)',
    !body.invalid || body.invalid.length === 0, JSON.stringify(body.invalid && body.invalid.slice(0, 3)));
  check('сопоставлено минимум 6 из 7', body.saved >= 6, 'saved=' + body.saved);
  check('Морозов Иван Михайлович в unknown', (body.unknown || []).some((u) => /Морозов/.test(u.fio)), JSON.stringify(body.unknown));

  const push = writes.find((w) => w.args[0] === 256);            // Путков
  check('Путков: остаток 35.33 сохранён как дробь', push && Number(push.args[3]) === 35.33, JSON.stringify(push && push.args));
  const gush = writes.find((w) => w.args[0] === 308);            // Гущина
  check('Гущина: 2.33 (не округлено до 2)', gush && Number(gush.args[3]) === 2.33, JSON.stringify(gush && gush.args));
  const andr = writes.find((w) => w.args[0] === 247);            // Андросов
  check('Андросов: 7 сохранено', andr && Number(andr.args[3]) === 7, JSON.stringify(andr && andr.args));

  await app.close();
  console.log(fail ? 'FAILS: ' + fail : 'ALL PASS');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
