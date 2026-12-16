'use strict';

/**
 * tests/contract-service.runtime.test.js
 *
 * Рантайм-проверка V517 (услуга договора + фильтр по услуге).
 * Заказчик 25.11.2026: «нужно для покупателей поле — что за услуга: чистка,
 * АВО, мойка, сварка… чтобы в реестре включить фильтр все договоры на АВО».
 *
 * Проверяем на фейковой БД (без прода):
 *   1. POST сохраняет service и service_custom;
 *   2. GET /?service=avo отдаёт фильтр в SQL (условие service = $N);
 *   3. карточка отдаёт автора (created_by_name) и услугу;
 *   4. PATCH на «Иное» сохраняет ручной текст;
 *   5. PATCH со списка гасит прежний ручной текст (иначе в колонке останется
 *      старая услуга, которой договор уже не соответствует).
 */

const assert = require('node:assert');
const path = require('node:path');
const Fastify = require('fastify');

const ROOT = path.join(__dirname, '..');
const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, proof: e.message });
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

// ── Фейковая БД: журналирует запросы, отвечает по шаблону SQL ──────────────
function makeDb() {
  const calls = [];
  const db = {
    calls,
    async query(sql, params) {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      const s = String(sql);
      if (/INSERT INTO contracts/i.test(s)) {
        return { rows: [{ id: 777, is_obs: false, service: params[21], service_custom: params[22] }], rowCount: 1 };
      }
      if (/UPDATE contracts SET/i.test(s)) {
        return { rows: [], rowCount: 1 };
      }
      // Список реестра
      if (/FROM contracts ct[\s\S]*LEFT JOIN users cu/i.test(s)) {
        return {
          rows: [{
            id: 501, number: 'АВО-1', type: 'customer', status: 'active',
            counterparty_name: 'ООО Тест', start_date: '2026-11-01',
            service: 'avo', service_custom: null,
            created_at: '2026-11-25T09:55:00Z', updated_at: '2026-11-25T10:00:00Z',
            created_by: 3465, created_by_name: 'Петров Пётр',
            docs_count: 0, docs_amount: 0, letters_count: 0,
          }],
          rowCount: 1,
        };
      }
      if (/FROM subcontract_agreements/i.test(s)) return { rows: [], rowCount: 0 };
      // Карточка
      if (/FROM contracts ct[\s\S]*WHERE ct\.id = \$1/i.test(s)) {
        return {
          rows: [{
            id: 501, number: 'АВО-1', type: 'customer', status: 'active',
            counterparty_name: 'ООО Тест', customer_name: 'ООО Тест',
            customer_inn: '7707083893', amount: 100000,
            start_date: '2026-11-01', service: 'avo', service_custom: null,
            created_at: '2026-11-25T09:55:00Z', updated_at: '2026-11-25T10:00:00Z',
            created_by: 3465, created_by_name: 'Петров Пётр', created_by_login: 'p.petrov',
            file_url: null, file_path: null, has_scan: false,
          }],
          rowCount: 1,
        };
      }
      if (/SELECT id FROM contracts WHERE id=\$1/i.test(s)) {
        return { rows: [{ id: 501 }], rowCount: 1 };
      }
      if (/FROM contracts WHERE id = \$1/i.test(s)) {
        return { rows: [{ id: 501, service: 'other', service_custom: 'Обезжиривание' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return db;
}

function build(db) {
  const app = Fastify({ logger: false });
  app.decorate('db', db);
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async (req) => { req.user = { id: 3465, role: 'ADMIN' }; });
  app.register(require(path.join(ROOT, 'src', 'routes', 'contracts')), { prefix: '/api/contracts' });
  return app;
}

(async () => {
  // ── 1. POST сохраняет услугу ──
  {
    const db = makeDb();
    const app = build(db);
    await app.ready();
    const r = await app.inject({
      method: 'POST', url: '/api/contracts',
      payload: { number: 'АВО-77', counterparty_name: 'ООО Тест', customer_inn: '7707083893', service: 'avo' },
    });
    check('POST договора возвращает 200/ok', () => {
      assert.ok([200, 201].includes(r.statusCode), 'код ' + r.statusCode + ' ' + r.payload.slice(0, 200));
    });
    check('INSERT пишет колонки service и service_custom', () => {
      const ins = db.calls.find((c) => /INSERT INTO contracts/i.test(c.sql));
      assert.ok(ins, 'INSERT не выполнялся');
      assert.ok(/service/i.test(ins.sql) && /service_custom/i.test(ins.sql),
        'в INSERT нет service/service_custom: ' + ins.sql.slice(0, 160));
    });
    await app.close();
  }

  // ── 2. Фильтр по услуге уходит в SQL ──
  {
    const db = makeDb();
    const app = build(db);
    await app.ready();
    const r = await app.inject({ method: 'GET', url: '/api/contracts?service=avo' });
    check('GET ?service=avo → 200', () => {
      assert.strictEqual(r.statusCode, 200, 'код ' + r.statusCode + ' ' + r.payload.slice(0, 200));
    });
    check('фильтр по услуге применяется в SQL (service = $N)', () => {
      const q = db.calls.find((c) => /FROM contracts ct/i.test(c.sql));
      assert.ok(q, 'запрос списка не выполнялся');
      assert.ok(/service = \$/i.test(q.sql), 'в WHERE нет условия по service: ' + q.sql.slice(q.sql.indexOf('WHERE'), q.sql.indexOf('WHERE') + 200));
      assert.ok(q.params.includes('avo'), 'параметр avo не передан: ' + JSON.stringify(q.params));
    });
    await app.close();
  }

  // ── 3. Карточка отдаёт автора и услугу ──
  {
    const db = makeDb();
    const app = build(db);
    await app.ready();
    const r = await app.inject({ method: 'GET', url: '/api/contracts/full?kind=contract&id=501' });
    check('карточка → 200', () => {
      assert.strictEqual(r.statusCode, 200, 'код ' + r.statusCode + ' ' + r.payload.slice(0, 300));
    });
    const body = () => r.json();
    check('карточка содержит created_by_name (кто создал)', () => {
      assert.strictEqual(body().contract.created_by_name, 'Петров Пётр',
        'created_by_name = ' + JSON.stringify(body().contract.created_by_name));
    });
    check('карточка содержит created_at (когда создан)', () => {
      assert.ok(body().contract.created_at, 'created_at пустой');
    });
    check('карточка содержит service', () => {
      assert.strictEqual(body().contract.service, 'avo', 'service = ' + JSON.stringify(body().contract.service));
    });
    await app.close();
  }

  // ── 4/5. PATCH: «Иное» сохраняет текст, список гасит текст ──
  {
    const db = makeDb();
    const app = build(db);
    await app.ready();
    const r1 = await app.inject({
      method: 'PATCH', url: '/api/contracts/501',
      payload: { service: 'other', service_custom: 'Обезжиривание полостей' },
    });
    check('PATCH «Иное» → 200', () => {
      assert.strictEqual(r1.statusCode, 200, 'код ' + r1.statusCode + ' ' + r1.payload.slice(0, 200));
    });
    check('PATCH «Иное» пишет и service, и service_custom', () => {
      const u = db.calls.filter((c) => /UPDATE contracts SET/i.test(c.sql)).pop();
      assert.ok(u, 'UPDATE не выполнялся');
      assert.match(u.sql, /service\s*=\s*\$/, 'нет SET service');
      assert.match(u.sql, /service_custom\s*=\s*\$/, 'нет SET service_custom');
      assert.ok(u.params.includes('other'), 'в параметрах нет other: ' + JSON.stringify(u.params));
    });

    db.calls.length = 0;
    const r2 = await app.inject({
      method: 'PATCH', url: '/api/contracts/501',
      payload: { service: 'avo' },
    });
    check('PATCH выбора из списка → 200', () => {
      assert.strictEqual(r2.statusCode, 200, 'код ' + r2.statusCode);
    });
    check('PATCH списка гасит прежний ручной текст', () => {
      const u = db.calls.find((c) => /UPDATE contracts SET/i.test(c.sql));
      assert.ok(u, 'UPDATE не выполнялся');
      // NULL передаётся параметром ($N), а не литералом — проверяем значение
      // в позиции service_custom, а не текст SQL.
      const m = u.sql.match(/service_custom\s*=\s*\$(\d+)/i);
      assert.ok(m, 'в UPDATE нет SET service_custom: ' + u.sql.slice(0, 200));
      const val = u.params[Number(m[1]) - 1];
      assert.strictEqual(val, null,
        'service_custom не сброшен при выборе услуги из списка: ' + JSON.stringify(val));
    });
    await app.close();
  }

  const failed = results.filter((x) => !x.pass);
  console.log(`\nИТОГ: ${results.length - failed.length}/${results.length} проверок пройдено`);
  if (failed.length) {
    console.log('ПРОВАЛЫ:');
    failed.forEach((f) => console.log('  - ' + f.name + ': ' + f.proof));
    process.exit(1);
  }
})();
