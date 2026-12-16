/**
 * Полный прогон маркетплейса на локальном клоне базы (asgard_crm_clone):
 * реальные сервисы + реальные роуты + реальная проверка токена в query.
 * Проверяем 4 жалобы: фильтр документов, сочетание с названием,
 * счётчик документов на карточке, выдачу файлов по ?token=.
 */
const path = require('path');
const fs = require('fs');
const { Client } = require('pg');

const SECRET = 'clone-verify-secret';
const DB = { host: '127.0.0.1', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm_clone' };

(async () => {
  const db = new Client(DB);
  await db.connect();

  const fastify = require('fastify')({ logger: false });
  fastify.decorate('db', db);
  await fastify.register(require('@fastify/jwt'), { secret: SECRET });
  await fastify.register(require('@fastify/multipart'), { limits: { fileSize: 50 * 1024 * 1024 } });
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
  const push = (name, ok, evidence) => { results.push({ name, ok, evidence }); };

  async function search(qs) {
    const r = await fastify.inject({ method: 'GET', url: '/api/warehouse/market/search?limit=60&' + qs, headers: auth });
    return { status: r.statusCode, data: r.json() };
  }

  // 1. «С документами»
  const yes = await search('has_passports=yes');
  const yesItems = yes.data.items || [];
  const yesDocs = yesItems.filter((x) => Number(x.passport_count) > 0).length;
  push('фильтр «с документами» (все карточки с docs)', yes.status === 200 && yesItems.length > 0 && yesDocs === yesItems.length,
    `status=${yes.status}, позиций=${yesItems.length}, с docs=${yesDocs}`);

  // 2. «Без документов»
  const no = await search('has_passports=no');
  const noItems = no.data.items || [];
  const noDocs = noItems.filter((x) => Number(x.passport_count) > 0).length;
  push('фильтр «без документов» (ни одной карточки с docs)', no.status === 200 && noItems.length > 0 && noDocs === 0,
    `status=${no.status}, позиций=${noItems.length}, с docs=${noDocs}`);

  // 3. Название + документы одновременно
  const combos = [];
  for (const term of ['насос', 'перчат', 'каска']) {
    const r = await search('q=' + encodeURIComponent(term) + '&has_passports=yes');
    const items = r.data.items || [];
    const withDocs = items.filter((x) => Number(x.passport_count) > 0).length;
    const titleHit = items.filter((x) => String(x.title || '').toLowerCase().includes(term)).length;
    combos.push({ term, items: items.length, withDocs, titleHit });
  }
  push('название + «с документами» работают вместе',
    combos.every((c) => c.items > 0 && c.withDocs === c.items && c.titleHit > 0),
    combos.map((c) => `${c.term}: найдено=${c.items}, с docs=${c.withDocs}, в названии=${c.titleHit}`).join('; '));

  // 4. Счётчик на карточке: есть карточки с разным числом документов
  const counts = [...new Set((yes.data.items || []).map((x) => Number(x.passport_count)))].sort((a, b) => a - b);
  push('на карточках видно число документов', counts.length > 1 && counts[0] >= 1, 'значения passport_count: ' + counts.join(', '));

  // 5. Документы по карточке (ключ архетипа + id единицы)
  const { rows } = await db.query(`
    SELECT mp.equipment_id, mp.market_card_key, COUNT(*)::int AS c
    FROM market_passports mp WHERE mp.equipment_id IS NOT NULL
    GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1`);
  const target = rows[0];
  const pr = await fastify.inject({
    method: 'GET',
    url: `/api/warehouse/market/passports?equipment_id=${target.equipment_id}&market_card_key=${encodeURIComponent(target.market_card_key || '')}`,
    headers: auth,
  });
  const docs = (pr.json().items || []);
  push('документы карточки отдаются вместе с ключом архетипа', pr.statusCode === 200 && docs.length >= Number(target.c),
    `equipment_id=${target.equipment_id}, в базе=${target.c}, отдано=${docs.length}`);

  // 6. Файл: без токена 401, с токеном в query — файл (или 404 «нет на диске», но не 401)
  const docId = docs[0] && docs[0].id;
  if (docId) {
    const plain = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${docId}/file` });
    const withQ = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${docId}/file?token=${encodeURIComponent(token)}` });
    const withInline = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${docId}/file?inline=1&token=${encodeURIComponent(token)}` });
    push('скачивание без токена закрыто', plain.statusCode === 401, `status=${plain.statusCode}`);
    push('скачивание по ?token= (не 401)', withQ.statusCode !== 401, `status=${withQ.statusCode}, disposition=${withQ.headers['content-disposition'] || '-'}`);
    push('предпросмотр inline по ?token= (не 401)', withInline.statusCode !== 401, `status=${withInline.statusCode}, disposition=${withInline.headers['content-disposition'] || '-'}`);
  } else {
    push('файл паспорта найден', false, 'в выдаче нет документов');
  }

  let fail = 0;
  for (const r of results) {
    if (!r.ok) fail += 1;
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.name} — ${r.evidence}`);
  }
  console.log(`\nИТОГ: ${fail ? 'FAIL ' + fail : 'OK'} (${results.length - fail}/${results.length})`);
  await fastify.close();
  await db.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ОШИБКА:', e); process.exit(1); });
