#!/usr/bin/env node
'use strict';
/**
 * Тест правки присланного xlsx (27.12.2026): cells / range+values / cell /
 * find+replace, чтение с адресами (readXlsx), read_agent_file для xlsx,
 * edit_shared_file(source=upload_path) — копия в рабочей папке, оригинал не тронут.
 *
 * Запуск: node tests/mimir-xlsx-edit.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const ExcelJS = require(path.join(ROOT, 'node_modules', 'exceljs'));
const officeEdit = require(path.join(ROOT, 'src', 'services', 'office-edit'));
const agentFiles = require(path.join(ROOT, 'src', 'services', 'agent-file-tools'));
const af = require(path.join(ROOT, 'src', 'services', 'agent-files'));
const tools = require(path.join(ROOT, 'src', 'services', 'mimir-agent-tools'));

let pass = 0; let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass++; }
  catch (e) { fail++; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mimir-xlsx-test-'));

async function makeBook(file, opts) {
  const o = opts || {};
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(o.sheet || 'Смета');
  ws.getCell('A1').value = 'Позиция';
  ws.getCell('B1').value = 'Кол-во';
  ws.getCell('C1').value = 'Цена';
  ws.getCell('D1').value = 'Сумма';
  ws.getCell('A2').value = 'Монтаж';
  ws.getCell('B2').value = 10;
  ws.getCell('C2').value = 100;
  ws.getCell('D2').value = { formula: 'B2*C2', result: 1000 };
  ws.getCell('A3').value = 'Демонтаж';
  ws.getCell('B3').value = 5;
  ws.getCell('C3').value = 50;
  ws.getCell('D3').value = { formula: 'B3*C3', result: 250 };
  // Стиль, который должен пережить правку.
  ws.getCell('A2').font = { bold: true };
  ws.getCell('A2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF2CC' } };
  ws.getColumn(1).width = 33;
  if (o.secondSheet) wb.addWorksheet(o.secondSheet).getCell('A1').value = 'Второй лист';
  await wb.xlsx.writeFile(file);
  return file;
}

async function loadBook(file) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(file);
  return wb;
}

(async () => {
  console.log('=== 1. parseXlsxRange / readXlsx ===');
  await check('parseXlsxRange: A1, B2, A1:C3, мусор', () => {
    assert.deepStrictEqual(officeEdit.parseXlsxRange('A1'), { c1: 1, r1: 1, c2: 1, r2: 1 });
    assert.deepStrictEqual(officeEdit.parseXlsxRange('A1:C3'), { c1: 1, r1: 1, c2: 3, r2: 3 });
    assert.strictEqual(officeEdit.parseXlsxRange('abc'), null);
    assert.strictEqual(officeEdit.parseXlsxRange(''), null);
  });

  const f1 = await makeBook(path.join(TMP, 'read.xlsx'), { secondSheet: 'Лист2' });
  await check('readXlsx отдаёт адреса, формулы и даты', async () => {
    const r = await officeEdit.readXlsx(f1, {});
    assert.strictEqual(r.ok, true, r.error);
    assert.deepStrictEqual(r.sheets, ['Смета', 'Лист2']);
    const d2 = r.cells.find((c) => c.cell === 'D2');
    assert.ok(d2, 'нет D2');
    assert.strictEqual(d2.type, 'formula');
    assert.strictEqual(d2.formula, '=B2*C2');
    assert.ok(/A1=Позиция/.test(r.text), r.text.slice(0, 120));
    assert.ok(/D2=B2\*C2/.test(r.text), r.text.slice(0, 200));
    assert.strictEqual(d2.value, '=B2*C2');
  });
  await check('readXlsx: неверный лист → отказ со списком', async () => {
    const r = await officeEdit.readXlsx(f1, { sheet: 'Нет такого' });
    assert.strictEqual(r.ok, false);
    assert.ok(/Листы: Смета, Лист2/.test(r.error), r.error);
  });
  await check('readXlsx: лимит строк и range', async () => {
    const r = await officeEdit.readXlsx(f1, { range: 'A1:B2', limit: 1 });
    assert.strictEqual(r.ok, true);
    assert.ok(r.cells.every((c) => /^[AB][12]$/.test(c.cell)), JSON.stringify(r.cells.map((c) => c.cell)));
    assert.strictEqual(r.truncated, true);
  });

  console.log('=== 2. editXlsx: cells / range / cell / find ===');
  const f2 = await makeBook(path.join(TMP, 'edit.xlsx'));
  await check('cells: число, строка, формула, null', async () => {
    const r = await officeEdit.editXlsx(f2, {
      cells: [
        { cell: 'B2', value: 12 },
        { cell: 'C2', value: 150 },
        { cell: 'D2', value: '=B2*C2' },
        { cell: 'A3', value: null },
        { cell: 'E2', value: 'примечание' }
      ]
    });
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.count, 5);
    const wb = await loadBook(f2);
    const ws = wb.getWorksheet('Смета');
    assert.strictEqual(ws.getCell('B2').value, 12);
    assert.strictEqual(ws.getCell('C2').value, 150);
    assert.deepStrictEqual(ws.getCell('D2').value, { formula: 'B2*C2' });
    assert.strictEqual(ws.getCell('A3').value, null);
    assert.strictEqual(ws.getCell('E2').value, 'примечание');
    // стиль и ширина сохранились
    assert.strictEqual(ws.getCell('A2').font.bold, true);
    assert.strictEqual(ws.getCell('A2').fill.fgColor.argb, 'FFFFF2CC');
    assert.strictEqual(ws.getColumn(1).width, 33);
    assert.ok(fs.existsSync(f2 + '.bak'), 'нет .bak');
    assert.ok(r.changed.some((c) => c.cell === 'B2' && c.old === '10' && c.new === '12'));
  });
  await check('cells: некорректный адрес → отказ без записи', async () => {
    const before = fs.readFileSync(f2);
    const r = await officeEdit.editXlsx(f2, { cells: [{ cell: 'ZZZ', value: 1 }] });
    assert.strictEqual(r.ok, false);
    assert.ok(/некорректные адреса/.test(r.error), r.error);
    assert.ok(before.equals(fs.readFileSync(f2)), 'файл изменён при ошибке');
  });
  await check('range+values: запись диапазона', async () => {
    const r = await officeEdit.editXlsx(f2, { range: 'A4:C5', values: [['Работа 4', 1, 2], ['Работа 5', 3, 4]] });
    assert.strictEqual(r.ok, true, r.error);
    assert.strictEqual(r.count, 6);
    const ws = (await loadBook(f2)).getWorksheet('Смета');
    assert.strictEqual(ws.getCell('A4').value, 'Работа 4');
    assert.strictEqual(ws.getCell('B5').value, 3);
    assert.strictEqual(ws.getCell('C5').value, 4);
  });
  await check('range+values: форма не совпадает → отказ', async () => {
    const r = await officeEdit.editXlsx(f2, { range: 'A1:B2', values: [[1, 2]] });
    assert.strictEqual(r.ok, false);
    assert.ok(/не совпадают по размеру/.test(r.error), r.error);
    const r2 = await officeEdit.editXlsx(f2, { range: 'A1:B2', values: [[1], [2]] });
    assert.strictEqual(r2.ok, false);
  });
  await check('cell+replace: одна ячейка', async () => {
    const r = await officeEdit.editXlsx(f2, { cell: 'B2', replace: '77' });
    assert.strictEqual(r.ok, true, r.error);
    const ws = (await loadBook(f2)).getWorksheet('Смета');
    assert.strictEqual(ws.getCell('B2').value, '77');
  });
  await check('find+replace по листу', async () => {
    const r = await officeEdit.editXlsx(f2, { find: 'Работа', replace: 'Позиция' });
    assert.strictEqual(r.ok, true, r.error);
    assert.ok(r.count >= 2);
    const ws = (await loadBook(f2)).getWorksheet('Смета');
    assert.strictEqual(ws.getCell('A4').value, 'Позиция 4');
  });
  await check('неверный sheet → отказ со списком листов', async () => {
    const r = await officeEdit.editXlsx(f2, { sheet: 'Нет', cells: [{ cell: 'A1', value: 'x' }] });
    assert.strictEqual(r.ok, false);
    assert.ok(/Листы:/.test(r.error), r.error);
  });
  await check('.xlsm и .xls → отказ (макросы/старый формат)', async () => {
    const a = await officeEdit.editXlsx(path.join(TMP, 'macro.xlsm'), { cell: 'A1', replace: 'x' });
    assert.strictEqual(a.ok, false);
    assert.ok(/макросы/.test(a.error), a.error);
    const b = await officeEdit.editXlsx(path.join(TMP, 'old.xls'), { cell: 'A1', replace: 'x' });
    assert.strictEqual(b.ok, false);
    assert.ok(/\.xls/.test(b.error), b.error);
    const c = await officeEdit.readXlsx(path.join(TMP, 'macro.xlsm'), {});
    assert.strictEqual(c.ok, false);
  });

  console.log('=== 3. read_agent_file для xlsx ===');
  const uid = 900001;
  await af.ensureUserDir(uid);
  const userDir = path.join(ROOT, 'agent_files', String(uid));
  const agentFile = path.join(userDir, 'шаблон.xlsx');
  await makeBook(agentFile);
  await check('read_agent_file отдаёт ячейки с адресами', async () => {
    const r = await agentFiles.readAgentFile(uid, { path: 'шаблон.xlsx' });
    const j = JSON.parse(r);
    assert.strictEqual(j.kind, 'xlsx');
    assert.ok(Array.isArray(j.cells) && j.cells.some((c) => c.cell === 'B2' && c.value === '10'), r.slice(0, 300));
    assert.ok(/A2=Монтаж/.test(j.text), j.text.slice(0, 200));
  });
  await check('edit_agent_file(cells) правит файл агента и возвращает changed', async () => {
    const r = await tools.executeTool({ async query() { return { rows: [] }; } },
      { id: uid, role: 'ADMIN' }, 'edit_agent_file', {
        path: 'шаблон.xlsx', cells: [{ cell: 'B2', value: 42 }, { cell: 'C2', value: '=B2*2' }]
      }, {});
    const j = JSON.parse(r);
    assert.strictEqual(j.ok, true, r.slice(0, 300));
    assert.strictEqual(j.count, 2);
    const ws = (await loadBook(agentFile)).getWorksheet('Смета');
    assert.strictEqual(ws.getCell('B2').value, 42);
    assert.deepStrictEqual(ws.getCell('C2').value, { formula: 'B2*2' });
  });

  console.log('=== 4. edit_shared_file(source=upload_path) — копия, оригинал не тронут ===');
  // uploads/ в тесте: используем временный каталог как uploads-корень не выйдет
  // (safeUploadPath резолвит от cwd), поэтому кладём файл в uploads/_test_mimir_xlsx
  // и удаляем в finally.
  const upRel = 'uploads/_test_mimir_xlsx/присланный.xlsx';
  const upAbs = path.join(ROOT, upRel);
  fs.mkdirSync(path.dirname(upAbs), { recursive: true });
  await makeBook(upAbs);
  const origBytes = fs.readFileSync(upAbs);
  await check('edit_shared_file upload_path: копия правится, оригинал нет', async () => {
    const r = await tools.executeTool({ async query() { return { rows: [] }; } },
      { id: uid, role: 'ADMIN' }, 'edit_shared_file', {
        source: 'upload_path', path: upRel, cells: [{ cell: 'B2', value: 999 }]
      }, {});
    const j = JSON.parse(r);
    assert.strictEqual(j.ok, true, r.slice(0, 400));
    assert.ok(/присланный_правленый\.xlsx$/.test(j.path), 'path=' + j.path);
    assert.strictEqual(j.count, 1);
    assert.strictEqual(j.source_path, upRel);
    assert.ok(origBytes.equals(fs.readFileSync(upAbs)), 'ОРИГИНАЛ ИЗМЕНЁН — нельзя');
    const copyAbs = path.join(userDir, j.path);
    assert.ok(fs.existsSync(copyAbs), 'копии нет на диске: ' + copyAbs);
    const ws = (await loadBook(copyAbs)).getWorksheet('Смета');
    assert.strictEqual(ws.getCell('B2').value, 999);
    assert.strictEqual(ws.getCell('A2').font.bold, true, 'стиль потерян в копии');
  });
  await check('edit_shared_file upload_path: не-xlsx → отказ', async () => {
    const txtRel = 'uploads/_test_mimir_xlsx/заметка.txt';
    fs.writeFileSync(path.join(ROOT, txtRel), 'привет');
    const r = await tools.executeTool({ async query() { return { rows: [] }; } },
      { id: uid, role: 'ADMIN' }, 'edit_shared_file', {
        source: 'upload_path', path: txtRel, cells: [{ cell: 'A1', value: 'x' }]
      }, {});
    assert.ok(/только для \.xlsx|не удалось/.test(String(r)), r.slice(0, 200));
  });
  await check('edit_shared_file upload_path: пользователь без доступа к чужому файлу → отказ', async () => {
    const r = await tools.executeTool({ async query() { return { rows: [] }; } },
      { id: 900002, role: 'PM' }, 'edit_shared_file', {
        source: 'upload_path', path: upRel, cells: [{ cell: 'A1', value: 'x' }]
      }, {});
    assert.ok(/нельзя|NO_ACCESS/.test(String(r)), String(r).slice(0, 200));
  });

  console.log('=== 5. DEFS ===');
  await check('read_file: mode=xlsx + sheet/range/limit в DEFS', () => {
    const d = tools.getToolDefinitions().find((x) => x.function.name === 'read_file');
    const p = d.function.parameters.properties;
    assert.ok(p.mode.enum.includes('xlsx'));
    assert.ok(p.sheet && p.range && p.limit);
  });
  await check('edit_agent_file / edit_shared_file: cells, range, values в DEFS', () => {
    for (const n of ['edit_agent_file', 'edit_shared_file']) {
      const d = tools.getToolDefinitions().find((x) => x.function.name === n);
      const p = d.function.parameters.properties;
      assert.ok(p.cells && p.range && p.values, n + ': нет cells/range/values');
    }
    const sh = tools.getToolDefinitions().find((x) => x.function.name === 'edit_shared_file');
    assert.ok(sh.function.parameters.properties.source, 'нет source=upload_path');
  });

  // cleanup
  try { fs.rmSync(path.join(ROOT, 'uploads', '_test_mimir_xlsx'), { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}

  console.log('\nИТОГ: ' + pass + ' PASS, ' + fail + ' FAIL');
  if (fail) { console.log(bad.join('\n')); process.exit(1); }
})();
