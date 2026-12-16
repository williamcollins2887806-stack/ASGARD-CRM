'use strict';
/**
 * Тест слияния ответов ИИ и человека.
 *
 * Проверяет ТРИ ГЛАВНЫХ ПРАВИЛА (требование заказчика):
 *   1. пустое поле -> ИИ заполняет
 *   2. совпадает   -> не трогает
 *   3. расходится  -> НЕ перезаписывает, кладёт в conflicts
 *
 * Плюс: не выдумывает, не уверен — не трогает, чужой qid игнорирует.
 */
const assert = require('assert');
const q = require('../src/services/questionnaire');
const owner = require('../src/services/questionnaire-owner');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); pass++; }
  catch (e) { console.log('FAIL ' + name + ' -> ' + e.message); fail++; }
}

// Мини-шаблон: три вопроса разных типов
const TEMPLATE = {
  code: 'T',
  blocks: [
    { index: 0, title: 'Блок', items: [
      { qid: 'b0q0', text: 'Город', kind: 'line' },
      { qid: 'b0q1', text: 'Котлов', kind: 'num' },
      { qid: 'b0q2', text: 'Тип', kind: 'choice', options: ['Паровой', 'Водогрейный'] },
    ]},
  ],
};

const baseFill = (answers) => ({ id: 1, answers: answers || {}, ai_filled: {}, ai_suggested: {}, conflicts: [] });

/* ── 1. пустое заполняется ───────────────────────────────────────────── */
test('пустое поле заполняется ИИ', () => {
  const r = q.mergeAiAnswers(baseFill({}), TEMPLATE, {
    b0q0: { value: 'Киров', quote: 'мы в Кирове' },
  });
  assert.strictEqual(r.answers.b0q0, 'Киров');
  assert.strictEqual(r.changed, 1);
  assert.strictEqual(r.conflictsAdded, 0);
  assert.ok(r.aiFilled.b0q0, 'должен быть помечен как заполненный ИИ');
  assert.strictEqual(r.aiFilled.b0q0.quote, 'мы в Кирове');
});

/* ── 2. совпадение не трогаем ────────────────────────────────────────── */
test('совпадающее значение не перезаписывается', () => {
  const r = q.mergeAiAnswers(baseFill({ b0q0: 'Киров' }), TEMPLATE, {
    b0q0: { value: 'Киров' },
  });
  assert.strictEqual(r.answers.b0q0, 'Киров');
  assert.strictEqual(r.changed, 0);
  assert.strictEqual(r.conflictsAdded, 0);
  assert.deepStrictEqual(r.conflicts, []);
});

test('совпадение по регистру и ё/е тоже считается согласием', () => {
  const r = q.mergeAiAnswers(baseFill({ b0q0: 'КИРОВ' }), TEMPLATE, {
    b0q0: { value: 'киров' },
  });
  assert.strictEqual(r.conflictsAdded, 0);
});

test('число "4" и "4 котла" — согласие, не конфликт', () => {
  const r = q.mergeAiAnswers(baseFill({ b0q1: '4' }), TEMPLATE, {
    b0q1: { value: '4 котла' },
  });
  assert.strictEqual(r.conflictsAdded, 0);
});

/* ── 3. расхождение НЕ перезаписывается ──────────────────────────────── */
test('расхождение не перезаписывает человека, кладётся в conflicts', () => {
  const r = q.mergeAiAnswers(baseFill({ b0q0: '2014, чистили в 2023' }), TEMPLATE, {
    b0q0: { value: '2022', quote: 'в двадцать втором году' },
  });
  assert.strictEqual(r.answers.b0q0, '2014, чистили в 2023', 'человека НЕ трогаем');
  assert.strictEqual(r.conflictsAdded, 1);
  assert.strictEqual(r.conflicts[0].qid, 'b0q0');
  assert.strictEqual(r.conflicts[0].human, '2014, чистили в 2023');
  assert.strictEqual(r.conflicts[0].ai, '2022');
  assert.strictEqual(r.conflicts[0].quote, 'в двадцать втором году');
  assert.ok(r.aiSuggested.b0q0, 'предложение ИИ сохранено отдельно');
});

/* ── 4. не выдумывает ────────────────────────────────────────────────── */
test('пустое значение ИИ не пишется', () => {
  const r = q.mergeAiAnswers(baseFill({}), TEMPLATE, {
    b0q0: { value: '' },
    b0q1: { value: '   ' },
  });
  assert.strictEqual(r.changed, 0);
  assert.ok(!('b0q0' in r.answers));
});

