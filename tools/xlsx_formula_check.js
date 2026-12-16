'use strict';
/**
 * Проверка готового xlsx со сметой: скачивание + НАСТОЯЩИЕ формулы.
 * Открываем файл через ExcelJS и считаем ячейки с формулами, а не по
 * слову инструмента: «formulas: true» может быть просто флагом.
 */
require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

const PORT = Number(process.env.PORT) || 3000;

function get(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url, 'http://127.0.0.1:' + PORT);
    const r = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET'
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}

(async () => {
  const url = process.argv[2] || '/uploads/tender_docs/2233/smeta_20261202.xlsx';
  const local = path.join(__dirname, '..', 'tmp', 'smeta_check.xlsx');

  console.log('качаю ' + url);
  const r = await get(url);
  console.log('HTTP ' + r.status + ' | ' + r.buf.length + ' Б');
  if (r.status !== 200 || !r.buf.length) { console.log('FAIL: файл не скачался'); process.exit(1); }

  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, r.buf);
  console.log('сохранён: ' + local);

  // ── Настоящая проверка формул ─────────────────────────────────────────
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(local);

  let formulas = 0;
  let numeric = 0;
  let textCells = 0;
  const samples = [];
  wb.eachSheet((ws) => {
    console.log('\nлист: «' + ws.name + '» | строк ' + ws.rowCount + ' | колонок ' + ws.columnCount);
    ws.eachRow((row) => {
      row.eachCell((cell) => {
        const v = cell.value;
        if (v && typeof v === 'object' && v.formula) {
          formulas += 1;
          if (samples.length < 6) samples.push(cell.address + ': =' + v.formula);
        } else if (typeof v === 'number') numeric += 1;
        else if (typeof v === 'string' && v.trim()) textCells += 1;
      });
    });
  });

  console.log('\n=== содержимое ===');
  console.log('ячеек с ФОРМУЛАМИ: ' + formulas);
  console.log('числовых значений:  ' + numeric);
  console.log('текстовых:          ' + textCells);
  if (samples.length) {
    console.log('\nпримеры формул:');
    for (const s of samples) console.log('  ' + s);
  }

  const ok = r.status === 200 && formulas > 0 && numeric > 0;
  console.log('\nИТОГ: ' + (ok
    ? 'PASS — файл скачался, формулы живые'
    : 'FAIL — формул нет или файл пуст'));
  process.exit(ok ? 0 : 1);
})().catch((e) => {
  console.error('ошибка: ' + e.message);
  process.exit(1);
});
