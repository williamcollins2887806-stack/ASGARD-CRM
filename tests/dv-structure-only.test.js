'use strict';
/**
 * dv-structure-only.test.js — в промпт идёт СТРУКТУРА таблицы, а не CSV.
 *
 * ── Что случилось (тендер 2138, 11.11.2026) ────────────────────────────────
 * «7. Форма тендерного предложения на 2027 г.» — 675 позиций в 7 приложениях
 * (368+148+84+30+5+4+36), 49 периодов. В БД текст лежит CSV-склейкой:
 * 787 строк вида `1,1,,теплообменник оборотной воды 2104L,1-Б,иловые ...`.
 *
 * В промпт уходили ОБА представления: эта простыня и компактный блок
 * `excel-structure.toPromptText()`. CSV доминировал по объёму и выглядел
 * «сырьём для анализа», поэтому модель вела себя как аналитик и вернула
 * 6–7 агрегатов по листам вместо 675 строк; суммы не совпали с файлом,
 * периоды потерялись (`period: null` у всех).
 *
 * ── Что проверяет этот тест ────────────────────────────────────────────────
 * Берёт РЕАЛЬНУЮ функцию сборки промпта (`buildDvPrompt`) и подаёт ей
 * документ в том виде, в каком он лежит в БД (CSV-выгрузка листов). Ждёт:
 *   1. CSV-мусора в промпте нет (ни строк `,,,,`, ни ячеек через запятую);
 *   2. все 675 наименований присутствуют;
 *   3. инструкция «не объединять» есть в системном промпте;
 *   4. промпт короче 120 000 символов;
 *   5. периоды не потеряны (в структуре есть 49 разных периодов).
 *
 * Запуск: node tests/dv-structure-only.test.js
 */
const assert = require('assert');
const ai = require('../src/services/mimir-tender-stages-ai');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── Генератор ведомости «как в 2138» ────────────────────────────────────────
// 7 приложений: 368 / 148 / 84 / 30 / 5 / 4 / 36 = 675 строк.
const APPENDIX_SIZES = [368, 148, 84, 30, 5, 4, 36];
const PERIODS = ['апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь',
  'ноябрь', 'декабрь', 'январь', 'февраль', 'март', 'I кв.', 'II кв.', 'III кв.', 'IV кв.'];
const FOULING = ['иловые отложения', 'отложения солей', 'коксовые отложения', 'нефтепродукты'];
const ZONES = ['1-Б', '1-В', '2-А', '3-Г'];

/** Наименования позиций — все РАЗНЫЕ, чтобы агрегация была видна сразу. */
function positionName(appendixNo, index) {
  return `${appendixNo === 4 ? 'межтрубное пространство' : 'теплообменник'} `
    + `поз. ${appendixNo}${String(index).padStart(3, '0')}-ПР`;
}

/**
 * Документ в том виде, в каком он лежит в БД: `=== Лист ===` + sheet_to_csv.
 *
 * Колонки важны — по ним excel-structure определяет поля:
 *   №ВД | № по ВД | Наименование | Цех | Характер отложений |
 *   Диаметр трубки, мм | Длина трубки, мм | Количество труб, шт | Период
 * Объёма колонкой нет: он считается из геометрии (трубки × длина), как в
 * Прил_1..2 реального файла.
 */
function buildDoc() {
  const parts = [];
  let total = 0;
  APPENDIX_SIZES.forEach((size, ai2) => {
    const appendixNo = ai2 + 1;
    const rows = [];
    rows.push(`Услуги по гидродинамической чистке — Приложение ${appendixNo},,,,,,,,,`);
    rows.push('№ВД,№ по ВД,Позиция,Наименование теплообменников,Цех,Характер отложений,'
      + 'Диаметр трубки, мм,Длина трубки, мм,Количество труб, шт,Период');
    for (let i = 1; i <= size; i += 1) {
      const period = PERIODS[(i + appendixNo) % PERIODS.length];
      const foul = FOULING[(i + appendixNo) % FOULING.length];
      const zone = ZONES[(i + appendixNo) % ZONES.length];
      // Диаметр/длина/трубки — реальные порядки: 18 мм, 6090 мм, 899 шт → 5475 п.м.
      const dn = [16, 18, 20, 25, 38][(i + appendixNo) % 5];
      const lenMm = [2500, 3500, 6000, 6090, 6170][(i + appendixNo) % 5];
      const tubes = 96 + ((i * 37) % 3400);
      rows.push(`${appendixNo},${i},,${positionName(appendixNo, i)},${zone},${foul},`
        + `${dn},${lenMm},${tubes},1, -   , -   , ${period} ,,,,`);
      total += 1;
    }
    parts.push(`=== Прил_${appendixNo} ===\n${rows.join('\n')}`);
  });
  // Итоговая ведомость-обёртка, как в файле: лист ТКП с перечнем приложений.
  const tkp = [
    'ФОРМА  ПРЕДЛОЖЕНИЯ,,,,,,,',
    '№ п/п,№ ведомости дефектов,Наименование услуг ,2027 г. ,,,,',
    '1,Приложение 1,Услуги по гидродинамической чистке внутренней поверхности трубок, -   ,,,,',
    '2,Приложение 2,Услуги по гидромеханической чистке внутренней поверхности трубок, -   ,,,,',
    ',,ИТОГО, -   ,,,,'
  ].join('\n');
  parts.unshift(`=== ТКП ===\n${tkp}`);
  return {
    text: parts.join('\n'),
    total,
    names: collectNames()
  };
}

