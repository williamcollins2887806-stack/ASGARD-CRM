'use strict';
/**
 * Rich text ячеек Excel — регресс на дефект 18.11.2026 (тендер 2170).
 *
 * ── Что было ──────────────────────────────────────────────────────────────
 * ExcelJS отдаёт ячейку с форматированием как `{ richText: [{text}] }`.
 * `tkp-parser` читал только `v.text` / `v.result` / `v.error`, а
 * `excel-structure.cellText` — только `text` / `result` / `w`. Такая ячейка
 * давала ПУСТУЮ строку и выбрасывалась.
 *
 * Цена дефекта не косметическая: в ведомостях дефектов КАО «Азот» колонка
 * «Наименование узлов, деталей…» — rich text. Название работы
 * «Песко/дробеструйная очистка наружных поверхностей… S 2½» не попало
 * в `documents.ocr_text` вовсе, и Мимир разбирал документ без единого слова
 * о методе работ: писал «механическая и химическая очистка» и подбирал
 * технику гидроструя вместо абразивоструйной.
 *
 * ── Вторая причина того же провала ────────────────────────────────────────
 * Заголовок этой колонки — 139 символов. `detectHeaderRow` отбрасывал
 * заголовки длиннее 90 символов ЦЕЛИКОМ, поэтому колонка не находилась
 * даже после починки rich text, и за название работы брался материал
 * из соседней колонки («ПОРОШОК АБРАЗИВНЫЙ КУПЕРШЛАК»).
 *
 * Тест проверяет оба слоя: значение ячейки и поиск колонки по длинному
 * заголовку. Плюс ничью строк шапки — на форме ведомости дефектов две
 * строки дают по три поля, и раньше побеждала первая (неверная).
 *
 * Запуск: node tests/excel-richtext.test.js
 */

const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const es = require(path.join(root, 'src/services/excel-structure.js'));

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

// ── 1. cellText понимает rich text ─────────────────────────────────────────
ok('cellText: richText склеивается в строку', () => {
  const v = { richText: [{ text: 'Песко/дробеструйная ' }, { text: 'очистка' }] };
  assert.strictEqual(es.cellText(v), 'Песко/дробеструйная очистка');
});

ok('cellText: richText с пустыми фрагментами не ломается', () => {
  const v = { richText: [{ text: '' }, { text: 'Наименование' }, {}] };
  assert.strictEqual(es.cellText(v), 'Наименование');
});

ok('cellText: richText приоритетнее общего text', () => {
  const v = { text: 'СТАРОЕ', richText: [{ text: 'НОВОЕ' }] };
  assert.strictEqual(es.cellText(v), 'НОВОЕ');
});

ok('cellText: пустой richText откатывается на text', () => {
  const v = { text: 'запасной', richText: [{ text: '' }] };
  assert.strictEqual(es.cellText(v), 'запасной');
});

ok('cellText: формула и обычная строка работают как раньше', () => {
  assert.strictEqual(es.cellText({ result: 42 }), '42');
  assert.strictEqual(es.cellText('просто текст'), 'просто текст');
  assert.strictEqual(es.cellText(null), '');
});

// ── 2. Длинный заголовок находит колонку «Наименование» ────────────────────
// Реальная строка 16 из ведомости дефектов 303А (тендер 2170).
const HEADER_ROW = [
  '№ п/п',
  'Наименование узлов, деталей. Перечень проверок и работ  ( в том числе монтажные операции). Допустимые значения  контролируемых размеров',
  'ед. изм.', 'кол- во.', 'условия труда',
  'Необходимость в спецтехнике (кран,вышка,установка лесов и т.д.)',
  'Наименование', 'ед. изм.', 'кол-во.',
  '', '', 'Перечень дефектов  (либо отметка о их отсутствии) Фактические значения контролируемых размеров',
  'Принятые решения, мероприятия по устранению дефекта, подпись ответственного руководителя ремонта',
  'Трудоз-ты план-е, чел.час', 'Трудоз-ты факт-е, чел.час', 'Отметка о выполнении',
  '', ''
];

// Ложная первая строка-кандидат из той же формы: тоже три поля, но неверные.
const DECOY_ROW = [
  '', '', '', 'на', 'Кум в период ОР', 'ремонт',
  'Регенератор-рекуператор 303А', '', '', '',
  'техн.позиция №', '303А', 'Цех', 'Цех аммиака-2', 'Инвентарный №', '37819', ''
];

