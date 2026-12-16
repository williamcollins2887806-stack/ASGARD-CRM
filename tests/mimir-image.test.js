'use strict';
/**
 * Тест лимита и инструмента генерации картинок (этап 24).
 *
 * Требование заказчика: «лимит до 20 запросов и генераций в сутки».
 * Ключевая ловушка: один запрос с count=4 тратит ОДИН запрос, но ЧЕТЫРЕ
 * генерации. Если считать только запросы, лимит обходится вчетверо.
 *
 * Здесь фейковая БД и фейковый генератор: настоящий RouterAI не вызывается,
 * поэтому тест можно гонять сколько угодно.
 *
 * Запуск: node tests/mimir-image.test.js
 */
const assert = require('assert');

let pass = 0, fail = 0;
const fails = [];
async function ok(name, fn) {
  try { await fn(); console.log('  PASS ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' — ' + e.message); fails.push(name); fail++; }
}

// ── Фейковая БД: только то, что использует инструмент ──────────────────────
function fakeDb(state) {
  return {
    _state: state,
    async query(sql, params) {
      if (/FROM mimir_image_quota/i.test(sql)) {
        const row = state.quota;
        return { rows: row ? [row] : [] };
      }
      if (/INSERT INTO mimir_image_quota/i.test(sql)) {
        const add = Number(params[1]) || 0;
        if (!state.quota) state.quota = { requests: 0, images: 0 };
        state.quota.requests += 1;
        state.quota.images += add;
        state.quotaWrites = (state.quotaWrites || 0) + 1;
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

// ── Подменяем генератор, чтобы не тратить деньги ───────────────────────────
const imageGen = require('../src/services/image-gen');
let genCalls = 0;
let genFails = false;
imageGen.generateOne = async () => {
  genCalls += 1;
  if (genFails) return { ok: false, error: 'сеть недоступна' };
  return { ok: true, buffer: Buffer.from('89504e47' + '0'.repeat(60), 'hex'), mime: 'image/png', ext: 'png', cost: 4 };
};
imageGen.resolveApiKey = async () => 'test-key';

const tools = require('../src/services/mimir-agent-tools');
const gen = tools.HANDLERS.generate_image;
const USER = { id: 7, role: 'PM', login: 'test' };

(async () => {
  console.log('\n1. Лимит: запросы и генерации считаются раздельно');

  await ok('первый запрос проходит, списывает 1 запрос и 1 картинку', async () => {
    const st = { quota: null };
    const db = fakeDb(st);
    genCalls = 0;
    const r = await gen(db, USER, { prompt: 'перчатки', count: 1 });
    const j = JSON.parse(r);
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.count, 1);
    assert.strictEqual(st.quota.requests, 1);
    assert.strictEqual(st.quota.images, 1);
    assert.strictEqual(j.left_today, 19);
  });

  await ok('count=4 → 1 запрос и 4 картинки', async () => {
    const st = { quota: null };
    const db = fakeDb(st);
    genCalls = 0;
    const r = await gen(db, USER, { prompt: 'схема', count: 4 });
    const j = JSON.parse(r);
    assert.strictEqual(j.count, 4);
    assert.strictEqual(st.quota.requests, 1, 'запрос должен быть один');
    assert.strictEqual(st.quota.images, 4, 'картинок четыре');
    assert.strictEqual(genCalls, 4);
  });

  console.log('\n2. Отказы при исчерпании');

  await ok('20 запросов → отказ, генератор НЕ вызван', async () => {
    const st = { quota: { requests: 20, images: 3 } };
    const db = fakeDb(st);
    genCalls = 0;
    const r = await gen(db, USER, { prompt: 'тест' });
    assert.ok(/нельзя:/i.test(r), 'ожидали отказ, получили: ' + r.slice(0, 80));
    assert.ok(/лимит запросов/i.test(r));
    assert.strictEqual(genCalls, 0, 'RouterAI не должен вызываться');
  });

  await ok('осталось 3 картинки, просят 4 → отказ с точным числом', async () => {
    const st = { quota: { requests: 5, images: 17 } };
    const db = fakeDb(st);
    genCalls = 0;
    const r = await gen(db, USER, { prompt: 'тест', count: 4 });
    assert.ok(/нельзя:/i.test(r));
    assert.ok(/осталось 3/i.test(r), 'должно быть сказано «осталось 3», получили: ' + r.slice(0, 100));
    assert.strictEqual(genCalls, 0);
    assert.strictEqual(st.quota.images, 17, 'счётчик не должен расти');
  });

  await ok('осталось 4 картинки, просят 4 → проходит ровно в потолок', async () => {
    const st = { quota: { requests: 5, images: 16 } };
    const db = fakeDb(st);
    const r = await gen(db, USER, { prompt: 'тест', count: 4 });
    const j = JSON.parse(r);
    assert.strictEqual(j.ok, true);
    assert.strictEqual(j.count, 4);
    assert.strictEqual(st.quota.images, 20);
    assert.strictEqual(j.left_today, 0);
  });

  console.log('\n3. Ошибка генератора не списывает лимит');

  await ok('сбой сети → отказ, счётчики не тронуты', async () => {
    const st = { quota: { requests: 2, images: 5 } };
    const db = fakeDb(st);
    genFails = true;
    const r = await gen(db, USER, { prompt: 'тест' });
    genFails = false;
    assert.ok(/не удалось:/i.test(r), 'получили: ' + r.slice(0, 80));
    assert.strictEqual(st.quota.requests, 2, 'запрос не должен списаться');
    assert.strictEqual(st.quota.images, 5, 'картинки не должны списаться');
  });

  console.log('\n4. Границы входа');

  await ok('пустой prompt → отказ без вызова генератора', async () => {
    const db = fakeDb({ quota: null });
    genCalls = 0;
    const r = await gen(db, USER, {});
    assert.ok(/не удалось:.*prompt/i.test(r));
    assert.strictEqual(genCalls, 0);
  });

  await ok('count больше максимума обрезается до 4', async () => {
    const st = { quota: null };
    const db = fakeDb(st);
    const r = await gen(db, USER, { prompt: 'тест', count: 99 });
    const j = JSON.parse(r);
    assert.ok(j.count <= 4, 'count=' + j.count);
  });

  await ok('лимиты разных пользователей независимы', async () => {
    // Счётчик привязан к user_id: у второго пользователя своя строка.
    const st1 = { quota: { requests: 20, images: 20 } };
    const db1 = fakeDb(st1);
    const r1 = await gen(db1, { id: 7 }, { prompt: 'тест' });
    assert.ok(/нельзя:/i.test(r1), 'первый должен упереться');
    const st2 = { quota: null };
    const db2 = fakeDb(st2);
    const r2 = await gen(db2, { id: 8 }, { prompt: 'тест' });
    assert.ok(/"ok":true/.test(r2), 'второй должен пройти: ' + r2.slice(0, 100));
  });

  console.log('\n5. Артефакт извлекается и содержит всё для карточки');

  await ok('ответ генерации → артефакт image с размером', async () => {
    const { extractArtifacts } = require('../src/services/mimir-artifacts');
    const db = fakeDb({ quota: null });
    const r = await gen(db, USER, { prompt: 'перчатки', count: 1 });
    const arts = extractArtifacts('generate_image', r);
    assert.strictEqual(arts.length, 1);
    assert.strictEqual(arts[0].preview, 'image');
    assert.ok(arts[0].size > 0);
    assert.ok(/^\/uploads\/mimir-images\//.test(arts[0].url));
  });

  console.log('\n──────────────────────────────────────');
  console.log(`PASS ${pass} / FAIL ${fail}`);
  if (fail) { console.log('Провалы: ' + fails.join('; ')); process.exit(1); }
})();