/** Ожидаемые наименования — по тем же правилам, что в buildDoc. */
function collectNames() {
  const out = [];
  APPENDIX_SIZES.forEach((size, ai2) => {
    for (let i = 1; i <= size; i += 1) out.push(positionName(ai2 + 1, i));
  });
  return out;
}

const DOC = buildDoc();
const DOCS = [{
  original_name: '7. Форма тендерного предложения на 2027 г..xls',
  text: DOC.text
}];

// ── 1. Сборка промпта ───────────────────────────────────────────────────────
const BUILT = ai.buildDvPrompt({
  documents: DOCS,
  tz_text: 'Требования к производству работ: наряды-допуски, работа внутри аппаратов.',
  catalog: {
    categories: [{ code: 'tubes', title: 'Трубные пучки', methods_json: [{ code: 'gdo', label: 'ГДО' }] }],
    rates: []
  },
  history_block: '(истории нет)',
  warehouse_text: '(склада нет)'
});

check('структура разобрана: 675 строк', () => {
  assert.strictEqual(BUILT.structured.rows, 675,
    `строк в структуре ${BUILT.structured.rows}, а должно быть 675`);
});

check('периоды не потеряны: периоды таблицы доходят до промпта', () => {
  assert.ok(BUILT.structured.periods >= 16,
    `периодов ${BUILT.structured.periods} — структура не увидела периоды`);
  // В самом промпте периоды должны быть текстом, а не «—».
  assert.ok(/апрель/.test(BUILT.structureText), 'в структуре нет периода «апрель»');
  assert.ok(/октябрь/.test(BUILT.structureText), 'в структуре нет периода «октябрь»');
  // Ни одна строка таблицы не должна идти с пустым периодом, когда он есть в файле.
  const dataLines = BUILT.structureText.split('\n')
    .filter((ln) => ln.includes('теплообменник поз.'));
  const noPeriod = dataLines.filter((ln) => ln.split('|').slice(-2).join('|').trim() === '—|—');
  assert.strictEqual(noPeriod.length, 0,
    `${noPeriod.length} строк без периода, например: ${noPeriod[0]}`);
});

check('CSV-мусора в промпте НЕТ', () => {
  // Проверяем БЛОКИ ДАННЫХ, а не текст инструкций: в правилах есть запятые
  // («цех, период, диаметр»), а в шапке структуры — перечисление колонок
  // через «, ». Признак именно CSV-выгрузки — ПУСТЫЕ ячейки подряд: `,,`.
  const dataBlocks = [BUILT.structureText, BUILT.freeText];
  for (const [i, block] of dataBlocks.entries()) {
    const emptyCells = (block.match(/,,/g) || []).length;
    assert.strictEqual(emptyCells, 0,
      `в блоке данных #${i} ${emptyCells} фрагментов «,,» — пустые ячейки CSV`);
    // Строка-выгрузка листа: начинается с чисел/номера и содержит запятые.
    const csvRows = block.split('\n')
      .filter((ln) => /^\s*[\d.]+\s*,\s*\d+\s*,/.test(ln));
    assert.deepStrictEqual(csvRows.slice(0, 3), [],
      `в блоке данных #${i} ${csvRows.length} строк CSV-выгрузки, первая: ${JSON.stringify(csvRows[0])}`);
  }
  // В системном промпте ЦЕЛИКОМ не должно быть CSV-«хвостов» из пустых ячеек.
  assert.strictEqual((BUILT.system.match(/,,/g) || []).length, 0,
    'в системном промпте есть «,,» — CSV-выгрузка просочилась');
  // И ни одной строки-выгрузки листа: `1,1,,теплообменник ...`.
  assert.ok(!/1,1,,\s*теплообменник/.test(BUILT.system), 'CSV-строка Прил_1 в промпте');
});

