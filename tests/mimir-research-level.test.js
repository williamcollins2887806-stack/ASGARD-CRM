#!/usr/bin/env node
'use strict';
/**
 * Классификатор L1/L2/L3 и лимиты хода.
 * Запуск: node tests/mimir-research-level.test.js
 */
const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const research = require(path.join(__dirname, '..', 'src', 'services', 'mimir-research'));

let pass = 0;
let fail = 0;
const bad = [];
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

console.log('=== mimir-research-level ===\n');

const CASES = [
  { text: 'кто ответственный по тендеру 2138', expect: 'L1' },
  { text: 'какой статус тендера 100', expect: 'L1' },
  { text: 'сверь сумму в смете и в анализе', expect: 'L2' },
  { text: 'проверь по двум источникам цену работ', expect: 'L2' },
  { text: 'проанализируй тендер КАО Азот', expect: 'L3' },
  { text: 'сравни наши цены с рынком за год', expect: 'L3' },
  { text: 'стоит ли участвовать в этом тендере', expect: 'L3' },
  { text: 'изучи объект и разбери условия', expect: 'L3' },
  { text: 'сделай анализ роботов пылесосов', expect: 'L3' },
  { text: 'подбери насос для объекта', expect: 'L3' },
  { text: 'оцени предложение поставщика', expect: 'L3' },
  { text: 'что лучше для промывки', expect: 'L3' },
  { text: 'выбери оптимальный вариант', expect: 'L3' },
  { text: 'оценка рисков', expect: 'L1' },
  { text: 'короткий факт', expect: 'L1' },
  { text: 'проанализируй кратко: что такое тендерный разбор', expect: 'L1' },
];

for (const c of CASES) {
  check('уровень: ' + JSON.stringify(c.text).slice(0, 60), () => {
    const got = research.classifyLevel(c.text, c.opts || {});
    assert.strictEqual(got, c.expect, 'ожидали ' + c.expect + ', получили ' + got);
  });
}

check('лимиты L1 базовые', () => {
  const l = research.limitsForLevel('L1');
  assert.ok(l.iterations >= 8 && l.iterations <= 16);
  assert.ok(l.budgetMs >= 60000);
});

check('лимиты L3 подняты', () => {
  const l1 = research.limitsForLevel('L1');
  const l3 = research.limitsForLevel('L3');
  assert.ok(l3.iterations > l1.iterations, 'L3 итераций больше L1');
  assert.ok(l3.budgetMs > l1.budgetMs, 'L3 бюджет больше L1');
  assert.ok(l3.iterations >= 32, 'L3 ≥ 32 итераций');
  assert.ok(l3.budgetMs >= 1200000, 'L3 бюджет ≥ 20 минут (живой прогон 2272 упирался в 720 с)');
});

check('чек-лист L3 содержит домены', () => {
  const cl = research.defaultChecklist('L3');
  const ids = cl.map((x) => x.id);
  for (const need of ['docs', 'saga', 'calcs', 'works', 'drive', 'market', 'verdict']) {
    assert.ok(ids.includes(need), 'нет пункта ' + need);
  }
});

check('resolveChecklistItem понимает id, номер и часть заголовка', () => {
  const list = research.defaultChecklist('L3');
  assert.strictEqual(research.resolveChecklistItem(list, 'saga').id, 'saga');
  assert.strictEqual(research.resolveChecklistItem(list, '2').id, 'saga');
  assert.strictEqual(research.resolveChecklistItem(list, 'рынок').id, 'market');
  assert.strictEqual(research.resolveChecklistItem(list, 'вердикт').id, 'verdict');
  assert.strictEqual(research.resolveChecklistItem(list, 'zzz-нет-такого'), null);
});

check('промпт-блок содержит уровень', () => {
  const block = research.buildResearchPromptBlock({
    level: 'L3',
    goal: 'разобрать тендер',
    checklist: research.defaultChecklist('L3'),
    notes: [{ text: 'тест' }],
    status: 'running',
  });
  assert.ok(/L3/.test(block));
  assert.ok(/чек-лист|Чек-лист|checklist/i.test(block) || /Документы/.test(block));
});

console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
if (fail) {
  bad.forEach((b) => console.log('  · ' + b));
  process.exit(1);
}
process.exit(0);
