'use strict';

/**
 * cash-statement-xlsx.js — Excel для директорских выписок (D-457).
 *
 * Две функции:
 *   generateCashboxXlsx  — слой 1: движения главной кассы компании (сейф).
 *   generateHolderXlsx   — слой 2: движения подотчётов (кто, куда, сколько).
 *
 * ПОЧЕМУ ОТДЕЛЬНЫЙ ФАЙЛ. `pm-statement-xlsx.js` — это выписка ОДНОГО человека
 * с формулами running balance и листом «По проектам». Директорская выписка про
 * другое: много людей в одной таблице, фильтры уже применены сервером, и
 * running balance по сейфу в общем случае не имеет смысла. Смешивать нельзя.
 *
 * Формулы Excel сознательно НЕ ставим: строки уже отфильтрованы, а сводка
 * посчитана на сервере. Формулы пересчитали бы по своему и разъехались бы
 * с экраном (класс дефектов «две цифры одной суммы», D-119).
 */

let ExcelJS = null;
let loadError = null;
try {
  ExcelJS = require('exceljs');
} catch (e) {
  loadError = e;
}

const RUB_FMT = '#,##0.00" ₽";[Red]-#,##0.00" ₽"';
const FILL_HEADER = 'FF374151';
const FONT_HEADER = 'FFFFFFFF';
const FILL_IN = 'FFE6F4EA';
const FILL_OUT = 'FFFCE8E6';
const FILL_TOTAL = 'FFE5E7EB';
const FONT_IN = 'FF2E7D32';
const FONT_OUT = 'FFC62828';
const thin = { style: 'thin', color: { argb: 'FFBDBDBD' } };
const borderAll = { top: thin, left: thin, bottom: thin, right: thin };

const CASHBOX_KIND_RU = {
  income: 'Пополнение',
  expense: 'Списание',
  cash_issued: 'Выдача в подотчёт',
  return: 'Возврат в кассу',
};

const HOLDER_SOURCE_RU = {
  handover: 'Передача от СЗ',
  cash_request: 'Аванс из кассы',
  holder_adjust: 'Корректировка баланса',
  cash_return: 'Возврат в кассу',
  cash_expense: 'Расход по подотчёту',
  worker_payment: 'Выплата рабочему',
  work_expense: 'Расход по проекту',
};