check('все 675 наименований есть в промпте', () => {
  const missing = DOC.names.filter((n) => !BUILT.system.includes(n));
  assert.deepStrictEqual(missing.slice(0, 5), [],
    `не найдено ${missing.length} наименований из ${DOC.names.length}; первое: ${missing[0]}`);
});

check('в промпте есть инструкция «не объединять»', () => {
  // ── Формулировка изменена 18.11.2026 (D-421) ──────────────────────────
  // Раньше здесь стояло «Ты НЕ аналитик и НЕ сумматор». Эта роль мешала
  // читать МЕТОД работ из документа: модель переносила строки, не сверяя
  // «пескоструй» из ТЗ, и писала «механическая и химическая очистка».
  // Роль переписана («перенос + чтение метода»), но ЗАПРЕТЫ сохранены —
  // проверяем именно их, а не букву заголовка.
  assert.ok(/перенос\s*\+\s*чтение метода|Переноси строки построчно/i.test(BUILT.system),
    'нет роли «перенос строк»');
  assert.ok(/ЗАПРЕЩЕНО объединять позиции/i.test(BUILT.system),
    'нет запрета объединять позиции');
  assert.ok(/368 строк — в JSON должно быть 368 позиций/i.test(BUILT.system),
    'нет правила «N строк → N позиций»');
  assert.ok(/Одна строка таблицы = одна позиция/i.test(BUILT.system),
    'нет правила «одна строка = одна позиция»');
  assert.ok(/ЗАПРЕЩЕНО считать суммы/i.test(BUILT.system),
    'нет запрета считать суммы');
  assert.ok(/перенеси его в `period` БУКВАЛЬНО/i.test(BUILT.system),
    'нет правила про период');
  assert.ok(/incomplete:\s*true/i.test(BUILT.system) || /`incomplete`:\s*true/i.test(BUILT.system)
    || /incomplete"\s*:\s*true/i.test(BUILT.system),
    'нет правила про incomplete вместо агрегации');
});

check('промпт короче 120 000 символов', () => {
  assert.ok(BUILT.system.length < 120000,
    `промпт ${BUILT.system.length} симв. — больше лимита`);
});

check('структура идёт ПЕРВОЙ (данные), свободный текст — второй', () => {
  const atStructure = BUILT.system.indexOf('ПОЗИЦИИ ИЗ ТАБЛИЦ');
  const atTz = BUILT.system.indexOf('Требования к производству работ');
  assert.ok(atStructure >= 0, 'блока структуры нет в промпте');
  assert.ok(atTz > atStructure, `ТЗ раньше структуры: structure@${atStructure}, tz@${atTz}`);
});

// ── 2. Свободный текст: Excel не должен попасть туда дважды ─────────────────
check('free_text не дублирует таблицу (Excel исключён)', () => {
  assert.ok(!/Прил_1/.test(BUILT.freeText),
    'CSV-выгрузка листа попала в свободный текст');
  assert.ok(BUILT.freeText.length < 20000,
    `свободный текст ${BUILT.freeText.length} симв. — таблица не отсечена`);
});

// ── 3. Токен-бюджет: 673 позиции НЕ влезают в один вызов ─────────────────────
check('ai-call-budget: 673 позиции режутся на порции (предел провайдера ~46k)', () => {
  // ИЗМЕРЕНО 12.11.2026: одна позиция ДВ = ~151 токен (483 симв.), а не 50,
  // как считалось раньше. 673 × 151 ≈ 101 тыс. токенов при фактическом
  // пределе ответа ~46k. Пока бюджет верил в 128k «по паспорту модели»,
  // нарезка не включалась, модель обрывалась, и прод #2138 дал 115 позиций
  // из 673. Этот тест фиксирует измеренное поведение, а не догадку.
  const budget = require('../src/services/ai-call-budget');
  const plan = budget.planCall({
    expectedPositions: Math.ceil(673 * 1.15),
    chars: BUILT.system.length,
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });
  assert.strictEqual(plan.chunk, true,
    `673 позиции не должны влезать одним вызовом: ${plan.reason}`);
  assert.ok(/не влезает/.test(plan.reason), 'причина не про размер ответа: ' + plan.reason);
  assert.ok(plan.output.needed > plan.output.modelCap,
    `нужно ${plan.output.needed} при пределе ${plan.output.modelCap}`);
  assert.ok(plan.output.modelCap <= 48000,
    `предел модели ${plan.output.modelCap} выше измеренного предела провайдера (46k)`);
});

check('ai-call-budget: маленькая ведомость по-прежнему одним вызовом', () => {
  const budget = require('../src/services/ai-call-budget');
  const plan = budget.planCall({ expectedPositions: 40, chars: 20000, model: 'deepseek/deepseek-v4.1-flash-1017' });
  assert.strictEqual(plan.chunk, false, 'мелкая ведомость не должна резаться: ' + plan.reason);
});

