'use strict';

/**
 * D-592 (26.12.2026): Excel-вложение к еженедельному дайджесту допусков.
 *
 * Заказчик: «к этой рассылке нужно прикреплять эксель таблицу со всеми
 * допусками, удостоверениями которые просрочены и скоро просрочатся...
 * 1 лист, одна строка на один допуск, ФИО, телефон и все данные, СНИЛС,
 * паспорт, прописка — всё, что есть, чтобы заказать новые».
 *
 * Формат: один лист «Допуски и удостоверения», строка 1 — заголовки
 * (автофильтр + закрепление), строка = один допуск/паспорт.
 * Даты пишутся как настоящие даты Excel (Date в UTC-полночь), поэтому
 * сортировка/фильтр по сроку работают. Колонка «Дней» — число (отрицательное
 * у просроченных), по ней удобно сортировать «самые горящие» сверху.
 *
 * Цвет строки — по срочности: просрочен (красный), ≤14 дн (оранжевый),
 * ≤30 дн (жёлтый), ≤90 дн (голубой, только «долгие» шельфовые допуски).
 */

const ExcelJS = require('exceljs');

const FILL = {
  header: 'FF0F3D5C',
  expired: 'FFFDE8E8',   // красный фон строки
  soon14: 'FFFFF1E0',    // оранжевый
  soon30: 'FFFFFBE0',    // жёлтый
  soon90: 'FFEFF6FF',    // голубой
  white: 'FFFFFFFF'
};
const BORDER = { style: 'thin', color: { argb: 'FFCBD5E1' } };
const ALL_BORDERS = { top: BORDER, left: BORDER, bottom: BORDER, right: BORDER };

const STATUS_LABEL = {
  expired: 'ПРОСРОЧЕН',
  soon14: 'Истекает ≤14 дн.',
  soon30: 'Истекает ≤30 дн.',
  soon90: 'Истекает ≤90 дн.'
};

function parseYmd(v) {
  if (!v) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return new Date(v.getFullYear(), v.getMonth(), v.getDate());
  }
  const s = String(v).trim().slice(0, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Дату (без времени) → Excel Date в UTC-полночь (корректно для всех поясов РФ). */
function toExcelDate(v) {
  const d = (v instanceof Date) ? v : parseYmd(v);
  if (!d) return null;
  return new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0));
}

function statusOf(it) {
  const d = Number(it.daysLeft);
  if (d < 0) return 'expired';
  if (d <= 14) return 'soon14';
  if (d <= 30) return 'soon30';
  return 'soon90';
}

function statusFill(st) {
  return st === 'expired' ? FILL.expired
    : st === 'soon14' ? FILL.soon14
      : st === 'soon30' ? FILL.soon30 : FILL.soon90;
}

function s(v) {
  return v == null ? '' : String(v).trim();
}

function tel(v) {
  const t = s(v);
  return t || '';
}

/**
 * Лист «Допуски и удостоверения».
 * @param {Array<object>} items — плоский список из permits-weekly-digest
 *   ({ kind, fio, role, label, fullName, category, code, expiry, daysLeft,
 *      issueDate, docNumber, permitNumber, issuer, notes, employee:{...} })
 * @param {object} [opts] — { asOfRu }
 * @returns {Promise<Buffer>}
 */