function num(v) {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function fmtDateRU(s) {
  if (!s) return '';
  const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[3]}.${m[2]}.${m[1]}`;
  if (s instanceof Date && !isNaN(s)) {
    return `${String(s.getDate()).padStart(2, '0')}.${String(s.getMonth() + 1).padStart(2, '0')}.${s.getFullYear()}`;
  }
  return String(s);
}

function assertExcel() {
  if (!ExcelJS) {
    const err = new Error(
      'exceljs не установлен. Установите: npm install exceljs' +
      (loadError ? ` (require error: ${loadError.message})` : '')
    );
    err.code = 'EXCELJS_MISSING';
    throw err;
  }
}

function styleHeader(row, alignRightCols = []) {
  row.height = 22;
  row.eachCell((cell, col) => {
    cell.font = { bold: true, color: { argb: FONT_HEADER } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL_HEADER } };
    cell.alignment = { vertical: 'middle', horizontal: alignRightCols.includes(col) ? 'right' : 'left' };
    cell.border = borderAll;
  });
}

// ────────────────────────────────────────────────────────────────────
// Слой 1: главная касса компании.
// ────────────────────────────────────────────────────────────────────
async function generateCashboxXlsx({ period, summary, operations }) {
  assertExcel();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'АСГАРД CRM';
  wb.created = new Date();

  const ws = wb.addWorksheet('Касса компании');
  const widths = [6, 12, 22, 16, 16, 34, 26, 22, 20];
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });

  ws.mergeCells('A1:I1');
  const title = ws.getCell('A1');
  title.value = `КАССА КОМПАНИИ · ${fmtDateRU(period.from)} – ${fmtDateRU(period.to)}`;
  title.font = { bold: true, size: 13, color: { argb: 'FF7A5C00' } };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF4D6' } };
  title.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  // Сводка
  const s = summary || {};
  const summaryRows = [
    ['Остаток на начало', s.opening_balance],
    ['Приход за период', s.total_in],
    ['Расход за период', s.total_out],
    ['Остаток на конец', s.closing_balance],
    ['В кассе сейчас', s.current_balance],
  ];
  let r = 3;
  for (const [label, value] of summaryRows) {
    ws.getCell(`A${r}`).value = label;
    ws.getCell(`A${r}`).font = { bold: true };
    const c = ws.getCell(`D${r}`);
    c.value = num(value);
    c.numFmt = RUB_FMT;
    c.alignment = { horizontal: 'right' };
    r++;
  }

  r += 1;
  const hdrRow = r;
  const headers = ['№', 'Дата', 'Тип', 'Сумма ₽', 'Остаток ₽', 'Назначение', 'Кто принёс/забрал', 'Провёл', 'Заявка'];
  const hdr = ws.getRow(hdrRow);
  headers.forEach((h, i) => { hdr.getCell(i + 1).value = h; });
  styleHeader(hdr, [4, 5]);

  let i = 0;
  let running = num(s.opening_balance);
  for (const op of operations || []) {
    i++;
    running += num(op.amount);
    const row = ws.getRow(hdrRow + i);
    row.getCell(1).value = i;
    row.getCell(2).value = fmtDateRU(op.date);
    row.getCell(3).value = CASHBOX_KIND_RU[op.change_type] || (op.type === 'income' ? 'Пополнение' : 'Списание');
    row.getCell(4).value = num(op.amount);
    row.getCell(4).numFmt = RUB_FMT;
    row.getCell(5).value = num(op.balance_after);
    row.getCell(5).numFmt = RUB_FMT;
    row.getCell(6).value = op.description || '';
    row.getCell(7).value = op.counterparty?.name || '';
    row.getCell(8).value = op.actor?.name || '';
    row.getCell(9).value = op.related_request?.id ? `#${op.related_request.id}` : '';

    const positive = num(op.amount) >= 0;
    const fill = positive ? FILL_IN : FILL_OUT;
    const font = positive ? FONT_IN : FONT_OUT;
    row.getCell(4).font = { bold: true, color: { argb: font } };
    row.getCell(3).font = { color: { argb: font } };
    for (let c = 1; c <= headers.length; c++) {
      const cell = row.getCell(c);
      cell.border = borderAll;
      if (c <= 9) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    }
  }

  // Итог
  const totalRow = ws.getRow(hdrRow + i + 1);
  totalRow.getCell(3).value = 'ИТОГО';
  totalRow.getCell(4).value = num(s.delta);
  totalRow.getCell(4).numFmt = RUB_FMT;
  totalRow.getCell(4).font = { bold: true, color: { argb: num(s.delta) >= 0 ? FONT_IN : FONT_OUT } };
  for (let c = 1; c <= headers.length; c++) {
    totalRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL_TOTAL } };
    totalRow.getCell(c).border = borderAll;
    totalRow.getCell(c).font = totalRow.getCell(c).font || { bold: true };
  }

  ws.views = [{ state: 'frozen', ySplit: hdrRow }];
  ws.autoFilter = { from: { row: hdrRow, column: 1 }, to: { row: hdrRow, column: headers.length } };

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

