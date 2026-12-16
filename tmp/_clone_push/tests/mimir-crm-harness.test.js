#!/usr/bin/env node
'use strict';

/**
 * Мимир = пользователь чата: harness CRM.
 *
 * ── Что проверяем (15.12.2026) ───────────────────────────────────────────
 * Заказчик: «Мимир может всё, что может пользователь». Значит Мимир вызывает
 * ТОТ ЖЕ роут, что кнопка в UI, с ТЕМ ЖЕ JWT. Права проверяет роут — не
 * harness. Иначе появляется второй список прав, который разойдётся (как уже
 * случилось с тремя копиями `SEE_ALL_ROLES`).
 *
 * Критерии, которые действительно ломаются на практике:
 *   1. Каталог действий читается моделью по-человечески, без простыни.
 *   2. Чтение (GET) НЕ требует подтверждения, запись требует. Иначе либо
 *      «покажи график оплат» превращается в карточку «Подтвердить?», либо
 *      закрытие анализа проходит молча.
 *   3. Неизвестный id — fail-closed: подтверждение спрашиваем.
 *   4. Ответ усечён с честным маркером (не молча).
 *   5. 403 объясняется как ПРАВА, а не сбой: модель не должна искать обход.
 *   6. Манифест не содержит адресов, которых нет в роутере.
 *
 * Запуск: node tests/mimir-crm-harness.test.js
 */

const assert = require('assert');
const path = require('path');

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

