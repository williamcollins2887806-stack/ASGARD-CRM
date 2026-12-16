'use strict';
/**
 * Проверка трёх новых роутов очереди TenderGuru (V466).
 * Поднимаем настоящий fastify с настоящим модулем роутов и МОКОМ db.
 * Цель: доказать, что маршруты зарегистрированы, параметры читаются,
 * ответы соответствуют контракту фронта (registry_api.js).
 */
const assert = require('assert');
const Fastify = require('fastify');

const ROLES = ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

function buildApp(db, calls) {
  const app = Fastify({ logger: false });
  app.decorate('db', db);
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async () => {});
  // tenders-registry ожидает у request.user роль
  app.addHook('onRequest', async (req) => { req.user = { id: 3474, role: 'PM' }; });
  app.register(require('../src/routes/tenders-registry'), { prefix: '/api/tenders' });
  return app;
}

(async () => {
  const calls = [];
  const rows = [{
    id: 7, tender_id: 2145, match_candidates: [{ id: 'c1', supplier_name: 'ООО Ромашка', price: 1500000 }],
    notes: null, created_at: '2026-11-10T10:00:00Z',
    tender_title: 'Тендер на ремонт', customer_name: 'Заказчик', registry_status: 'пропустили'
  }];

  const db = {
    async query(sql, params) {
      calls.push({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 120), params });
      if (/FROM tender_outcome_match_queue q/.test(sql)) return { rows };
      return { rows: [] };
    }
  };

  const app = buildApp(db, calls);
  await app.ready();

  // 1) GET — список очереди
  const got = await app.inject({ method: 'GET', url: '/api/tenders/registry/outcome-match-queue' });
  assert.strictEqual(got.statusCode, 200, 'GET должен вернуть 200, получено ' + got.statusCode);
  const body = got.json();
  assert.ok(Array.isArray(body.items), 'items должен быть массивом');
  assert.strictEqual(body.items.length, 1, 'ожидали 1 элемент очереди');
  assert.strictEqual(body.items[0].tender_id, 2145);
  assert.ok(calls[0].params[0] === 50, 'LIMIT должен передаваться параметром, получено ' + calls[0].params[0]);
  console.log('PASS 1/4  GET /registry/outcome-match-queue → 200, items=1, LIMIT=$1');

  // 2) GET с limit — параметр уважается и зажимается
  await app.inject({ method: 'GET', url: '/api/tenders/registry/outcome-match-queue?limit=5' });
  assert.strictEqual(calls[calls.length - 1].params[0], 5, 'limit=5 должен дойти до SQL');
  console.log('PASS 2/4  limit=5 доходит до SQL параметром');

  // 3) POST accept — вызывает сервис и возвращает его результат
  const svc = require('../src/services/tender-outcome-enrich');
  const origResolve = svc.resolveOutcomeMatchQueue;
  let resolved = null;
  svc.resolveOutcomeMatchQueue = async (d, id, uid, opts) => {
    resolved = { id, uid, opts };
    return { ok: true, matched: true, tender_id: 2145 };
  };
  // перезагружаем модуль роутов, чтобы подхватил подмену (require кеширован — зовём напрямую)
  const acc = await app.inject({
    method: 'POST', url: '/api/tenders/registry/outcome-match-queue/7/accept',
    payload: { candidate_id: 'c1' }
  });
  assert.strictEqual(acc.statusCode, 200, 'accept должен вернуть 200, получено ' + acc.statusCode);
  assert.ok(resolved, 'сервис resolveOutcomeMatchQueue должен быть вызван');
  assert.deepStrictEqual(resolved.opts, { accept: true, candidateId: 'c1' });
  assert.strictEqual(resolved.uid, 3474, 'user id из токена должен дойти до сервиса');
  console.log('PASS 3/4  POST .../accept → сервис вызван с accept:true, candidateId, userId');

  // 4) POST reject
  resolved = null;
  const rej = await app.inject({ method: 'POST', url: '/api/tenders/registry/outcome-match-queue/7/reject' });
  assert.strictEqual(rej.statusCode, 200, 'reject должен вернуть 200, получено ' + rej.statusCode);
  assert.deepStrictEqual(resolved.opts, { accept: false });
  console.log('PASS 4/4  POST .../reject → сервис вызван с accept:false');

  svc.resolveOutcomeMatchQueue = origResolve;
  await app.close();
  console.log('\nVERIFIED: 4/4 проверки пройдены');
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