async function buildPermitsXlsx(items, opts = {}) {
  const list = Array.isArray(items) ? items.slice() : [];
  // Сортировка: просроченные/горящие сверху, затем по ФИО.
  list.sort((a, b) => {
    const da = Number(a.daysLeft), db = Number(b.daysLeft);
    if (da !== db) return da - db;
    return String(a.fio || '').localeCompare(String(b.fio || ''), 'ru');
  });

  const wb = new ExcelJS.Workbook();
  wb.creator = 'ASGARD CRM';
  wb.created = new Date();
  const ws = wb.addWorksheet('Допуски и удостоверения', {
    views: [{ state: 'frozen', ySplit: 1 }],
    properties: { defaultRowHeight: 18 }
  });

  /* D-592 (27.12.2026, заказчик): порядок колонок — сначала «просрочен или
     истекает» (Статус), потом «тип / что просрочено» (Допуск / документ),
     потом ФИО и все остальные данные. Раньше № и «Дней» стояли перед ФИО,
     и при просмотре приходилось искать глазами, что именно истекает.
     Единый список COLUMNS — источник и заголовков, и форматирования
     (по ключу, без хардкода номеров колонок). */
  const COLUMNS = [
    { key: 'status', header: 'Статус', width: 17 },
    { key: 'doc', header: 'Допуск / документ', width: 30, wrap: true },
    { key: 'fio', header: 'ФИО', width: 30, wrap: true },
    { key: 'days', header: 'Дней', width: 8, center: true },
    { key: 'expiry', header: 'Действует до', width: 12, date: true },
    { key: 'kind', header: 'Категория', width: 16 },
    { key: 'role', header: 'Должность / роль', width: 24 },
    { key: 'phone', header: 'Телефон', width: 15 },
    { key: 'phone2', header: 'Телефон 2', width: 15 },
    { key: 'wa', header: 'WhatsApp', width: 15 },
    { key: 'snils', header: 'СНИЛС', width: 17 },
    { key: 'inn', header: 'ИНН', width: 15 },
    { key: 'birth', header: 'Дата рождения', width: 12, date: true },
    { key: 'birthPlace', header: 'Место рождения', width: 26 },
    { key: 'number', header: 'Номер документа', width: 18 },
    { key: 'issuer', header: 'Кем выдан', width: 24 },
    { key: 'issueDate', header: 'Дата выдачи', width: 12, date: true },
    { key: 'horizon', header: 'Горизонт', width: 11 },
    { key: 'passSeries', header: 'Паспорт: серия', width: 9 },
    { key: 'passNumber', header: 'Паспорт: номер', width: 11 },
    { key: 'passIssued', header: 'Паспорт: кем выдан', width: 30, wrap: true },
    { key: 'passCode', header: 'Код подразд.', width: 11 },
    { key: 'passDate', header: 'Паспорт: дата выдачи', width: 12, date: true },
    { key: 'regAddress', header: 'Прописка', width: 40, wrap: true },
    { key: 'address', header: 'Адрес (факт.)', width: 34, wrap: true },
    { key: 'city', header: 'Город', width: 16 },
    { key: 'notes', header: 'Примечание', width: 28, wrap: true },
    { key: 'empId', header: 'ID допуска', width: 9 },
    { key: 'n', header: '№', width: 5, center: true }
  ];

  ws.columns = COLUMNS.map((c) => ({ key: c.key, width: c.width }));
  const HEADERS = COLUMNS.map((c) => c.header);
  const colNo = (key) => COLUMNS.findIndex((c) => c.key === key) + 1;

  const headerRow = ws.addRow(HEADERS);
  headerRow.height = 34;
  headerRow.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' }, name: 'Arial', size: 10 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: FILL.header } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = ALL_BORDERS;
  });

  let n = 0;
  for (const it of list) {
    n += 1;
    const e = it.employee || {};
    const st = statusOf(it);
    const row = ws.addRow(COLUMNS.map((c) => {
      switch (c.key) {
        case 'status': return STATUS_LABEL[st];
        case 'doc': return s(it.fullName || it.label);
        case 'fio': return s(it.fio);
        case 'days': return Number.isFinite(Number(it.daysLeft)) ? Number(it.daysLeft) : null;
        case 'expiry': return toExcelDate(it.expiry);
        case 'kind': return s(it.categoryLabel || it.category);
        case 'role': return s(it.role || e.position);
        case 'phone': return tel(e.phone);
        case 'phone2': return tel(e.phone2);
        case 'wa': return tel(e.wa_phone);
        case 'snils': return s(e.snils);
        case 'inn': return s(e.inn);
        case 'birth': return toExcelDate(e.birth_date);
        case 'birthPlace': return s(e.birth_place);
        /* D-592 (верификатор 27.12.2026): при пустом номере допуска сюда
           раньше подставлялся `e.passport_data` — серия+номер ПАСПОРТА.
           В 35 из 47 строк «Номер документа» оказывался паспортным номером.
           Теперь только реальный номер документа допуска. */
        case 'number': return s(it.permitNumber || it.docNumber);
        case 'issuer': return s(it.issuer);
        case 'issueDate': return toExcelDate(it.issueDate);
        case 'horizon': return it.kind === 'passport' ? '90 дн. (паспорт)' : (it.horizonMonths === 3 ? '3 мес.' : '1 мес.');
        case 'passSeries': return s(e.passport_series || e.pass_series);
        case 'passNumber': return s(e.passport_number || e.pass_number);
        case 'passIssued': return s(e.passport_issued);
        case 'passCode': return s(e.passport_code);
        case 'passDate': return toExcelDate(e.passport_date);
        case 'regAddress': return s(e.registration_address);
        case 'address': return s(e.address);
        case 'city': return s(e.city);
        case 'notes': return s(it.notes);
        /* D-592: ID строки — это ID допуска (employee_permits.id), а не сотрудника;
           у паспорта своей строки допуска нет — пусто. */
        case 'empId': return Number(it.id) || null;
        case 'n': return n;
        default: return '';
      }
    }));

    const fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: statusFill(st) } };
    row.eachCell({ includeEmpty: true }, (cell, col) => {
      cell.font = { name: 'Arial', size: 10 };
      cell.border = ALL_BORDERS;
      cell.fill = fill;
      cell.alignment = { vertical: 'top', wrapText: false };
    });
    // Персональные стили по ключу колонки.
    for (const c of COLUMNS) {
      const cell = row.getCell(colNo(c.key));
      if (c.wrap) cell.alignment = { vertical: 'top', wrapText: true };
      if (c.center) cell.alignment = { vertical: 'top', horizontal: 'center' };
      if (c.date) {
        if (!cell.value) cell.value = '';
        else cell.numFmt = 'DD.MM.YYYY';
      }
    }
    const stCell = row.getCell(colNo('status'));
    stCell.font = { name: 'Arial', size: 10, bold: true,
      color: { argb: st === 'expired' ? 'FFB91C1C' : st === 'soon14' ? 'FFC2410C' : st === 'soon30' ? 'FF9A6700' : 'FF1D4ED8' } };
    stCell.alignment = { vertical: 'top', horizontal: 'center', wrapText: true };
    row.getCell(colNo('fio')).font = { name: 'Arial', size: 10, bold: true };
    row.getCell(colNo('doc')).font = { name: 'Arial', size: 10, bold: true };
    row.height = 18;
  }

  if (!list.length) {
    const empty = COLUMNS.map((c) => (c.key === 'status' ? '—' : (c.key === 'doc' ? 'Нет допусков, требующих внимания на выбранную дату' : '')));
    ws.addRow(empty);
  }

  // Автофильтр на всю таблицу (включая пустой случай — только заголовок).
  const lastRow = Math.max(1, ws.rowCount);
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: lastRow, column: HEADERS.length } };
  ws.getCell('A1').alignment = { vertical: 'middle', horizontal: 'center' };

  /* Печать (D-592, проверка «как выгружается»): 29 колонок в портрете давали
     18 страниц. Альбомная ориентация + «вписать по ширине» + повтор шапки
     на каждой странице — таблицу можно распечатать и читать без верстки. */
  ws.pageSetup = {
    orientation: 'landscape',
    paperSize: 9,                 // A4
    fitToPage: true,
    fitToWidth: 2,                // 29 колонок: в 1 страницу шрифт сжимался до ~2.3 pt
    fitToHeight: 0,
    printTitlesRow: '1:1',
    printArea: `A1:${ws.getColumn(HEADERS.length).letter}${lastRow}`,
    margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2, gutter: 0 },
    horizontalCentered: false,
    verticalCentered: false
  };
  ws.headerFooter = {
    oddHeader: '&L&"Arial,Bold"&10Допуски и удостоверения — Асгард-Сервис&R&"Arial,Regular"&10' + String(opts.asOfRu || ''),
    oddFooter: '&L&"Arial,Regular"&8Сформировано автоматически ASGARD CRM&R&"Arial,Regular"&8Стр. &P из &N'
  };

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

function xlsxFileName(asOfYmd) {
  const y = String(asOfYmd || '').replace(/[^\d-]/g, '') || new Date().toISOString().slice(0, 10);
  return `Допуски_и_удостоверения_${y}.xlsx`;
}

module.exports = {
  buildPermitsXlsx,
  xlsxFileName,
  toExcelDate,
  statusOf,
  STATUS_LABEL
};