test('неуверенный ответ не применяется', () => {
  const r = q.mergeAiAnswers(baseFill({}), TEMPLATE, {
    b0q0: { value: 'Казань', confident: false },
  });
  assert.strictEqual(r.changed, 0);
  assert.strictEqual(r.conflictsAdded, 0);
});

test('чужой qid (нет в шаблоне) игнорируется', () => {
  const r = q.mergeAiAnswers(baseFill({}), TEMPLATE, {
    b99q99: { value: 'мусор' },
  });
  assert.strictEqual(r.changed, 0);
  assert.ok(!('b99q99' in r.answers));
});

/* ── 5. смешанный случай ─────────────────────────────────────────────── */
test('смесь: одно заполнить, одно согласие, одно конфликт', () => {
  const r = q.mergeAiAnswers(
    baseFill({ b0q0: 'Киров', b0q1: '4' }),
    TEMPLATE,
    {
      b0q0: { value: 'Киров' },          // согласие
      b0q1: { value: '6' },              // конфликт: было 4, ИИ говорит 6
      b0q2: { value: 'Водогрейный' },    // пустое -> заполнить
    }
  );
  assert.strictEqual(r.answers.b0q0, 'Киров');
  assert.strictEqual(r.answers.b0q1, '4', 'конфликтное поле не изменилось');
  assert.strictEqual(r.answers.b0q2, 'Водогрейный', 'пустое заполнено');
  assert.strictEqual(r.changed, 1);
  assert.strictEqual(r.conflictsAdded, 1);
});

/* ── 6. проценты ─────────────────────────────────────────────────────── */
test('процент заполнения', () => {
  assert.strictEqual(q.completionPct(TEMPLATE, {}), 0);
  assert.strictEqual(q.completionPct(TEMPLATE, { b0q0: 'a' }), 33);
  assert.strictEqual(q.completionPct(TEMPLATE, { b0q0: 'a', b0q1: 'b', b0q2: 'c' }), 100);
});

test('статус: неполный — draft, полный — complete', () => {
  assert.strictEqual(q.computeStatus(TEMPLATE, { b0q0: 'a' }), 'draft');
  assert.strictEqual(q.computeStatus(TEMPLATE, { b0q0: 'a', b0q1: 'b', b0q2: 'c' }), 'complete');
});

/* ── 7. владелец листа ───────────────────────────────────────────────── */
const SEGS_NO_TRANSFER = [
  { start: 0, end: 5, speaker: 0, channel: 'L' },
  { start: 1, end: 4, speaker: 1, channel: 'R' },
];
const SEGS_AFTER_TRANSFER = [
  { start: 0, end: 5, speaker: 0, channel: 'L' },
  { start: 1, end: 4, speaker: 1, channel: 'R' },
  { start: 31, end: 40, speaker: 0, channel: 'L' },
  { start: 32, end: 45, speaker: 2, channel: 'R', transfer_speaker: true },
];

test('владелец: без перевода — ответивший', () => {
  const r = owner.resolveOwner({
    segments: SEGS_NO_TRANSFER,
    transfers: [],
    firstAnsweredBy: 3460,
  });
  assert.strictEqual(r.userId, 3460);
});

test('владелец: перевёл и второй говорил — второй', () => {
  const r = owner.resolveOwner({
    segments: SEGS_AFTER_TRANSFER,
    transfers: [{ atSec: 30, userId: 3475, name: 'Морозов' }],
    firstAnsweredBy: 3460,
  });
  assert.strictEqual(r.userId, 3475);
  assert.ok(r.segmentsAfterTransfer > 0);
});

test('владелец: перевёл, но после перевода тишина — первый', () => {
  const r = owner.resolveOwner({
    segments: SEGS_NO_TRANSFER,           // реплики только до 5 с
    transfers: [{ atSec: 30, userId: 3475, name: 'Морозов' }],
    firstAnsweredBy: 3460,
  });
  assert.strictEqual(r.userId, 3460, 'перевод не состоялся — остаётся ответивший');
});

test('владелец: никто не говорил — владельца нет', () => {
  const r = owner.resolveOwner({
    segments: [],
    transfers: [{ atSec: 10, userId: 3475, name: 'Морозов' }],
    firstAnsweredBy: 3460,
  });
  assert.strictEqual(r.userId, null, 'заявка должна уйти в маркетплейс');
});

test('владелец: время перевода неизвестно — не гадаем', () => {
  const r = owner.resolveOwner({
    segments: SEGS_AFTER_TRANSFER,
    transfers: [{ userId: 3475, name: 'Морозов' }],   // без at/atSec
    firstAnsweredBy: 3460,
  });
  assert.strictEqual(r.userId, 3460);
});

console.log('');
console.log(`Итог: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
