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
  // Путь проверен на живом клоне (15.12.2026): карточка анализа живёт под
  // `/api/tenders`, а не `/api/pm-duty` — роут объявлен в `reviewRoutes`
  // с префиксом `/api/tenders` (index.js:1009).
  assert.strictEqual(r.path, '/api/tenders/2195/rp-review');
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
  assert.strictEqual(seen.url, '/api/tenders/7/rp-review');
  });

  console.log('\n=== 6. КАТАЛОГ ===');

  check('discover без аргументов отдаёт модули, а не 1953 строки', () => {
    const txt = harness.discover({});
    assert.ok(/Модули CRM/.test(txt), 'нет оглавления: ' + txt.slice(0, 120));
    assert.ok(/tenders — действий/.test(txt), 'нет модуля tenders со счётчиком');
    assert.ok(txt.length < 12000, 'оглавление слишком длинное: ' + txt.length);
  });

  check('discover по модулю показывает подписи и write-пометки', () => {
    const txt = harness.discover({ module: 'rp-review' });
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
    assert.ok(/без аргументов/.test(txt), 'нет подсказки: ' + txt.slice(0, 120));
  });

  check('discover по query ищет по всем модулям', () => {
    const txt = harness.discover({ query: 'закрыть анализ' });
    assert.ok(/rp-review|analys/i.test(txt), 'поиск не нашёл анализ: ' + txt.slice(0, 120));
  });

  console.log('\n=== 7. КАТАЛОГ СОВПАДАЕТ С КОДОМ РОУТОВ ===');

  check('каждый адрес манифеста есть в сгенерированном каталоге', () => {
    // ── Почему это обязательный гейт ──────────────────────────────────────
    // Манифест — это обещание модели: «по этому адресу есть действие».
    // Выдуманный путь превращается в 404 на живом вызове. Сверка стоит 200 мс.
    //
    // Раньше тест наивно отрезал `/api/<первый сегмент>`, поэтому не видел
    // вложенных префиксов (`/api/acts/import`, `/api/staff/readiness`,
    // `/api/warehouse/market`) и вложенных регистраций. Теперь сверяем по
    // генератору: он читает index.js и роуты тем же кодом, что пишет каталог.
    const gen = require(path.join(ROOT, 'tools', 'gen_mimir_manifest'));
    const { entries } = gen.buildCatalog();
    const catalogSet = new Set(entries.map((e) => e.method + ' ' + e.path));

    const missing = [];
    for (const e of manifest.MANIFEST) {
      if (!catalogSet.has(e.method + ' ' + e.path)) missing.push(e.id + ' → ' + e.method + ' ' + e.path);
    }
    assert.strictEqual(missing.length, 0, 'адресов нет в роутах: ' + missing.join('; '));
  });

  check('сгенерированный каталог актуален (--check)', () => {
    const gen = require(path.join(ROOT, 'tools', 'gen_mimir_manifest'));
    const fs = require('fs');
    const current = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-crm-catalog.gen.js'), 'utf8');
    const { entries } = gen.buildCatalog();
    const fresh = gen.renderCatalog ? gen.renderCatalog(entries) : null;
    if (fresh !== null) {
      assert.strictEqual(current, fresh, 'каталог разошёлся с кодом — запусти node tools/gen_mimir_manifest.js');
    } else {
      assert.ok(entries.length > 1500, 'каталог подозрительно мал: ' + entries.length);
    }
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