(async () => {
  console.log('=== 1. МАНИФЕСТ ===');

  check('записи имеют обязательные поля', () => {
    assert.ok(manifest.MANIFEST.length > 0, 'манифест пуст');
    for (const m of manifest.MANIFEST) {
      ['id', 'module', 'label', 'method', 'path'].forEach((k) => {
        assert.ok(m[k], 'запись без ' + k + ': ' + JSON.stringify(m).slice(0, 120));
      });
      assert.ok(typeof m.write === 'boolean', 'у ' + m.id + ' не указан write');
    }
  });

  check('id уникальны', () => {
    const seen = new Set();
    for (const m of manifest.MANIFEST) {
      assert.ok(!seen.has(m.id), 'дубль id: ' + m.id);
      seen.add(m.id);
    }
  });

  check('пути начинаются с /api/', () => {
    for (const m of manifest.MANIFEST) {
      assert.ok(m.path.startsWith('/api/'), m.id + ': путь ' + m.path);
    }
  });

  check('закрытие анализа помечено как запись', () => {
    const fin = manifest.getEntry('pm-duty.rp-review.finalize');
    assert.ok(fin, 'нет записи закрытия анализа');
    assert.strictEqual(fin.write, true, 'закрытие анализа не помечено write');
    assert.strictEqual(fin.method, 'PUT');
  });

  check('чтение карточки помечено как чтение', () => {
    const get = manifest.getEntry('pm-duty.rp-review.get');
    assert.ok(get, 'нет чтения карточки');
    assert.strictEqual(get.write, false);
  });

  console.log('\n=== 2. ПОДСТАНОВКА ПУТИ ===');

  check('параметр пути подставляется', () => {
    const e = manifest.getEntry('pm-duty.rp-review.get');
    const r = manifest.resolvePath(e, { id: 2195 });
    assert.strictEqual(r.path, '/api/pm-duty/2195/rp-review');
    assert.strictEqual(r.missing.length, 0);
  });

  check('недостающий параметр не подставляется молча', () => {
    const e = manifest.getEntry('pm-duty.rp-review.get');
    const r = manifest.resolvePath(e, {});
    assert.ok(r.missing.includes('id'), 'отсутствие id не замечено');
  });

  check('лишние параметры уходят в query', () => {
    const e = manifest.getEntry('estimates.by-tender');
    const r = manifest.resolvePath(e, { tender_id: 42 });
    assert.deepStrictEqual(r.query, { tender_id: 42 });
  });

  console.log('\n=== 3. ПОДТВЕРЖДЕНИЕ: ЧТЕНИЕ vs ЗАПИСЬ ===');

  const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

  check('GET не требует подтверждения', () => {
    const w = tools.isWriteCall('crm_call', { id: 'pm-duty.rp-review.get' });
    assert.strictEqual(w, false, 'чтение просит подтверждение — работа встанет');
  });

  check('PUT требует подтверждения', () => {
    const w = tools.isWriteCall('crm_call', { id: 'pm-duty.rp-review.finalize' });
    assert.strictEqual(w, true, 'закрытие анализа прошло без подтверждения');
  });

  check('неизвестный id — fail-closed', () => {
    const w = tools.isWriteCall('crm_call', { id: 'нет.такого' });
    assert.strictEqual(w, true, 'неизвестное действие не спрашивает подтверждение');
  });

  check('обычные write-инструменты не затронуты', () => {
    assert.strictEqual(tools.isWriteCall('make_tkp', {}), true);
    assert.strictEqual(tools.isWriteCall('read_file', {}), false);
  });

  console.log('\n=== 4. УСЕЧЕНИЕ ОТВЕТА ===');

  check('короткий ответ не трогаем', () => {
    const r = harness.clipBody('коротко', 1000);
    assert.strictEqual(r.truncated, false);
    assert.strictEqual(r.body, 'коротко');
  });

  check('длинный ответ усечён с маркером и числами', () => {
    const big = 'А'.repeat(10000);
    const r = harness.clipBody(big, 1000);
    assert.strictEqual(r.truncated, true);
    assert.strictEqual(r.total, 10000);
    assert.ok(/обрезано: показано 1000 из 10000/.test(r.body), 'маркер без чисел: ' + r.body.slice(-160));
  });

  console.log('\n=== 5. ОТСУТСТВИЕ СЕРВЕРА И ПРАВА ===');

  await check('без сервера — понятная ошибка, не падение', async () => {
    const r = await harness.call({ server: null, id: 'pm-duty.rp-review.get', params: { id: 1 } });
    assert.strictEqual(r.ok, false);
    assert.ok(/сервер не передан/.test(r.error || ''), 'непонятная причина: ' + r.error);
  });

  await check('неизвестный id — подсказка про crm_discover', async () => {
    const r = await harness.call({ server: {}, id: 'nope' });
    assert.strictEqual(r.ok, false);
    assert.ok(/crm_discover/.test(r.error || ''), 'нет подсказки: ' + r.error);
  });

  /** Фейковый Fastify: только inject, отвечает заданным статусом. */
  function fakeServer(status, body) {
    return {
      inject: async () => ({ statusCode: status, body: body || '' })
    };
  }

  await check('403 объясняется как права, а не сбой', async () => {
    const r = await harness.call({
      server: fakeServer(403, '{"error":"Нет доступа"}'),
      token: 't',
      id: 'pm-duty.rp-review.get',
      params: { id: 1 }
    });
    assert.strictEqual(r.ok, false);
    assert.ok(/Нет доступа \(403\)/.test(r.text), 'текст: ' + r.text.slice(0, 120));
    assert.ok(/в интерфейсе тоже недоступно/.test(r.text),
      'не сказано, что это те же права, что в UI');
  });

  await check('500 помечен как сбой, а не права', async () => {
    const r = await harness.call({
      server: fakeServer(500, 'boom'),
      token: 't',
      id: 'pm-duty.rp-review.get',
      params: { id: 1 }
    });
    assert.ok(/Ошибка сервера \(500\)/.test(r.text), 'текст: ' + r.text.slice(0, 120));
    assert.ok(/не права/.test(r.text), 'сбой не отличён от прав');
  });

  await check('успешный вызов возвращает подтверждение', async () => {
    const r = await harness.call({
      server: fakeServer(200, '{"ok":true}'),
      token: 't',
      id: 'pm-duty.rp-review.get',
      params: { id: 1 }
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.status, 200);
  });

  await check('токен уходит в заголовке authorization', async () => {
    let seen = null;
    const srv = {
      inject: async (req) => { seen = req; return { statusCode: 200, body: '{}' }; }
    };
    await harness.call({ server: srv, token: 'JWT-123', id: 'pm-duty.rp-review.get', params: { id: 7 } });
    assert.ok(seen, 'inject не вызван');
    assert.strictEqual(seen.headers.authorization, 'Bearer JWT-123',
      'токен не передан — вызов будет анонимным');
    assert.strictEqual(seen.url, '/api/pm-duty/7/rp-review');
  });

  console.log('\n=== 6. КАТАЛОГ ===');

  check('discover перечисляет действия по-человечески', () => {
    const txt = harness.discover({});
    assert.ok(/Доступные действия/.test(txt), 'нет заголовка');
    assert.ok(/pm-duty\.rp-review\.finalize/.test(txt), 'нет закрытия анализа');
    assert.ok(/нужно подтверждение/.test(txt), 'не помечены write-действия');
  });

  check('discover фильтрует по модулю', () => {
    const txt = harness.discover({ module: 'tasks' });
    assert.ok(/tasks\.create/.test(txt), 'нет задач');
    assert.ok(!/pm-duty\.rp-review\.finalize/.test(txt), 'чужой модуль в выдаче');
  });

  check('discover на пустой запрос подсказывает модули', () => {
    const txt = harness.discover({ query: 'абракадабра-нет-такого' });
    assert.ok(/Доступные модули:/.test(txt), 'нет подсказки: ' + txt.slice(0, 120));
  });

  console.log('\n=== 7. АДРЕСА МАНИФЕСТА СУЩЕСТВУЮТ В РОУТАХ ===');

  check('каждый путь манифеста объявлен в файлах роутов', () => {
    // ── Почему это обязательный гейт ──────────────────────────────────────
    // Манифест — это обещание модели: «по этому адресу есть действие».
    // Выдуманный путь (в первом прогоне был `/api/tenders/:id/documents`,
    // которого в системе нет) превращается в 404 на живом вызове, и Мимир
    // говорит РП «не удалось» вместо работы. Сверка стоит 200 мс.
    //
    // Манифест хранит ПОЛНЫЙ путь, роут объявляет хвост без префикса
    // регистрации: `/api/pm-duty` + `/:id/rp-review`. Поэтому сверяем хвост.
    const fs = require('fs');
    const pathMod = require('path');
    const dir = pathMod.join(ROOT, 'src', 'routes');
    const decls = [];
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
      const src = fs.readFileSync(pathMod.join(dir, f), 'utf8');
      for (const m of src.matchAll(/fastify\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
        decls.push({ method: m[1].toUpperCase(), route: m[2] });
      }
    }
    const missing = [];
    for (const e of manifest.MANIFEST) {
      const tail = e.path.replace(/^\/api\/[^/]+/, '') || '/';
      const hit = decls.some((d) => d.method === e.method && d.route === tail);
      if (!hit) missing.push(e.id + ' → ' + e.method + ' ' + e.path);
    }
    assert.strictEqual(missing.length, 0,
      'адресов нет в роутах: ' + missing.join('; '));
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  if (fail) {
    console.log('Провалы:');
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');

})().catch((e) => {
  console.error('FATAL: ' + (e && e.message ? e.message : e));
  process.exit(1);
});