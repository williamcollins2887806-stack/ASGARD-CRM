'use strict';

/**
 * tools/verify_checklist_contract.js — чек-лист анализа: контракт ответа.
 *
 * Что проверяем (22.11.2026):
 *   1. validateAnswers понимает ответ-строку (старые снимки) — обратная совместимость.
 *   2. validateAnswers понимает {value,source,reason} — автозаполнение Мимира.
 *   3. Объект без value НЕ считается ответом («[object Object]» больше не проходит).
 *   4. Ручная отметка обязательного без причины — не «закрыто».
 *   5. Ручная отметка с причиной — закрыто.
 *   6. Техвопросы не обязательны (не блокируют анализ).
 *   7. Шаблон проходит round-trip через normalizeTemplate без дублей и
 *      сохраняет kind:'tech' (дефект «26 вопросов, 7 дублей»).
 *
 * Запуск: node tools/verify_checklist_contract.js
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const checklist = require(path.join(ROOT, 'src', 'services', 'analysis-checklist.js'));

const C = { red: '\x1b[31m', green: '\x1b[32m', dim: '\x1b[2m', off: '\x1b[0m' };
let failed = 0;
let total = 0;

function check(name, ok, detail) {
  total += 1;
  if (!ok) failed += 1;
  console.log(`${ok ? C.green + 'PASS' : C.red + 'FAIL'}${C.off}  ${name}${detail ? C.dim + '  — ' + detail + C.off : ''}`);
}

const tpl = [
  { id: 'q1', text: 'Вопрос 1', kind: 'question', required: true },
  { id: 'q2', text: 'Вопрос 2', kind: 'question', required: true },
  { id: 'tech1', text: 'Техвопрос', kind: 'tech', required: false },
  { id: 'tech2', text: 'Техвопрос 2', kind: 'tech', required: false }
];

// 1. Старый формат — строка.
{
  const v = checklist.validateAnswers(tpl, { q1: 'да', q2: 'нет' });
  check('1 строка как ответ принимается (обратная совместимость)', v.ok === true,
    JSON.stringify(v.missing));
}

// 2. Объект Мимира.
{
  const v = checklist.validateAnswers(tpl, {
    q1: { value: 'плановая', source: 'mimir', confidence: 'high' },
    q2: { value: 'раз в год', source: 'mimir', confidence: 'medium' }
  });
  check('2 объект {value,source} принимается', v.ok === true, JSON.stringify(v.missing));
}

// 3. Дефект A: объект без value не должен считаться ответом.
{
  const v = checklist.validateAnswers(tpl, { q1: { source: 'mimir' }, q2: { foo: 'bar' } });
  check('3 объект без value НЕ считается ответом (дефект [object Object])',
    v.ok === false && v.missing.length === 2, JSON.stringify(v.missing));
}

// 3б. Пустое value тоже не ответ.
{
  const v = checklist.validateAnswers(tpl, { q1: { value: '' }, q2: { value: '   ' } });
  check('3б пустое value не считается ответом', v.ok === false && v.missing.length === 2,
    JSON.stringify(v.missing));
}

// 4. Пункт снят без ответа и без причины — не закрыто.
{
  const v = checklist.validateAnswers(tpl, {
    q1: { source: 'rp_manual', reason: '' },
    q2: 'ок'
  });
  const m = v.missing.find((x) => x.id === 'q1');
  check('4 снято без ответа и без причины — не закрыто', !!m && m.need_reason === true,
    JSON.stringify(v.missing));
}

// 4б. Пункт снят без ответа, но с причиной — закрыто.
{
  const v = checklist.validateAnswers(tpl, {
    q1: { source: 'rp_manual', reason: 'не наше' },
    q2: 'ок'
  });
  check('4б снято без ответа, причина есть — закрыто', v.ok === true, JSON.stringify(v.missing));
}

// 4в. Обычный ответ РП обосновывать не нужно (регрессия 22.11.2026):
// «отмечено вручную» на набранном тексте больше не ставится.
{
  const v = checklist.validateAnswers(tpl, { q1: 'позвонил, бюджет 4,2 млн', q2: 'ок' });
  check('4в обычный ответ РП без причины — закрыто', v.ok === true, JSON.stringify(v.missing));
}

// 4г. Старый снимок: rp_manual с ответом, но без причины — остаётся закрытым.
// Причина у ответа не требуется, её наличие не проверяем.
{
  const v = checklist.validateAnswers(tpl, {
    q1: { value: 'да', source: 'rp_manual', reason: '' },
    q2: 'ок'
  });
  check('4г снимок 22.11 с ответом и без причины — закрыто', v.ok === true, JSON.stringify(v.missing));
}

// 5. Снято без ответа — value может отсутствовать вовсе.
{
  const v = checklist.validateAnswers(tpl, {
    q1: { source: 'rp_manual', reason: 'посчитал в другом месте' },
    q2: 'ок'
  });
  check('5 снято без ответа (без value) — закрыто', v.ok === true, JSON.stringify(v.missing));
}

// 6. Техвопросы не блокируют.
{
  const v = checklist.validateAnswers(tpl, { q1: 'а', q2: 'б' });
  check('6 техвопросы не обязательны', v.ok === true, JSON.stringify(v.missing));
}

// 7. Round-trip шаблона: kind сохраняется, дублей нет.
{
  const src = tpl.map((q) => ({ ...q }));
  const norm = checklist.normalizeTemplate(src);
  const techCount = norm.filter((q) => q.kind === 'tech').length;
  const texts = norm.map((q) => q.text);
  const dups = texts.filter((t, i) => texts.indexOf(t) !== i);
  check('7 round-trip сохраняет 2 техвопроса', techCount === 2, `tech=${techCount}`);
  check('7 round-trip без дублей', dups.length === 0, `dups=${dups.length}`);
  check('7 техвопросы после round-trip не обязательны',
    norm.filter((q) => q.kind === 'tech').every((q) => q.required === false),
    JSON.stringify(norm.filter((q) => q.kind === 'tech').map((q) => q.required)));
}

console.log('');
if (failed) {
  console.log(C.red + `ИТОГ: FAIL — ${failed} из ${total} проверок провалено` + C.off);
  process.exit(1);
}
console.log(C.green + `ИТОГ: OK — ${total}/${total} проверок контракта чек-листа пройдено` + C.off);
