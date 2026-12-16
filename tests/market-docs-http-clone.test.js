/**
 * HTTP-уровень: реальные роуты на локальном клоне базы (asgard_crm_clone).
 * 1) /search с has_passports=yes|no и сочетанием с q;
 * 2) /passports/:id/file — 401 без токена, файл по ?token= (скачивание и inline).
 * Для проверки отдачи файла создаётся временная запись в КЛОНЕ и файл в uploads/,
 * затем оба удаляются.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const SECRET = 'clone-http-test';
const UPLOADS = path.join(__dirname, '..', 'uploads', 'equipment-passports', '_verify');
const FILE = path.join(UPLOADS, 'probe.txt');
const CONTENT = 'ПАСПОРТ-ПРОВЕРКА контент 12345';

(async () => {
  const db = new Client({ host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' });
  await db.connect();

  const fastify = require('fastify')({ logger: false });
  fastify.decorate('db', db);
  await fastify.register(require('@fastify/jwt'), { secret: SECRET });
  await fastify.register(require('@fastify/multipart'), { limits: { fileSize: 64 * 1024 * 1024 } });
  fastify.decorate('authenticate', async function (request, reply) {
    try {
      if (!request.headers.authorization && request.query && request.query.token) {
        request.headers.authorization = 'Bearer ' + request.query.token;
      }
      await request.jwtVerify();
    } catch (err) {
      return reply.code(401).send({ error: 'Требуется авторизация' });
    }
  });
  fastify.decorate('requireRoles', () => async () => {});
  fastify.decorate('requirePermission', () => async () => {});
  await fastify.register(require(path.join(__dirname, '..', 'src', 'routes', 'warehouse-market.js')), { prefix: '/api/warehouse/market' });
  await fastify.ready();

  const token = fastify.jwt.sign({ id: 1, role: 'ADMIN', login: 'verify' });
  const auth = { authorization: 'Bearer ' + token };
  const results = [];
  const push = (name, ok, evidence) => results.push({ name, ok, evidence });

  // --- поиск ---
  for (const mode of ['all', 'yes', 'no']) {
    const r = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/search?limit=30&has_passports=${mode}`, headers: auth });
    const items = (r.json().items) || [];
    const withDocs = items.filter((x) => Number(x.passport_count) > 0).length;
    const ok = r.statusCode === 200 && items.length > 0 &&
      (mode === 'yes' ? withDocs === items.length : mode === 'no' ? withDocs === 0 : true);
    push(`/search has_passports=${mode}`, ok, `status=${r.statusCode}, позиций=${items.length}, с документами=${withDocs}`);
  }

  for (const term of ['насос', 'перчат', 'каска', 'лобзик']) {
    const r = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/search?limit=30&has_passports=yes&q=${encodeURIComponent(term)}`, headers: auth });
    const items = (r.json().items) || [];
    const withDocs = items.filter((x) => Number(x.passport_count) > 0).length;
    push(`/search q=${term} + документы`, r.statusCode === 200 && items.length > 0 && withDocs === items.length,
      `позиций=${items.length}, с документами=${withDocs}`);
  }

  // --- файл ---
  // market_card_key имеет внешний ключ на архетипы: берём существующий ключ.
  const keyRow = await db.query('SELECT key FROM market_card_archetypes ORDER BY key LIMIT 1');
  const key = keyRow.rows[0] ? keyRow.rows[0].key : null;
  if (!key) { console.log('В клоне нет архетипов — проверку файла пропускаю'); }
  fs.mkdirSync(UPLOADS, { recursive: true });
  fs.writeFileSync(FILE, CONTENT, 'utf8');
  const rel = 'equipment-passports/_verify/probe.txt';
  const ins = key ? await db.query(
    `INSERT INTO market_passports (market_card_key, passport_number, passport_info, file_path, file_name, mime_type, file_size, doc_kind)
     VALUES ($3, 'VERIFY-1', 'Проверочный документ', $1, 'probe.txt', 'text/plain', $2, 'passport') RETURNING id`,
    [rel, Buffer.byteLength(CONTENT), key]
  ) : { rows: [{ id: null }] };
  const id = ins.rows[0].id;
  if (!id) { console.log('— файл не проверен (нет ключа архетипа)'); }
  try {
    if (id) {
    const plain = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${id}/file` });
    push('файл без токена → 401', plain.statusCode === 401, `status=${plain.statusCode}`);

    const dl = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${id}/file?token=${encodeURIComponent(token)}` });
    const dlBody = dl.rawPayload.toString('utf8');
    push('скачивание по ?token= → файл', dl.statusCode === 200 && dlBody === CONTENT,
      `status=${dl.statusCode}, совпало=${dlBody === CONTENT}, disposition=${dl.headers['content-disposition'] || '-'}`);

    const pv = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${id}/file?inline=1&token=${encodeURIComponent(token)}` });
    push('предпросмотр inline по ?token= → файл', pv.statusCode === 200 && pv.rawPayload.toString('utf8') === CONTENT,
      `status=${pv.statusCode}, disposition=${pv.headers['content-disposition'] || '-'}`);

    // список документов по ключу
    const ls = await fastify.inject({ method: 'GET', url: '/api/warehouse/market/passports?market_card_key=' + encodeURIComponent(key), headers: auth });
    const found = (ls.json().items || []).some((x) => Number(x.id) === Number(id));
    push('список документов по ключу содержит запись', ls.statusCode === 200 && found, `status=${ls.statusCode}, найдена=${found}`);
    }
  } finally {
    await db.query('DELETE FROM market_passports WHERE id=$1', [id]);
    try { fs.unlinkSync(FILE); } catch (_) {}
    try { fs.rmdirSync(UPLOADS); } catch (_) {}
  }

  let fail = 0;
  for (const r of results) { if (!r.ok) fail += 1; console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name} — ${r.evidence}`); }
  console.log(`\nИТОГ: ${fail ? 'FAIL ' + fail : 'OK'} (${results.length - fail}/${results.length})`);
  await fastify.close();
  await db.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ОШИБКА:', e); process.exit(1); });
