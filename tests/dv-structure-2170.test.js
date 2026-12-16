'use strict';
/**
 * Структурный вход ДВ: ведомость не должна теряться, а разные аппараты —
 * схлопываться. Регресс на дефект 18.11.2026 (тендер 2170, КАО «Азот»).
 *
 * ── Что было (три потери в одной цепочке) ─────────────────────────────────
 * 1. `isAggregateSheet` считал лист «итоговой сводкой», если у него нет ни
 *    одной строки с объёмом, но есть хоть одна с часами. В форме ведомости
 *    дефектов часы стоят в шапке («Исполнитель: Подрядчик 1 чел/час») —
 *    и лист с реальными работами выбрасывался из структуры.
 * 2. `freeDocsToText` исключал документ из свободного текста по факту
 *    `structureOf(d) != null`, то есть по любой разобранной таблице.
 *    Вместе с (1) документ исчезал из промпта ЦЕЛИКОМ.
 * 3. `buildStructuredInput` схлопывал ведомости на 303А и 303Б как копии:
 *    работа описана одним текстом, объём одинаковый (1342,25 м²).
 *    В разборе оставалась одна позиция вместо двух.
 *
 * Запуск: node tests/dv-structure-2170.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const ai = require(path.join(root, 'src/services/mimir-tender-stages-ai.js'));

let checks = 0;
function ok(name, fn) {
  try {
    fn();
    checks += 1;
    console.log('  ok   ' + name);
  } catch (e) {
    console.error('  FAIL ' + name + ' — ' + e.message);
    process.exitCode = 1;
  }
}

// ── Фикстуры: две ведомости дефектов, одна работа, разные аппараты ─────────
const WORK = 'Песко/дробеструйная очистка  наружных  поверхностей теплообменных трубок '
  + 'встроенных теплообменников с северной стороны аппарата в кол- ве 20шт. '
  + 'Степень очистки S 2½ (стандарт ИСО 8501-1-2014).';

function defectStatement(tag, inv) {
  return [
    ' | | | | | | ВЕДОМОСТЬ ДЕФЕКТОВ № | Аз-00139353',
    ' | | | на | Кум в период ОР | ремонт | Регенератор-рекуператор ' + tag
      + ' | | техн.позиция № | ' + tag + ' | Цех | Цех аммиака-2 | Инвентарный № | ' + inv,
    ' | | | | ремонт начат | 05.07.2027 | ремонт окончен | 12.08.2027',
    'Исполнитель: | Подрядчик | 1 | чел/час',
    '№ п/п | Наименование узлов, деталей | ед. изм. | кол- во. | условия труда | Наименование | ед. изм. | кол-во.',
    '1 | ' + WORK + ' | ШТУКА МЕТР КВАДРАТНЫЙ | 20 1342,25 | работа на улице | ПОРОШОК АБРАЗИВНЫЙ КУПЕРШЛАК МКР | ТОННА',
    '2 | Уборка отработанного купершлака и мусора по окончании работ | ЧАС | 16 | работа на улице'
  ].join('\n');
}

// Структура «как из парсера»: позиции без объёма + одна строка с часами
// (именно так выглядела форма до починки шапки).
function parsedNoVolume(mh) {
  return {
    positions: [
      { name: 'Проконтролировал: ФИО, подпись ответственного руководителя работ', volume: null, unit: null, mh: null },
      { name: '12', volume: null, unit: null, mh: null },
      { name: 'ПОРОШОК АБРАЗИВНЫЙ 0,5-1,5МКМ КУПЕРШЛАК МКР', volume: null, unit: null, mh: null },
      { name: 'Уборка отработанного купершлака', volume: null, unit: null, mh: mh }
    ],
    sheets: [{ name: 'Лист_1', rows: 38, positions: 4 }],
    stats: { sheets: 1, positions: 4, with_volume: 0, periods: 0 }
  };
}

// ── 1. Сводка больше не съедает ведомость ─────────────────────────────────
// Внутренняя функция: проверяем через публичное поведение buildStructuredInput
// с подставленной структурой (документ со свойством structure).
function docWithStructure(name, text, parsed) {
  return { original_name: name, text, structure: parsed };
}

ok('лист «сводка» с 1 строкой часов НЕ отбрасывается как итоги', () => {
  const doc = docWithStructure('303A.xlsx', defectStatement('303А', '37819'), parsedNoVolume(1));
  const out = ai.buildStructuredInput([doc]);
  assert.strictEqual(out.entries.length, 1,
    'ведомость выброшена: entries = ' + out.entries.length);
});

ok('настоящая сводка (много часов, нет работ) по-прежнему отбрасывается', () => {
  const summary = {
    positions: [
      { name: 'Итого по котлу 1', volume: null, unit: null, mh: 28354 },
      { name: 'Итого по котлу 2', volume: null, unit: null, mh: 28079 },
      { name: 'Итого по котлу 3', volume: null, unit: null, mh: 27826 }
    ],
    sheets: [{ name: 'Реестр', rows: 4, positions: 3 }],
    stats: { sheets: 1, positions: 3, with_volume: 0 }
  };
  const doc = docWithStructure('Реестр.xlsx', 'Итого по котлам 28354 28079 27826', summary);
  const out = ai.buildStructuredInput([doc]);
  assert.strictEqual(out.entries.length, 0,
    'итоговая сводка попала в позиции: entries = ' + out.entries.length);
});

ok('ведомость дефектов отменяет вердикт «сводка» даже при многих часах', () => {
  const parsed = {
    positions: [
      { name: 'Ведомость дефектов № Аз-00139353', volume: null, unit: null, mh: 12 },
      { name: 'степень очистки S 2½', volume: null, unit: null, mh: 8 },
      { name: 'перечень работ по аппарату', volume: null, unit: null, mh: 5 }
    ],
    sheets: [{ name: 'Лист_1', rows: 20, positions: 3 }],
    stats: { sheets: 1, positions: 3, with_volume: 0 }
  };
  const doc = docWithStructure('303A.xlsx', 'ведомость дефектов степень очистки', parsed);
  const out = ai.buildStructuredInput([doc]);
  assert.strictEqual(out.entries.length, 1, 'документ с признаками ведомости выброшен');
});

// ── 2. Разные аппараты — не копии ─────────────────────────────────────────
const stmtA = defectStatement('303А', '37819');
const stmtB = defectStatement('303Б', '37818');
const parsedA = parsedNoVolume(9);
const parsedB = parsedNoVolume(9);

ok('ведомости на 303А и 303Б — ДВА документа, а не копия', () => {
  const docs = [
    docWithStructure('303A.xlsx', stmtA, parsedA),
    docWithStructure('303B.xlsx', stmtB, parsedB)
  ];
  const out = ai.buildStructuredInput(docs);
  assert.strictEqual(out.entries.length, 2,
    'аппараты схлопнуты: entries = ' + out.entries.length + ' (ожидалось 2)');
});

ok('копия одного и того же документа всё равно схлопывается', () => {
  const docs = [
    docWithStructure('303A.xlsx', stmtA, parsedA),
    docWithStructure('303A (копия).xlsx', stmtA, parsedNoVolume(9))
  ];
  const out = ai.buildStructuredInput(docs);
  assert.strictEqual(out.entries.length, 1,
    'копия не схлопнулась: entries = ' + out.entries.length);
});

ok('нет тегов аппарата — работают старые правила (копия схлопывается)', () => {
  const noTag = 'Наименование | объём | ед\nЧистка ёмкости | 100 | м3';
  const docs = [
    docWithStructure('a.xlsx', noTag, parsedNoVolume(9)),
    docWithStructure('b.xlsx', noTag, parsedNoVolume(9))
  ];
  const out = ai.buildStructuredInput(docs);
  assert.strictEqual(out.entries.length, 1, 'без тегов копии должны схлопываться');
});

// ── 3. Документ без объёмов не исчезает из свободного текста ──────────────
ok('документ с пустой структурой остаётся в свободном тексте', () => {
  const prompt = ai.buildDvPrompt({
    documents: [docWithStructure('303A.xlsx', stmtA, parsedNoVolume(9))],
    tz_text: 'Чистка теплообменников',
    catalog: { categories: [], rates: [] }
  });
  assert.ok(/Песко\/дробеструйная|ПОРОШОК АБРАЗИВНЫЙ/.test(prompt.freeText),
    'текст документа пропал из свободного блока промпта');
});

ok('документ с объёмами в структуре в свободный текст не дублируется', () => {
  const withVol = {
    positions: [
      { name: 'Чистка аппарата', volume: 100, unit: 'м2', mh: 10 },
      { name: 'Чистка второго', volume: 50, unit: 'м2', mh: 5 }
    ],
    sheets: [{ name: 'Лист_1', rows: 10, positions: 2 }],
    stats: { sheets: 1, positions: 2, with_volume: 2 }
  };
  const prompt = ai.buildDvPrompt({
    documents: [docWithStructure('vor.xlsx', 'УНИКАЛЬНЫЙ_МАРКЕР_ВОРА Чистка аппарата 100 м2', withVol)],
    tz_text: 'тз',
    catalog: { categories: [], rates: [] }
  });
  assert.ok(!/УНИКАЛЬНЫЙ_МАРКЕР_ВОРА/.test(prompt.freeText),
    'табличный документ с объёмами продублирован в свободный текст');
});

console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