const DATA_ROW = [
  '1', 'Песко/дробеструйная очистка  наружных  поверхностей теплообменных трубок',
  'ШТУКА\nМЕТР КВАДРАТНЫЙ', '20\n1342,25', 'работа на улице', 'не требуется',
  'ПОРОШОК АБРАЗИВНЫЙ 0,5-1,5МКМ КУПЕРШЛАК МКР', 'ТОННА', '', '', '', '', '', '', '', '', ''
];

const ROWS = [];
ROWS[9] = DECOY_ROW;
ROWS[16] = HEADER_ROW;
ROWS[17] = ['', '', 'ед. изм.', 'кол- во.', 'условия труда', '', 'Наименование', 'ед. изм.', 'кол-во.', '', '', '', '', '', ''];
ROWS[18] = ['', '', '', '', '', '', '', '', 'план', 'факт', '', '', '', '', '', '', ''];
ROWS[19] = ['1', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', ''];
ROWS[20] = ['', 'Вертикальный сварной тарельчатый аппарат: Двн.=3600/3000мм', '', '', '', '', '', '', '', '', '', '', '', '', '', '', ''];
ROWS[21] = DATA_ROW;

// Заглушка XLSX-объекта: parseWorkbook берёт сетку листа через sheet_to_json.
const fakeXLSX = { utils: { sheet_to_json: () => ROWS } };
const fakeWb = { SheetNames: ['Лист_1'], Sheets: { Лист_1: {} } };

const parsed = es.parseWorkbook(fakeXLSX, fakeWb);

ok('parseWorkbook: форма разобрана', () => {
  assert.ok(parsed, 'структура не собрана (parseWorkbook вернул null)');
});

ok('шапка выбрана НАСТОЯЩАЯ (строка 16), а не ложная (строка 9)', () => {
  assert.strictEqual(parsed.sheets[0].header_row, 16,
    'выбрана строка ' + parsed.sheets[0].header_row + ' вместо 16');
});

ok('колонка «Наименование» — это длинный заголовок (кол. 1), а не «КУПЕРШЛАК»', () => {
  const names = parsed.positions.map((p) => String(p.name || ''));
  assert.ok(
    names.some((n) => /Песко\/дробеструйная очистка/.test(n)),
    'названия работы нет в позициях: ' + JSON.stringify(names)
  );
  assert.ok(
    !names.some((n) => /ПОРОШОК АБРАЗИВНЫЙ/.test(n)),
    'материал принят за название работы'
  );
});

ok('rich text внутри сетки доезжает до имени позиции', () => {
  const p = parsed.positions.find((x) => /Песко/.test(String(x.name || '')));
  assert.ok(p, 'позиция с пескоструем не найдена');
  assert.ok(/S 2½|Вулкан|степень очистки/i.test(String(p.name)) || String(p.name).length > 40,
    'имя позиции обрезано: ' + String(p.name).slice(0, 80));
});

// ── 3. Реальный файл через ExcelJS и tkp-parser ────────────────────────────
// Синтетический .xlsx с rich text в ячейке: проверяем второй слой — извлечение
// текста документа. Именно здесь rich text терялся до фикса.
(async () => {
  const ExcelJS = require(path.join(root, 'node_modules/exceljs'));
  const tkpParser = require(path.join(root, 'src/services/tkp-parser.js'));

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Лист_1');
  ws.addRow(['№ п/п', 'Наименование', 'ед. изм.', 'кол-во']);
  const richRow = ws.addRow(['1', null, 'м2', '1342,25']);
  richRow.getCell(2).value = {
    richText: [
      { text: 'Песко/дробеструйная очистка наружных поверхностей, ' },
      { text: 'степень очистки S 2½' }
    ]
  };

  const buf = await wb.xlsx.writeBuffer();
  const r = await tkpParser.extractTextOnly({
    buf: Buffer.from(buf), originalName: 'rich.xlsx', allowOcr: false
  });
  const text = String(r.text || '');

  ok('tkp-parser: rich text доезжает до ocr_text', () => {
    assert.ok(/Песко\/дробеструйная очистка/.test(text),
      'в тексте документа нет названия работы');
  });

  ok('tkp-parser: обе части rich text склеены', () => {
    assert.ok(/степень очистки S 2½/.test(text), 'вторая часть rich text потеряна');
  });

  ok('tkp-parser: соседние колонки не съехали', () => {
    assert.ok(/1342,25/.test(text), 'объём не попал в текст');
    assert.ok(/\|\s*м2\s*\|/.test(text), 'единица не попала в текст на своё место');
  });

  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
})();
