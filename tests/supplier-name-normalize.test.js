/**
 * Тест сопоставления контрагентов (дубль «УК МАГИСТР»).
 *
 * ДЕФЕКТ (23.11.2026): в базе оказались две карточки одного юрлица
 * (ИНН 9728132048): 33 «ООО "УК "МАГИСТР"» с ИНН и 536 «ООО "УК МАГИСТР"»
 * без ИНН. Причина — normOrgName снимал только ВНЕШНИЕ кавычки:
 *   «ООО "УК "МАГИСТР"» → `ук "магистр`   ← внутренняя кавычка осталась
 *   «ООО "УК МАГИСТР"»  → `ук магистр`
 * Ключи расходились, findSupplier не находил карточку, создавался дубль.
 *
 * Запуск: node tests/supplier-name-normalize.test.js
 */
const assert = require('assert');
const { normOrgName, findSupplier } = require('../src/services/supplier-resolve');

let pass = 0, fail = 0;
function check(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' — ' + e.message); }
}

console.log('[1] кавычки не создают новый ключ');

check('внутренняя кавычка снята: "УК "МАГИСТР" == "УК МАГИСТР"', () => {
  assert.strictEqual(
    normOrgName('ООО "УК "МАГИСТР"'),
    normOrgName('ООО "УК МАГИСТР"'));
});

check('ёлочки == прямые кавычки', () => {
  assert.strictEqual(
    normOrgName('ООО «УК «МАГИСТР»'),
    normOrgName('ООО "УК "МАГИСТР"'));
});

check('юрформа в начале и конце снимается одинаково', () => {
  assert.strictEqual(
    normOrgName('Общество с ограниченной ответственностью "УК "МАГИСТР"'),
    normOrgName('ООО "УК "МАГИСТР"'));
});

check('ключ Магистра — "ук магистр"', () => {
  assert.strictEqual(normOrgName('ООО "УК "МАГИСТР"'), 'ук магистр');
});

console.log('\n[2] регрессия: нормализация не сломала другие случаи');

check('«Интернет Решения, ООО» == «ООО "ИНТЕРНЕТ РЕШЕНИЯ"»', () => {
  assert.strictEqual(
    normOrgName('Интернет Решения, ООО'),
    normOrgName('ООО "ИНТЕРНЕТ РЕШЕНИЯ"'));
});

check('ИП и физлицо', () => {
  assert.strictEqual(
    normOrgName('ИП «Гомзякова Анна Михайловна»'),
    normOrgName('ИП Гомзякова Анна Михайловна'));
});

check('«Безопасность Труда» с юрформой', () => {
  assert.strictEqual(
    normOrgName('Общество с ограниченной ответственностью "Безопасность Труда"'),
    normOrgName('ООО "Безопасность Труда"'));
});

check('разные организации не склеиваются', () => {
  assert.notStrictEqual(
    normOrgName('ООО "УК "МАГИСТР"'),
    normOrgName('ООО "Учебный комбинат "Магистр"'));
});

check('пустая строка не падает', () => {
  assert.strictEqual(normOrgName(''), '');
  assert.strictEqual(normOrgName(null), '');
});

console.log('\n[3] findSupplier: находит карточку по имени С кавычкой');

(async () => {
  // Фейковая БД: одна карточка 33 «ООО "УК "МАГИСТР"» с ИНН
  const rows = [{ id: 33, name: 'ООО "УК "МАГИСТР"', canonical_name: 'ООО "УК "МАГИСТР"', inn: '9728132048', deleted_at: null }];
  const db = {
    query: async (sql, params) => {
      if (/FROM suppliers/i.test(sql)) return { rows };
      return { rows: [] };
    },
  };

  const found = await findSupplier(db, { name: 'ООО "УК МАГИСТР"' });  // без внутренней кавычки
  check('имя без кавычки находит карточку с кавычкой', () => {
    assert.ok(found, 'не нашёл существующую карточку — завёл бы дубль');
    assert.strictEqual(found.id, 33);
  });

  // Обратный случай: карточка без кавычки, ищем с кавычкой
  const rows2 = [{ id: 536, name: 'ООО "УК МАГИСТР"', canonical_name: 'ООО "УК МАГИСТР"', inn: '', deleted_at: null }];
  const db2 = {
    query: async (sql) => (/FROM suppliers/i.test(sql) ? { rows: rows2 } : { rows: [] }),
  };
  const found2 = await findSupplier(db2, { name: 'ООО "УК "МАГИСТР"' });
  check('имя с кавычкой находит карточку без кавычки', () => {
    assert.ok(found2);
    assert.strictEqual(found2.id, 536);
  });

  console.log(`\nИТОГ: PASS ${pass}, FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})();
