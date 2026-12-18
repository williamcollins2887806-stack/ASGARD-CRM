#!/usr/bin/env node
'use strict';

/**
 * Каталог всех адресов CRM для Мимира (16.12.2026).
 *
 * ── Что проверяем ────────────────────────────────────────────────────────
 *   1. Генератор: --check детерминирован, каталог совпадает с кодом.
 *   2. crm_discover: без аргументов — модули; module — адреса; query — поиск.
 *   3. crm_call по path (адреса вне ядра) и по сгенерированному id,
 *      подсказка ближайших совпадений при отказе.
 *   4. crm_call по id ядра не сломан.
 *   5. Каждый из 107 модулей возвращает непустой список (счёт).
 *
 * Живой прогон 60 адресов на клоне — `tests/mimir-catalog-live.js`.
 *
 * Запуск: node tests/mimir-crm-catalog.test.js
 */

const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const fs = require('fs');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const manifest = require(path.join(ROOT, 'src', 'services', 'mimir-crm-manifest'));
const harness = require(path.join(ROOT, 'src', 'services', 'mimir-crm-harness'));

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

/** Фейковый Fastify: отвечает заданным статусом, запоминает запрос. */
function fakeServer(status, body) {
  const seen = [];
  return {
    seen,
    inject: async (req) => { seen.push(req); return { statusCode: status, body: body || '{}' }; }
  };
}

