'use strict';
/**
 * Аудит: не показывает ли Пульс мусор. READ-ONLY.
 */
const path = require('path');
const Fastify = require('fastify');
const { Pool } = require('pg');

(async () => {
  const pool = new Pool({ user: 'asgard', password: '123456789', database: 'asgard_crm_test', host: '127.0.0.1', port: 5432, max: 3 });
  const f = Fastify({ logger: false });
  f.decorate('db', pool);
  f.decorate('authenticate', async () => {});
  f.decorate('requireRoles', () => async () => {});
  f.decorateRequest('user', null);
  f.addHook('onRequest', async (r) => { r.user = { id: 1, role: 'ADMIN' }; });
  await f.register(require(path.join(__dirname, '..', '..', 'src/routes/director-analytics')), { prefix: '/api/director-analytics' });
  await f.ready();
  const get = async (u) => JSON.parse((await f.inject({ method: 'GET', url: u })).payload);

  const problems = [];
  for (const period of ['month', 'half_year', 'year', 'all']) {
    const o = await get('/api/director-analytics/overview?period=' + period);
    const tA = o.tenders.attention || [];
    const aA = o.applications.attention || [];

    // 1. Никаких закрытых статусов
    const closed = ['подались', 'выиграли', 'проиграли', 'отмена'];
    const badStatus = tA.filter((x) => closed.includes(x.status));
    if (badStatus.length) problems.push(`${period}: ${badStatus.length} закрытых в attention`);

    // 2. Всё имеет причину
    const noKind = tA.filter((x) => !x.attention_kind);
    if (noKind.length) problems.push(`${period}: ${noKind.length} без attention_kind`);

    // 3. Срок не абсурдно старый
    const ancient = tA.filter((x) => {
      const dl = x.analysis_deadline || x.deadline;
      if (!dl) return false;
      return (Date.now() - new Date(dl).getTime()) > 365 * 86400000;
    });
    if (ancient.length) problems.push(`${period}: ${ancient.length} старше года`);

    // 4. Нет записей без названия
    const noTitle = tA.filter((x) => !x.title && !x.customer_name);
    if (noTitle.length) problems.push(`${period}: ${noTitle.length} без названия`);

    // 5. Заявки: только рабочие колонки
    const badApp = aA.filter((x) => ['win', 'lose', 'done', 'trash', 'sent'].includes(x.status));
    if (badApp.length) problems.push(`${period}: ${badApp.length} закрытых заявок в attention`);

    // 6. Итоговые суммы не отрицательные и не NaN
    for (const [k, v] of Object.entries(o.tenders)) {
      if (typeof v === 'number' && (!Number.isFinite(v) || v < 0)) problems.push(`${period}: tenders.${k}=${v}`);
    }
    for (const [k, v] of Object.entries(o.works)) {
      if (typeof v === 'number' && !Number.isFinite(v)) problems.push(`${period}: works.${k}=${v}`);
    }
    // 7. attention_count >= длины среза
    if (o.tenders.attention_count < tA.length) problems.push(`${period}: count<rows`);
  }

  // 8. Сотрудники: нет ли мусорных имён
  const th = await get('/api/director-analytics/team-hours?period=month&date=2026-10-15');
  const junkPeople = (th.people || []).filter((p) => /test|тест|BOT|CERT/i.test(p.name || ''));
  if (junkPeople.length) problems.push(`team: ${junkPeople.length} тестовых аккаунтов в списке`);

  // 9. Нет людей с отрицательной нормой или часами
  const badHours = (th.people || []).filter((p) => (p.norm_minutes || 0) < 0 || (p.worked_minutes || 0) < 0);
  if (badHours.length) problems.push(`team: ${badHours.length} с отрицательными часами`);

  // 10. Проценты в разумных пределах
  const weird = (th.people || []).filter((p) => p.ratio_pct != null && (p.ratio_pct > 400 || p.ratio_pct < 0));
  if (weird.length) problems.push(`team: ${weird.length} с ratio вне 0..400`);

  console.log('=== АУДИТ МУСОРА ===');
  console.log(problems.length ? problems.join('\n') : 'чисто: лишнего не найдено');
  console.log('\nattention по периодам:');
  for (const p of ['month', 'half_year', 'year', 'all']) {
    const o = await get('/api/director-analytics/overview?period=' + p);
    console.log(` ${p}: rows=${o.tenders.attention.length} count=${o.tenders.attention_count} total=${o.tenders.total}`);
  }
  console.log('\nлюди в графике:', (th.people || []).length, '| с нормой:', (th.people || []).filter((p) => p.norm_minutes > 0).length);
  console.log('имена:', (th.people || []).slice(0, 6).map((p) => p.name).join(', '));

  await f.close();
  await pool.end();
  if (problems.length) process.exit(1);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