// ── 4. Ожидание считается по структуре, а не по table_positions ─────────────
check('estimateExpectedForSelection видит 675 строк в структуре', () => {
  const est = ai.estimateExpectedForSelection(DOCS);
  assert.ok(est.rows >= 600,
    `ожидание ${est.rows} — структура не учтена (table_positions в БД = 0)`);
});

// ── 5. Нарезка режет СТРОКИ СТРУКТУРЫ, а не символы CSV ────────────────────
check('нарезка идёт по строкам таблицы и покрывает все 675', () => {
  const chunks = ai.chunkStructureRows(BUILT.structured, 250);
  assert.ok(chunks.length >= 3, `порций ${chunks.length}, ожидалось >= 3`);
  const rows = chunks.reduce((s, c) => s + c.text.split('\n').length, 0);
  assert.strictEqual(rows, 675, `в порциях ${rows} строк вместо 675`);
  assert.ok(!/,,,/.test(chunks[0].text), 'в порции CSV-мусор');
  assert.ok(chunks.every((c) => c.text.split('\n').every((ln) => (ln.match(/,/g) || []).length < 3)),
    'порция содержит CSV-строки');
});

// ── 6. Документ без таблицы не ломает сборку ───────────────────────────────
check('документ без таблицы: промпт собирается, структура пустая', () => {
  const b = ai.buildDvPrompt({
    documents: [{ original_name: 'ТЗ.pdf', text: 'Промывка котла К-1, объём 2 м3, отложения кальций.' }],
    tz_text: 'Промывка котла',
    catalog: { categories: [], rates: [] }
  });
  assert.strictEqual(b.structured.rows, 0, 'нашли таблицу в текстовом ТЗ');
  assert.ok(/таблиц с объёмами не найдено/.test(b.structureText), 'нет честной пометки об отсутствии таблицы');
  assert.ok(/Промывка котла К-1/.test(b.system), 'текстовое ТЗ потерялось');
});

// ── 7. Больше 900 строк: хвост не теряется и нет пометки «обрезано» ────────
check('ведомость >900 строк: все строки в промпте, пометки обрезки нет', () => {
  const rows = ['=== Прил_1 ===', '№,Наименование,Объём,Ед. изм.,Цех,Период'];
  for (let i = 1; i <= 1200; i += 1) {
    rows.push(`${i},Очистка оборудования поз. ${i},${100 + i},м3,1-Б,апрель,,,,`);
  }
  const b = ai.buildDvPrompt({
    documents: [{ original_name: 'Приложение 1.xls', text: rows.join('\n') }],
    tz_text: '—',
    catalog: { categories: [], rates: [] }
  });
  assert.strictEqual(b.structured.rows, 1200, `строк ${b.structured.rows}`,
    'не все строки разобраны');
  assert.ok(b.structureText.includes('поз. 1200'), 'последняя строка потерялась');
  assert.ok(!/ещё \d+ позиц/.test(b.structureText),
    'в данных осталась пометка «… ещё N позиций (обрезано)» — модель решит, что дальше пусто');
});

// ── 8. Маленькое приложение не схлопывается с большим ─────────────────────
check('маленькое приложение не считается копией большого', () => {
  // Ловушка compareLists: похожесть = совпало / min(размеры), поэтому
  // приложение из 5 позиций, чьи объёмы входят в большое, давало ratio 1
  // и терялось как «копия». На 2138 так пропадали Прил_5 и Прил_6.
  const big = ['=== Прил_1 ===', '№,Наименование,Объём,Ед. изм.,Цех,Период'];
  for (let i = 1; i <= 300; i += 1) {
    big.push(`${i},Аппарат ${i},${100 + i},п.м,1-Б,апрель,,,,`);
  }
  const small = ['=== Прил_6 ===', '№,Наименование,Объём,Ед. изм.,Цех,Период'];
  for (let i = 1; i <= 5; i += 1) {
    // Те же объёмы и период, что в большом перечне, — «подмножество».
    small.push(`${i},Арматура ${i},${100 + i},п.м,1-Б,апрель,,,,`);
  }
  const b = ai.buildDvPrompt({
    documents: [
      { original_name: 'Приложение 1.xls', text: big.join('\n') },
      { original_name: 'Приложение 6.xls', text: small.join('\n') }
    ],
    tz_text: '—',
    catalog: { categories: [], rates: [] }
  });
  assert.strictEqual(b.structured.rows, 305,
    `строк ${b.structured.rows} вместо 305 — маленькое приложение схлопнулось с большим`);
  assert.ok(b.structureText.includes('Арматура 5'), 'позиция маленького приложения потерялась');
});

console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
process.exit(fail ? 1 : 0);
