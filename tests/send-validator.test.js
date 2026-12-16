'use strict';
/**
 * Тест: письмо по #3337 (внутренний звонок) должно быть ЗАБЛОКИРОВАНО.
 * Проверяем логику без отправки — только валидатор и разбор имён.
 */
const assert = require('assert');
const v = require('../src/services/send-validator');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

/* ── компании ────────────────────────────────────────────────────────── */

test('«Оазгард Сервис» распознаётся как искажение нашей', () => {
  assert.strictEqual(v.looksLikeOurCompany('Оазгард Сервис'), true);
});

test('«Асгард-Сервис» — наша', () => {
  assert.strictEqual(v.looksLikeOurCompany('Асгард-Сервис'), true);
});

test('«Азгард» — искажение', () => {
  assert.strictEqual(v.looksLikeOurCompany('Азгард'), true);
});

test('«Нижегородский автокомпонент» — не наша', () => {
  assert.strictEqual(v.looksLikeOurCompany('Нижегородский автокомпонент'), false);
});

test('«Хартия» — не наша', () => {
  assert.strictEqual(v.looksLikeOurCompany('Хартия'), false);
});

test('«ООО Ромашка» — не наша', () => {
  assert.strictEqual(v.looksLikeOurCompany('ООО Ромашка'), false);
});

/* ── имена ───────────────────────────────────────────────────────────── */

const EMPS = [
  { name: 'Вилявисенсио-Мятов Хосе Александр' },
  { name: 'Андросов Никита Андреевич' },
  { name: 'Морозов Иван' },
  { name: 'Путков Дмитрий Вадимович' },
  { name: 'Гаврилова Ирина Константиновна' },  // нарочно добавим «клиента» как сотрудника
];

test('РЕАЛЬНЫЙ СЛУЧАЙ: «Хас Александр» = искажение «Хосе Александр»', () => {
  const r = v.looksLikeOurEmployee('Хас Александр', EMPS);
  assert.strictEqual(r.match, true);
  assert.ok(/Вилявисенсио|Хосе/.test(r.employee));
});

test('«Хосе Александр» — точно наш', () => {
  const r = v.looksLikeOurEmployee('Хосе Александр', EMPS);
  assert.strictEqual(r.match, true);
});

test('«Андросов Никита» — наш', () => {
  const r = v.looksLikeOurEmployee('Андросов Никита', EMPS);
  assert.strictEqual(r.match, true);
});

test('«Хасан Алиев» — не наш (другое имя)', () => {
  const r = v.looksLikeOurEmployee('Хасан Алиев', EMPS);
  assert.strictEqual(r.match, false);
});

test('«Сергей» — не наш', () => {
  const r = v.looksLikeOurEmployee('Сергей', EMPS);
  assert.strictEqual(r.match, false);
});

test('«Хас Александр» не ловится, если такого сотрудника нет', () => {
  const onlyOthers = [{ name: 'Морозов Иван' }, { name: 'Тапенов Асан' }];
  const r = v.looksLikeOurEmployee('Хас Александр', onlyOthers);
  assert.strictEqual(r.match, false);
});

/* ── levenshtein ─────────────────────────────────────────────────────── */

test('levenshtein: хас/хосе = 2', () => {
  assert.strictEqual(v.levenshtein('хас', 'хосе'), 2);
});

test('wordSimilar: хас ~ хосе', () => {
  assert.strictEqual(v.wordSimilar('хас', 'хосе'), true);
});

test('wordSimilar: иван ~ олег — не похожи', () => {
  assert.strictEqual(v.wordSimilar('иван', 'олег'), false);
});

/* ── транскрипт ──────────────────────────────────────────────────────── */

test('транскрипт с «Асгард» + «вам» — признаки внутреннего', () => {
  const r = v.transcriptLooksInternal('Алло, это Асгард-Сервис? Я вам звоню по поводу тендера');
  assert.strictEqual(r.internal, true);
});

test('обычный клиентский разговор — не внутренний', () => {
  const r = v.transcriptLooksInternal('Нам нужна промывка теплообменника, посчитайте пожалуйста');
  assert.strictEqual(r.internal, false);
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
