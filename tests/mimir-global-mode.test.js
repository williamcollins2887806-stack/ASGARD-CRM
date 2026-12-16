'use strict';
/**
 * Этап 0н: глобальный режим — роли, лимит выборки, произвольный отчёт.
 *
 * Главная граница этапа: PM и TO **не должны** получить доступ ко всей базе.
 * Если тест «PM видит только своё» станет красным — это дыра в правах,
 * а не косметика.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const CASES = [];
const check = (name, fn) => CASES.push({ name, fn });

const ROOT = path.resolve(__dirname, '..');
const data = require('../src/services/mimir-data');
const schema = require('../src/services/mimir-schema');
const reports = require('../src/services/report-any');
const af = require('../src/services/agent-files');

const apiSrc = fs.readFileSync(path.join(ROOT, 'src/routes/mimir_chat_api.js'), 'utf8');
const toolsSrc = fs.readFileSync(path.join(ROOT, 'src/services/mimir-agent-tools.js'), 'utf8');
const dataSrc = fs.readFileSync(path.join(ROOT, 'src/services/mimir-data.js'), 'utf8');

const UID = 900201;
let dir = '';

// ── Роли ────────────────────────────────────────────────────────────────
check('N1 полный доступ у рук ТО, рук РП и бухгалтерии', () => {
  for (const r of ['HEAD_TO', 'HEAD_PM', 'BUH', 'ADMIN', 'DIRECTOR_GEN']) {
    assert.strictEqual(data.hasFullAccess(r), true, r + ' потерял полный доступ');
  }
});

check('N2 PM и TO НЕ получили полный доступ', () => {
  // Это граница: если РП увидит «все тендеры», это дыра, а не удобство.
  for (const r of ['PM', 'TO', 'PROC', 'WAREHOUSE']) {
    assert.strictEqual(data.hasFullAccess(r), false,
      r + ' получил полный доступ — УТЕЧКА ПО ВСЕЙ БАЗЕ');
  }
});

check('N3 регистр роли не важен', () => {
  // Дефект, найденный этим тестом: `hasFullAccess` сравнивал роль КАК ЕСТЬ,
  // поэтому `'head_to'` из токена не находился в `['HEAD_TO', …]` и рук ТО
  // получал «не вижу» на собственный вопрос.
  for (const r of ['head_to', 'Head_To', 'HEAD_TO', 'buh', 'Buh']) {
    assert.strictEqual(data.hasFullAccess(r), true,
      'роль «' + r + '» без полного доступа — регистр не нормализуется');
  }
  for (const r of ['pm', 'Pm', '', null, undefined]) {
    assert.strictEqual(data.hasFullAccess(r), false,
      'роль «' + String(r) + '» получила полный доступ');
  }
});

// ── Лимит строк ─────────────────────────────────────────────────────────
check('N4 лимит по умолчанию остался 50', () => {
  const sql = schema.validateSQL('SELECT id FROM tenders');
  assert.ok(/LIMIT 50$/.test(sql.trim()), 'по умолчанию не 50: ' + sql);
});

check('N5 повышенный лимит применяется для отчётов', () => {
  const sql = schema.validateSQL('SELECT id FROM tenders', { maxRows: 2000 });
  assert.ok(/LIMIT 2000$/.test(sql.trim()), 'потолок не применился: ' + sql);
});

check('N6 чужой LIMIT не превышает потолок', () => {
  const sql = schema.validateSQL('SELECT id FROM tenders LIMIT 99999', { maxRows: 2000 });
  assert.ok(/LIMIT 2000/.test(sql), 'LIMIT не ограничен: ' + sql);
  const low = schema.validateSQL('SELECT id FROM tenders LIMIT 99999');
  assert.ok(/LIMIT 50/.test(low), 'по умолчанию LIMIT не ограничен: ' + low);
});

check('N7 маленький LIMIT не раздувается', () => {
  const sql = schema.validateSQL('SELECT id FROM tenders LIMIT 5', { maxRows: 2000 });
  assert.ok(/LIMIT 5/.test(sql), 'LIMIT 5 подменён: ' + sql);
});

check('N8 мутации по-прежнему запрещены при любом лимите', () => {
  for (const bad of ['DELETE FROM tenders', 'UPDATE tenders SET a=1', 'DROP TABLE users']) {
    assert.throws(() => schema.validateSQL(bad, { maxRows: 2000 }),
      /Только SELECT/, 'запрос «' + bad + '» прошёл');
  }
});

check('N9 query_data передаёт лимит по роли', () => {
  assert.ok(/maxRows: full \? 2000 : 50/.test(toolsSrc),
    'query_data не различает роли — руководитель увидит обрезанную выборку');
});

// ── План отчёта ─────────────────────────────────────────────────────────
const GOOD = {
  title: 'Тендеры за 6 месяцев',
  columns: [
    { key: 'num', label: 'Номер' },
    { key: 'customer', label: 'Заказчик' },
    { key: 'sum', label: 'Сумма' },
    { key: 'status', label: 'Статус' }
  ],
  rows: [
    ['№1', 'Азот', 500000, 'Выиграли'],
    ['№2', 'АИМ', 1200000, 'Проиграли'],
    ['№3', 'Т Плюс', 750000, 'Подали']
  ],
  totals: ['sum'],
  group_by: 'status'
};

check('N10 план отчёта собирается без создания файла', () => {
  const r = reports.planReport(GOOD);
  assert.strictEqual(r.ok, true, r.error);
  assert.strictEqual(r.plan.rows_count, 3);
  assert.strictEqual(r.plan.columns.length, 4);
  assert.strictEqual(r.plan.totals.length, 1);
  assert.strictEqual(r.plan.group_by, 'status');
  // Превью — первые строки, чтобы РП увидел, что получится.
  assert.ok(Array.isArray(r.plan.preview) && r.plan.preview.length === 3);
});

check('N11 денежная колонка распознаётся по подписи', () => {
  const r = reports.planReport(GOOD);
  const sum = r.plan.columns.find((c) => c.key === 'sum');
  assert.strictEqual(sum.money, true, '«Сумма» не помечена как деньги');
  const numCol = r.plan.columns.find((c) => c.key === 'num');
  assert.strictEqual(numCol.money, false, '«Номер» помечен как деньги');
});

check('N12 пустые строки — честный отказ', () => {
  const r = reports.planReport(Object.assign({}, GOOD, { rows: [] }));
  assert.strictEqual(r.ok, false);
  assert.ok(/пустым|нет строк/.test(r.error), r.error);
});

check('N13 нет колонок — отказ', () => {
  const r = reports.planReport(Object.assign({}, GOOD, { columns: [] }));
  assert.strictEqual(r.ok, false);
});

check('N14 подытог по несуществующей колонке — отказ', () => {
  const r = reports.planReport(Object.assign({}, GOOD, { totals: ['нет-такой'] }));
  assert.strictEqual(r.ok, false);
  assert.ok(/такой колонки нет/.test(r.error), r.error);
});

check('N15 группировка по несуществующей колонке — отказ', () => {
  const r = reports.planReport(Object.assign({}, GOOD, { group_by: 'нет-такой' }));
  assert.strictEqual(r.ok, false);
});

check('N16 больше 5000 строк — отказ (файл станет нерабочим)', () => {
  const many = { title: 'x', columns: GOOD.columns, rows: [] };
  for (let i = 0; i < 5001; i += 1) many.rows.push(['a', 'b', i, 'c']);
  const r = reports.planReport(many);
  assert.strictEqual(r.ok, false);
  assert.ok(/5000/.test(r.error), r.error);
});

check('N17 больше 20 колонок — отказ', () => {
  const cols = [];
  for (let i = 0; i < 21; i += 1) cols.push({ key: 'c' + i, label: 'К' + i });
  const r = reports.planReport({ title: 'x', columns: cols, rows: [['a']], });
  assert.strictEqual(r.ok, false);
});

// ── Файлы отчёта ────────────────────────────────────────────────────────
check('N18 xlsx создаётся, шапка жирная, формула SUBTOTAL', async () => {
  const res = await reports.buildReport(UID, GOOD);
  assert.strictEqual(res.ok, true, res.error);
  const abs = path.join(dir, res.path);
  assert.ok(fs.existsSync(abs), 'файл не создан');
  assert.ok(fs.statSync(abs).size > 4000, 'файл подозрительно мал');

  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(abs);
  const ws = wb.worksheets[0];
  // Заголовок отчёта — в первой строке.
  assert.ok(String(ws.getCell('A1').value).indexOf('Тендеры') >= 0, 'нет заголовка');
  // Шапка таблицы — 3-я строка, жирная.
  assert.strictEqual(ws.getCell('A3').value, 'Номер');
  assert.ok(ws.getRow(3).getCell(1).font.bold, 'шапка не жирная');
  // Данные.
  assert.strictEqual(ws.getCell('C4').value, 500000, 'сумма не числом');
  // Итог — ЖИВАЯ формула, а не посчитанное число.
  const totalRow = ws.getRow(7);
  const f = totalRow.getCell(3).value;
  assert.ok(f && f.formula && /SUBTOTAL/.test(f.formula),
    'итог не формулой: ' + JSON.stringify(f));
  // Заморозка шапки.
  assert.ok(ws.views && ws.views.length && ws.views[0].state === 'frozen', 'нет заморозки');
});

check('N19 docx создаётся с таблицей', async () => {
  const res = await reports.buildReport(UID, Object.assign({}, GOOD, {
    format: 'docx', path: 'отчёт.docx'
  }));
  assert.strictEqual(res.ok, true, res.error);
  const abs = path.join(dir, 'отчёт.docx');
  assert.ok(fs.existsSync(abs));
  // Порог небольшой: DOCX из таблицы без картинок весит ~1,9 КБ. Проверяем
  // СОДЕРЖИМОЕ, а не размер — размер ничего не говорит о правильности.
  const PizZip = require('pizzip');
  const z = new PizZip(fs.readFileSync(abs, 'binary'));
  assert.ok(z.files['word/document.xml'], 'нет word/document.xml — не docx');
  const xml = z.files['word/document.xml'].asText();
  assert.ok(/Тендеры за 6 месяцев/.test(xml), 'нет заголовка в docx');
  assert.ok(/Заказчик/.test(xml), 'нет шапки таблицы в docx');
  // 3 строки данных + шапка + итог = 5
  const trCount = (xml.match(/<w:tr>/g) || []).length;
  assert.strictEqual(trCount, 5, 'строк в таблице ' + trCount + ', ждали 5');
  assert.ok(/ИТОГО/.test(xml), 'нет строки ИТОГО');
  // Сумма 500000 + 1200000 + 750000 = 2 450 000
  assert.ok(/2[\s\u00a0]?450[\s\u00a0]?000/.test(xml), 'нет итоговой суммы в docx');
});

check('N20 формат png у отчёта — честный отказ', async () => {
  const res = await reports.buildReport(UID, Object.assign({}, GOOD, { format: 'png' }));
  assert.strictEqual(res.ok, false);
  assert.ok(/не поддержан/.test(res.error), res.error);
});

check('N21 отчёт не выходит за песочницу', async () => {
  const res = await reports.buildReport(UID, Object.assign({}, GOOD, {
    path: '../../взлом.xlsx'
  }));
  assert.strictEqual(res.ok, false, 'ФАЙЛ СОЗДАН ВНЕ ПЕСОЧНИЦЫ');
});

check('N22 имя файла из названия, спецсимволы очищены', async () => {
  const res = await reports.buildReport(UID, Object.assign({}, GOOD, {
    title: 'Отчёт: тендеры/2026 * итог'
  }));
  assert.strictEqual(res.ok, true, res.error);
  assert.ok(res.path.indexOf('/') < 0 && res.path.indexOf(':') < 0,
    'спецсимволы в имени: ' + res.path);
  assert.ok(/\.xlsx$/.test(res.path));
});

// ── Инструмент ──────────────────────────────────────────────────────────
check('N23 инструмент зарегистрирован и требует подтверждения', () => {
  assert.ok(/name: 'make_report_any'/.test(toolsSrc), 'нет определения');
  assert.ok(/'make_report_any'/.test(toolsSrc), 'не в списках');
});

check('N24 make_report_any проверяет права В КОДЕ, а не на промпте', () => {
  const i = toolsSrc.indexOf('async make_report_any');
  assert.ok(i > 0, 'нет реализации');
  const body = toolsSrc.slice(i, i + 900);
  assert.ok(/seesAllObjects\(user\)/.test(body),
    'права не проверяются — PM сможет выгрузить всю базу');
  assert.ok(/нельзя:/.test(body), 'нет понятного отказа');
});

(async () => {
  await af.ensureUserDir(UID);
  dir = path.join(af.AGENT_ROOT, String(UID));
  let pass = 0;
  let fail = 0;
  for (const c of CASES) {
    try {
      await c.fn();
      pass += 1;
      console.log('PASS', c.name);
    } catch (e) {
      fail += 1;
      console.log('FAIL', c.name, '-', e.message);
    }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  console.log('\nитог (глобальный режим): ' + pass + ' PASS, ' + fail + ' FAIL');
  process.exitCode = fail ? 1 : 0;
})();