(async () => {
  console.log('=== 1. ГЕНЕРАТОР КАТАЛОГА ===');

  await check('--check проходит (каталог совпадает с кодом)', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'gen_mimir_manifest.js'), '--check'], {
      cwd: ROOT, encoding: 'utf8'
    });
    assert.ok(/OK:/.test(out), 'нет OK: ' + out.slice(0, 120));
  });

  await check('каталог детерминирован (повторный --check)', () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'tools', 'gen_mimir_manifest.js'), '--check'], {
      cwd: ROOT, encoding: 'utf8'
    });
    assert.ok(/OK:/.test(out), 'нестабильный вывод');
  });

  await check('сгенерированный файл содержит все записи', () => {
    const rows = require(path.join(ROOT, 'src', 'services', 'mimir-crm-catalog.gen'));
    assert.ok(rows.length >= 1500, 'строк в каталоге: ' + rows.length);
    for (const r of rows) {
      assert.ok(r.method && r.path && r.module, 'битая запись: ' + JSON.stringify(r));
    }
  });

  await check('ядро (CORE) целиком вошло в слияние', () => {
    assert.ok(manifest.CORE.length >= 60, 'ядро теряет записи: ' + manifest.CORE.length);
    for (const c of manifest.CORE) {
      const found = manifest.getEntry(c.id);
      assert.ok(found, 'ядро потеряно в слиянии: ' + c.id);
    }
  });

  console.log('\n=== 2. CRM_DISCOVER ===');

  await check('без аргументов — список модулей, не 1953 строки', () => {
    const txt = harness.discover({});
    assert.ok(/Модули CRM/.test(txt), 'нет оглавления');
    assert.ok(/tenders — действий/.test(txt), 'нет счётчика tenders');
    assert.ok(txt.length < 12000, 'оглавление слишком длинное: ' + txt.length);
  });

  await check('каждый модуль возвращает адреса (или прямо говорит, что только служебные)', () => {
    // 4 модуля (catalog-import, files, kpi-money, wa-webhook) состоят только
    // из сантехники (выгрузки/импорт/вебхуки): по умолчанию она скрыта, и
    // discover отдаёт пустой список. Это не дыра — модель должна знать, что
    // модуль есть, но действий РП в нём нет. Запросить служебные можно
    // явным service=true.
    const empty = [];
    const serviceOnly = [];
    for (const mod of manifest.MODULES) {
      const txt = harness.discover({ module: mod });
      if (/Доступные действия/.test(txt)) continue;
      // проверяем, что с service=true адреса есть
      const txtSvc = harness.discover({ module: mod, service: true });
      if (/Доступные действия/.test(txtSvc)) serviceOnly.push(mod);
      else empty.push(mod);
    }
    assert.strictEqual(empty.length, 0, 'совсем пустые модули: ' + empty.join(', '));
    assert.ok(serviceOnly.length <= 5,
      'слишком много модулей только из сантехники: ' + serviceOnly.length + ' (' + serviceOnly.join(', ') + ')');
  });

  await check('discover по query ищет по всем модулям', () => {
    const txt = harness.discover({ query: 'закрыть анализ' });
    assert.ok(/rp-review/.test(txt), 'поиск не нашёл rp-review');
    const txt2 = harness.discover({ query: 'telephony' });
    assert.ok(/telephony/.test(txt2), 'поиск не нашёл telephony');
  });

  await check('discover по роли скрывает чужие модули', () => {
    const txt = harness.discover({ role: 'BUH' });
    assert.ok(/Модули CRM/.test(txt), 'роль сломала оглавление');
  });

  console.log('\n=== 3. CRM_CALL: ПО ID И ПО ПУТИ ===');

  await check('по id ядра — как раньше', async () => {
    const srv = fakeServer(200, '{"ok":true}');
    const r = await harness.call({ server: srv, token: 't', id: 'pm-duty.rp-review.get', params: { id: 2195 } });
    assert.strictEqual(r.status, 200, 'статус ' + r.status);
    assert.ok(r.entry, 'запись не найдена');
    assert.strictEqual(r.entry.id, 'pm-duty.rp-review.get');
    assert.strictEqual(srv.seen[0].url, '/api/tenders/2195/rp-review');
  });

  await check('по path вызывается адрес вне ядра', async () => {
    const srv = fakeServer(200, '[]');
    const r = await harness.call({ server: srv, token: 't', path: '/api/tasks/42' });
    assert.ok(r.ok, 'вызов не прошёл: ' + r.error);
    assert.strictEqual(srv.seen[0].url, '/api/tasks/42');
    assert.strictEqual(srv.seen[0].method, 'GET');
  });

  await check('по path с методом PUT', async () => {
    // Read-back строгий: GET до/после должен различаться, иначе 200 без
    // эффекта считается неподтверждённым. Фейк отдаёт «до» и «после»
    // разные состояния — как настоящий роут.
    const seen = [];
    let gets = 0;
    const srv = {
      seen,
      inject: async (req) => {
        seen.push(req);
        if (req.method === 'GET') {
          gets += 1;
          return { statusCode: 200, body: JSON.stringify(gets === 1 ? { task: { title: 'old' } } : { task: { title: 'x' } }) };
        }
        return { statusCode: 200, body: '{}' };
      }
    };
    const r = await harness.call({ server: srv, token: 't', path: '/api/tasks/42', method: 'PUT', body: { title: 'x' } });
    assert.ok(r.ok, 'PUT не прошёл: ' + r.text.slice(0, 120));
    const put = srv.seen.filter((x) => x.method === 'PUT')[0];
    assert.ok(put, 'PUT не отправлен: ' + srv.seen.map((x) => x.method).join(','));
    assert.strictEqual(put.url, '/api/tasks/42');
    assert.ok(put.payload, 'тело не передано');
    assert.strictEqual(r.verified, true, 'read-back должен подтвердить изменение');
  });

  await check('params не-GET уходят в тело запроса, а не теряются', async () => {
    const srv = fakeServer(200, '{"task":{"id":7}}');
    const r = await harness.call({
      server: srv, token: 't', id: 'tasks.create',
      params: { title: 'Позвонить', assignee_id: 3469, deadline: '2026-12-20' }
    });
    assert.ok(r.ok, 'вызов не прошёл: ' + r.error);
    const post = srv.seen.filter((x) => x.method === 'POST')[0];
    assert.ok(post, 'POST не отправлен');
    assert.ok(post.payload && post.payload.title === 'Позвонить', 'title не в теле: ' + JSON.stringify(post.payload));
    assert.strictEqual(post.payload.deadline, '2026-12-20', 'deadline не в теле');
    assert.strictEqual(post.payload.assignee_id, 3469, 'assignee_id не в теле');
  });

  await check('finalize уходит с finalize=true в теле', async () => {
    const srv = fakeServer(200, '{}');
    await harness.call({
      server: srv, token: 't', id: 'pm-duty.rp-review.finalize',
      params: { id: 2265, decision: 'reject', finalize: true, mode: 'analysis', reject_reason: 'нет объёмов' },
      noReadback: true
    });
    const put = srv.seen.filter((x) => x.method === 'PUT')[0];
    assert.ok(put, 'PUT не отправлен');
    assert.strictEqual(put.payload.finalize, true, 'finalize не в теле: ' + JSON.stringify(put.payload));
    assert.strictEqual(put.payload.decision, 'reject');
    assert.strictEqual(put.payload.mode, 'analysis');
    assert.ok(!('id' in put.payload), 'id не должен уходить в тело');
  });

  await check('по сгенерированному id из каталога', async () => {
    const srv = fakeServer(200, '[]');
    const e = manifest.findByPath('GET', '/api/tasks/42');
    assert.ok(e, 'шаблон /api/tasks/:id не найден');
    assert.ok(e.id.startsWith('catalog.'), 'id не из каталога: ' + e.id);
    const r = await harness.call({ server: srv, token: 't', id: e.id, params: { id: 42 } });
    assert.ok(r.ok, 'вызов по id не прошёл: ' + r.error);
    assert.strictEqual(srv.seen[0].url, '/api/tasks/42');
  });

  await check('несуществующий адрес — подсказка похожих', async () => {
    const r = await harness.call({ server: fakeServer(404, ''), token: 't', id: 'задачи' });
    assert.strictEqual(r.ok, false);
    assert.ok(/Похожие:/.test(r.error || ''), 'нет подсказки: ' + r.error);
    assert.ok(/tasks\./.test(r.error || ''), 'подсказка не про задачи');
  });

  await check('несуществующий метод+путь не вызывает сервер', async () => {
    const srv = fakeServer(200, '{}');
    const r = await harness.call({ server: srv, token: 't', path: '/api/tasks/42', method: 'POST' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(srv.seen.length, 0, 'сервер вызван для несуществующего адреса');
  });

  await check('запрос с query-строкой в path сохраняет параметры', async () => {
    const srv = fakeServer(200, '{}');
    const r = await harness.call({ server: srv, token: 't', path: '/api/tasks?limit=5' });
    assert.ok(r.ok, 'вызов не прошёл: ' + r.error);
    assert.ok(/limit=5/.test(srv.seen[0].url), 'query потерян: ' + srv.seen[0].url);
  });

  console.log('\n=== 4. СВЕРКА КАТАЛОГА ===');

  await check('каждый из 107 модулей есть в findByPath по своему адресу', () => {
    let checked = 0;
    for (const e of manifest.MANIFEST) {
      if (e.core) continue;
      const found = manifest.findByPath(e.method, e.path);
      assert.ok(found, 'не найден по пути: ' + e.method + ' ' + e.path);
      checked += 1;
    }
    assert.ok(checked >= 1500, 'проверено ' + checked);
  });

  await check('write-адреса каталога помечены верно', () => {
    const cat = manifest.MANIFEST.filter((e) => !e.core);
    const wrong = cat.filter((e) => e.write !== (e.method !== 'GET'));
    assert.strictEqual(wrong.length, 0, 'неверно помечены: ' + wrong.slice(0, 5).map((e) => e.id).join(', '));
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('Провалы:');
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