// ────────────────────────────────────────────────────────────────────
// Слой 2: все подотчёты.
// ────────────────────────────────────────────────────────────────────
async function generateHolderXlsx({ period, summary, operations, filters }) {
  assertExcel();
  const wb = new ExcelJS.Workbook();
  wb.creator = 'АСГАРД CRM';
  wb.created = new Date();

  const ws = wb.addWorksheet('Подотчёты');
  const widths = [6, 12, 26, 18, 22, 16, 16, 38, 32];
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });

  ws.mergeCells('A1:I1');
  const title = ws.getCell('A1');
  title.value = `ПОДОТЧЁТЫ · ${fmtDateRU(period.from)} – ${fmtDateRU(period.to)}`;
  title.font = { bold: true, size: 13, color: { argb: 'FF7A5C00' } };
  title.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF4D6' } };
  title.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  const f = filters || {};
  ws.getCell('A3').value = 'Фильтры:';
  ws.getCell('A3').font = { bold: true };
  ws.getCell('B3').value = [
    f.roles && f.roles.length ? `роли: ${f.roles.join(', ')}` : 'все роли',
    f.user_ids && f.user_ids.length ? `люди: ${f.user_ids.length}` : 'все сотрудники',
    f.kinds && f.kinds.length ? `типы: ${f.kinds.join(', ')}` : 'все движения',
  ].join(' · ');

  const s = summary || {};
  ws.getCell('A4').value = 'Итоги:';
  ws.getCell('A4').font = { bold: true };
  ws.getCell('B4').value =
    `приход ${num(s.total_in).toFixed(2)} ₽ · расход ${num(s.total_out).toFixed(2)} ₽ · нетто ${num(s.total_net).toFixed(2)} ₽`;

  const hdrRow = 6;
  const headers = ['№', 'Дата', 'Сотрудник', 'Роль', 'Тип', 'Сумма ₽', 'Категория', 'Описание', 'Работа'];
  const hdr = ws.getRow(hdrRow);
  headers.forEach((h, i) => { hdr.getCell(i + 1).value = h; });
  styleHeader(hdr, [6]);

  let i = 0;
  for (const op of operations || []) {
    i++;
    const row = ws.getRow(hdrRow + i);
    row.getCell(1).value = i;
    row.getCell(2).value = fmtDateRU(op.date);
    row.getCell(3).value = op.holder_name || '';
    row.getCell(4).value = op.holder_role || '';
    row.getCell(5).value = HOLDER_SOURCE_RU[op.source] || op.source || '';
    row.getCell(6).value = num(op.amount);
    row.getCell(6).numFmt = RUB_FMT;
    row.getCell(7).value = op.category || '';
    row.getCell(8).value = op.description || '';
    row.getCell(9).value = op.work_title
      ? `${op.work_title}${op.work_id ? ` (#${op.work_id})` : ''}`
      : (op.work_id ? `#${op.work_id}` : '');

    let fill = FILL_TOTAL, font = null;
    if (op.type === 'income') { fill = FILL_IN; font = FONT_IN; }
    else if (op.type === 'outflow') { fill = FILL_OUT; font = FONT_OUT; }
    row.getCell(6).font = font ? { bold: true, color: { argb: font } } : {};
    for (let c = 1; c <= headers.length; c++) {
      const cell = row.getCell(c);
      cell.border = borderAll;
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: fill } };
    }
  }

  const totalRow = ws.getRow(hdrRow + i + 1);
  totalRow.getCell(5).value = 'ИТОГО';
  totalRow.getCell(6).value = num(s.total_net);
  totalRow.getCell(6).numFmt = RUB_FMT;
  totalRow.getCell(6).font = { bold: true, color: { argb: num(s.total_net) >= 0 ? FONT_IN : FONT_OUT } };
  for (let c = 1; c <= headers.length; c++) {
    totalRow.getCell(c).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL_TOTAL } };
    totalRow.getCell(c).border = borderAll;
  }

  ws.views = [{ state: 'frozen', ySplit: hdrRow }];
  ws.autoFilter = { from: { row: hdrRow, column: 1 }, to: { row: hdrRow, column: headers.length } };

  // Лист «По сотрудникам» — сколько пришло/ушло у каждого в выбранных фильтрах.
  const ws2 = wb.addWorksheet('По сотрудникам');
  [34, 20, 18, 18, 18].forEach((w, idx) => { ws2.getColumn(idx + 1).width = w; });
  const hdr2 = ws2.getRow(1);
  ['Сотрудник', 'Роль', 'Приход ₽', 'Расход ₽', 'Нетто ₽'].forEach((h, idx) => { hdr2.getCell(idx + 1).value = h; });
  styleHeader(hdr2, [3, 4, 5]);

  const byHolder = new Map();
  for (const op of operations || []) {
    const key = op.holder_user_id != null ? String(op.holder_user_id) : `__${op.holder_name || 'unknown'}`;
    let agg = byHolder.get(key);
    if (!agg) {
      agg = { name: op.holder_name || '—', role: op.holder_role || '', in: 0, out: 0 };
      byHolder.set(key, agg);
    }
    if (op.type === 'info') continue;
    const a = num(op.amount);
    if (a >= 0) agg.in += a; else agg.out += -a;
  }
  let r2 = 2;
  for (const agg of [...byHolder.values()].sort((a, b) => (b.in + b.out) - (a.in + a.out))) {
    const row = ws2.getRow(r2);
    row.getCell(1).value = agg.name;
    row.getCell(2).value = agg.role;
    row.getCell(3).value = agg.in;
    row.getCell(4).value = agg.out;
    row.getCell(5).value = agg.in - agg.out;
    row.getCell(3).numFmt = RUB_FMT;
    row.getCell(4).numFmt = RUB_FMT;
    row.getCell(5).numFmt = RUB_FMT;
    for (let c = 1; c <= 5; c++) row.getCell(c).border = borderAll;
    r2++;
  }
  ws2.views = [{ state: 'frozen', ySplit: 1 }];

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

module.exports = {
  generateCashboxXlsx,
  generateHolderXlsx,
  isAvailable: () => !!ExcelJS,
};
