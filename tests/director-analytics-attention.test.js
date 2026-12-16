'use strict';
/**
 * Проверка «Внимание заявок» в обзоре директора.
 * Дефект: aP5.params === undefined → Postgres 42P02 «there is no parameter $1»,
 * ошибка глушилась .catch(), блок всегда пустой (21 падение за 72 ч).
 * Здесь ловим регресс по-настоящему: мок db.query возвращает ошибку, если
 * параметров нет, — как это делает драйвер pg.
 */
const assert = require('assert');
const Fastify = require('fastify');

const queries = [];

const db = {
  async query(sql, params) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    const placeholders = [...s.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
    const maxIdx = placeholders.length ? Math.max(...placeholders) : 0;
    const supplied = Array.isArray(params) ? params.length : 0;
    // Ровно поведение Postgres: плейсхолдер есть, параметра нет
    if (maxIdx > supplied) {
      const err = new Error('there is no parameter $' + (supplied + 1));
      err.code = '42P02';
      throw err;
    }
    queries.push({ sql: s, supplied, maxIdx });

    // «Внимание заявок» — возвращаем 1 строку, чтобы проверить, что блок не пуст
    if (/FROM v_unified_kanban_cards c/.test(s) && /ORDER BY COALESCE\(pt\.work_deadline/.test(s)) {
      return { rows: [{ card_id: 1, entity_id: 10, entity_kind: 'pre_tender', status: 'new', customer_name: 'Тест', title: 'Заявка', deadline: '2026-11-14', estimated_sum: 1000, ai_color: null }] };
    }
    // Агрегаты тендеров: отдаём полный набор полей, которые читает код
    if (/COUNT\(\*\)::int AS total/.test(s)) {
      return { rows: [{
        total: 100, open_count: 10, won: 5, lost: 2, overdue_count: 1, sum: 1000000,
        nearest_deadline: null, attention_count: 3, director_pending: 1,
        in_work_sum: 500000, won_sum: 250000, lost_sum: 100000
      }] };
    }
    // Канбан-статусы (любая выборка с GROUP BY ... status)
    if (/GROUP BY .*status/.test(s) || /GROUP BY c\.v3_column/.test(s)) {
      return { rows: [{ status: 'new', count: 4, sum: 1000, nearest_deadline: null }, { status: 'sent', count: 9, sum: 2000 }] };
    }
    return { rows: [] };
  }
};

(async () => {
  const app = Fastify({ logger: false });
  app.decorate('db', db);
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async () => {});
  app.addHook('onRequest', async (req) => { req.user = { id: 1, role: 'DIRECTOR_GEN' }; });
  app.register(require('../src/routes/director-analytics'), { prefix: '/api/director-analytics' });
  await app.ready();

  const r = await app.inject({ method: 'GET', url: '/api/director-analytics/overview?period=month' });
  assert.strictEqual(r.statusCode, 200, 'overview должен вернуть 200, получено ' + r.statusCode + ' ' + r.body.slice(0, 300));

  const body = r.json();
  const apps = body.applications || body.apps || null;
  assert.ok(apps, 'в ответе нет блока заявок: ' + Object.keys(body).join(', '));

  // Главное: запрос «Внимание заявок» реально выполнился с 2 параметрами.
  // Признак — выборка карточек с обеими таблицами заявок и LIMIT 20.
  const attn = queries.find((q) =>
    /FROM v_unified_kanban_cards c/.test(q.sql) &&
    /inbox_applications ia/.test(q.sql) &&
    /card_id/.test(q.sql)
  );
  if (!attn) {
    console.error('до БД дошли запросы:');
    queries.forEach((q, i) => console.error('  ' + (i + 1) + '. (' + q.supplied + ' пар.) ' + q.sql));
  }
  assert.ok(attn, 'запрос «Внимание заявок» не дошёл до БД — значит он упал раньше');
  assert.strictEqual(attn.maxIdx, 2, 'в SQL два плейсхолдера ($1, $2), получено ' + attn.maxIdx);
  assert.strictEqual(attn.supplied, 2, 'должно быть передано 2 параметра, получено ' + attn.supplied);
  console.log('PASS 1/3  overview → 200, запрос «Внимание заявок» выполнен без 42P02');

  const attnList = apps.attention || apps.attention_items || apps.attentionList || [];
  assert.ok(Array.isArray(attnList), 'attention должен быть массивом');
  assert.ok(attnList.length >= 1, 'блок «Внимание заявок» пуст — данные не доехали до ответа');
  console.log('PASS 2/3  блок «Внимание заявок» не пуст (' + attnList.length + ' стр.)');

  // Контроль: до фикса параметров было 0
  assert.notStrictEqual(attn.supplied, 0, 'контроль: 0 параметров — это исходный дефект');
  console.log('PASS 3/3  параметры не потеряны (0 было бы дефектом)');

  await app.close();
  console.log('\nVERIFIED: 3/3');
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e.message); process.exit(1); });
