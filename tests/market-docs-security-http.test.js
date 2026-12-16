/**
 * HTTP-проверка на КЛОНЕ (реальные роуты Fastify, как в market-docs-http-clone.test.js).
 * Закрывает то, что нашёл верификатор 13.12.2026:
 *  1) загрузка .html/.js отклоняется, файл на диск не попадает;
 *  2) market_card_key с «..» отклоняется — запись в веб-корень невозможна;
 *  3) файл за пределами uploads (uploads-evil) не отдаётся;
 *  4) отдача отдаёт nosniff и не-исполняемый Content-Type;
 *  5) вкладка «Документы» по equipment_id отдаёт столько же, сколько документов у группы.
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

const SECRET = 'clone-sec-test';
const ROOT = path.join(__dirname, '..');
const UPLOADS = path.join(ROOT, 'uploads', 'equipment-passports', '_sec');
const EVIL = path.join(ROOT, 'uploads-evil');

let pass = 0; let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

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
  await fastify.register(require(path.join(ROOT, 'src', 'routes', 'warehouse-market.js')), { prefix: '/api/warehouse/market' });
  await fastify.ready();

  const token = fastify.jwt.sign({ id: 1, role: 'ADMIN', login: 'sec' });
  const auth = { authorization: 'Bearer ' + token };

  const { rows: keyRows } = await db.query('SELECT key FROM market_card_archetypes ORDER BY key LIMIT 1');
  const key = keyRows[0] ? keyRows[0].key : null;

  // ── 1. загрузка исполняемых файлов ─────────────────────────────────────
  async function upload(fields, fileName, content, mime) {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) fd.append(k, String(v));
    fd.append('file', new Blob([content], { type: mime }), fileName);
    return fastify.inject({ method: 'POST', url: '/api/warehouse/market/passports', headers: auth, payload: fd });
  }

  const html = await upload({ market_card_key: key || 'sec_key' }, 'evil.html', '<script>alert(1)</script>', 'text/html');
  ok(html.statusCode === 400, 'загрузка .html отклонена', 'status=' + html.statusCode);

  const js = await upload({ market_card_key: key || 'sec_key' }, 'evil.js', 'alert(1)', 'application/javascript');
  ok(js.statusCode === 400, 'загрузка .js отклонена', 'status=' + js.statusCode);

  const svg = await upload({ market_card_key: key || 'sec_key' }, 'evil.svg', '<svg onload="alert(1)"/>', 'image/svg+xml');
  ok(svg.statusCode === 400, 'загрузка .svg отклонена', 'status=' + svg.statusCode);

  const trav = await upload({ market_card_key: '../../public/assets/js' }, 'x.pdf', '%PDF-1.4', 'application/pdf');
  ok(trav.statusCode === 400, 'market_card_key с «..» отклонён', 'status=' + trav.statusCode);

  const assetsDir = path.join(ROOT, 'public', 'assets', 'js');
  const leaked = fs.existsSync(assetsDir)
    ? fs.readdirSync(assetsDir).filter((f) => /^\d{13}_[0-9a-f]{16}\./.test(f))
    : [];
  ok(leaked.length === 0, 'в public/assets/js не появилось загруженных файлов', leaked.join(', ') || 'пусто');

  // ── 2. чтение за пределами uploads ─────────────────────────────────────
  let baitId = null;
  try {
    fs.mkdirSync(EVIL, { recursive: true });
    fs.writeFileSync(path.join(EVIL, 'secret.txt'), 'SECRET-OUTSIDE-UPLOADS');
    const r = await db.query(
      `INSERT INTO market_passports (market_card_key, file_path, file_name, mime_type, file_size, doc_kind)
       VALUES ($1, '../uploads-evil/secret.txt', 'secret.txt', 'text/plain', 25, 'other') RETURNING id`,
      [key]
    );
    baitId = r.rows[0].id;
  } catch (e) { console.log('   (приманку создать не удалось: ' + e.message + ')'); }

  if (baitId) {
    const res = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${baitId}/file?token=${encodeURIComponent(token)}` });
    ok(res.statusCode === 400 || !String(res.body).includes('SECRET-OUTSIDE-UPLOADS'),
      'файл за пределами uploads не отдаётся', 'status=' + res.statusCode);
    await db.query('DELETE FROM market_passports WHERE id=$1', [baitId]);
  }
  fs.rmSync(EVIL, { recursive: true, force: true });

  // ── 3. заголовки отдачи нормального файла ──────────────────────────────
  fs.mkdirSync(UPLOADS, { recursive: true });
  const probe = path.join(UPLOADS, 'probe.pdf');
  fs.writeFileSync(probe, '%PDF-1.4\n% probe\n');
  const ins = await db.query(
    `INSERT INTO market_passports (market_card_key, passport_number, passport_info, file_path, file_name, mime_type, file_size, doc_kind)
     VALUES ($1, 'SEC-1', 'Проверка заголовков', 'equipment-passports/_sec/probe.pdf', 'probe.pdf', 'application/pdf', $2, 'passport') RETURNING id`,
    [key, fs.statSync(probe).size]
  );
  const probeId = ins.rows[0].id;
  const dl = await fastify.inject({ method: 'GET', url: `/api/warehouse/market/passports/${probeId}/file?inline=1&token=${encodeURIComponent(token)}` });
  const ct = String(dl.headers['content-type'] || '');
  ok(dl.statusCode === 200, 'файл отдаётся', 'status=' + dl.statusCode);
  ok(!/text\/html|svg|javascript/.test(ct), 'Content-Type не исполняемый', ct);
  ok(String(dl.headers['x-content-type-options'] || '') === 'nosniff', 'есть X-Content-Type-Options: nosniff');
  ok(/inline/.test(String(dl.headers['content-disposition'] || '')), 'предпросмотр = inline',
    dl.headers['content-disposition'] || '-');
  await db.query('DELETE FROM market_passports WHERE id=$1', [probeId]);
  fs.rmSync(UPLOADS, { recursive: true, force: true });

  // ── 4. вкладка == счётчик (группа единиц) ──────────────────────────────
  const { rows: groups } = await db.query(`
    SELECT ARRAY_AGG(e.id ORDER BY e.id) AS ids, MIN(e.name) AS nm, COUNT(*)::int AS n
    FROM equipment e
    GROUP BY lower(btrim(e.name)), lower(btrim(COALESCE(e.brand,''))),
             lower(btrim(COALESCE(e.model,''))), COALESCE(e.market_card_key,'')
    HAVING COUNT(*) > 1
    LIMIT 40`);
  let checked = 0; let mismatch = 0;
  for (const g of groups) {
    const rep = g.ids[0];
    const { rows: cnt } = await db.query(
      `SELECT COUNT(DISTINCT mp.id)::int AS c FROM market_passports mp
       WHERE mp.equipment_id = ANY($1::int[])`, [g.ids]);
    const res = await fastify.inject({
      method: 'GET',
      url: `/api/warehouse/market/passports?equipment_id=${rep}&token=${encodeURIComponent(token)}`,
      headers: auth,
    });
    const items = (JSON.parse(res.body || '{}').items) || [];
    checked += 1;
    if (items.length !== cnt[0].c) {
      mismatch += 1;
      if (mismatch <= 3) console.log(`   группа «${g.nm}» (${g.n} ед.): вкладка=${items.length}, в БД=${cnt[0].c}`);
    }
  }
  ok(checked > 0 && mismatch === 0,
    'вкладка по equipment_id отдаёт всю группу (счётчик == вкладка)',
    checked + ' групп, расхождений ' + mismatch);

  await fastify.close();
  await db.end();
  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error('ОШИБКА:', e); process.exit(1); });
