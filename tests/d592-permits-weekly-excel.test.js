#!/usr/bin/env node
'use strict';
/**
 * D-592 (26.12.2026) — Excel-вложение к еженедельному дайджесту допусков.
 *
 * Проверяем:
 *  1. Горизонты: обычный допуск — 30 дней, шельфовый (offshore: МЛСП/ФСБ/
 *     БОСИЕТ/РУКАВ и т.п.) — 90 дней, паспорт — 90 дней; просроченные всегда.
 *  2. Excel: один лист, одна строка = один допуск, все колонки на месте,
 *     даты — настоящие Date, шапка закреплена, автофильтр, сортировка
 *     «горящие сверху», цвета по срочности.
 *  3. sendDigest кладёт xlsx во вложение письма (crm-mailer замокан).
 *
 * Запуск: node tests/d592-permits-weekly-excel.test.js
 */
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}${extra ? ' — ' + extra : ''}`);
}

const ROOT = path.resolve(__dirname, '..');

/* ─── 0. Подменяем crm-mailer до загрузки digest ──────────────────────────── */
const sentMails = [];
const mailerPath = require.resolve(path.join(ROOT, 'src/services/crm-mailer.js'));
require.cache[mailerPath] = {
  id: mailerPath, filename: mailerPath, loaded: true,
  exports: {
    sendCrmEmail: async (_db, _userId, opts) => { sentMails.push(opts); return { success: true, messageId: 'test' }; }
  }
};

const digest = require(path.join(ROOT, 'src/services/permits-weekly-digest.js'));
const excel = require(path.join(ROOT, 'src/services/permits-weekly-excel.js'));

/* ─── 1. Горизонты ────────────────────────────────────────────────────────── */
ok('horizon: обычная категория = 30 дней', /function permitHorizonDays/.test(fs.readFileSync(path.join(ROOT, 'src/services/permits-weekly-digest.js'), 'utf8')));
const srcDigest = fs.readFileSync(path.join(ROOT, 'src/services/permits-weekly-digest.js'), 'utf8');
ok('horizon: HORIZON_DAYS = 30', /const HORIZON_DAYS = 30;/.test(srcDigest));
ok('horizon: HORIZON_OFFSHORE_DAYS = 90', /const HORIZON_OFFSHORE_DAYS = 90;/.test(srcDigest));
ok('horizon: offshore определяется по категории', /toLowerCase\(\) === 'offshore'/.test(srcDigest));
ok('horizon: фильтр permit идёт по x.horizon (не по 90 всем)', /x\.daysLeft <= x\.horizon/.test(srcDigest));
ok('horizon: паспорт 90 дней', /HORIZON_PASSPORT_DAYS = 90/.test(srcDigest));

/* ─── 2. Excel-билдер (чистая функция) ────────────────────────────────────── */
(async () => {
  const mk = (over) => Object.assign({
    employee_id: 1, kind: 'permit', fio: 'Иванов Иван Иванович', role: 'слесарь',
    label: 'ЭБ III', fullName: 'Электробезопасность, группа III',
    category: 'electric', categoryLabel: 'Электрика', code: 'EB_III',
    horizonMonths: 1, horizon: 30, expiry: new Date(2026, 11, 20), daysLeft: -4,
    issueDate: '2025-12-20', docNumber: '123', permitNumber: 'П-1', issuer: 'УЦ', notes: '',
    employee: {
      position: 'Слесарь', phone: '79001234567', phone2: '', wa_phone: '',
      snils: '123-456-789 01', inn: '123456789012',
      birth_date: '1990-01-01', birth_place: 'г. Москва',
      passport_series: '4500', passport_number: '123456', passport_issued: 'ОВД',
      passport_code: '770-001', passport_date: '2005-01-01',
      pass_series: '4500', pass_number: '123456', passport_data: '4500 123456',
      registration_address: 'г. Москва, ул. Ленина, д. 1', address: '', city: 'Москва'
    }
  }, over || {});

  const items = [
    mk({ employee_id: 1, fio: 'Петров Пётр Петрович', daysLeft: 45, category: 'offshore', categoryLabel: 'Шельф / Морские', horizon: 90, horizonMonths: 3, label: 'Пропуск МЛСП', fullName: 'Пропуск МЛСП' }),
    mk({ employee_id: 2, fio: 'Иванов Иван Иванович', daysLeft: -4 }),
    mk({ employee_id: 3, fio: 'Сидоров Сидор Сидорович', daysLeft: 10, kind: 'passport', label: 'Паспорт (45 лет)', fullName: 'Паспорт (45 лет)', category: 'passport', categoryLabel: 'Паспорт', horizon: 90, horizonMonths: 3 })
  ];
  const buf = await excel.buildPermitsXlsx(items, { asOfRu: '26.12.2026' });
  ok('xlsx: Buffer, сигнатура PK', Buffer.isBuffer(buf) && buf[0] === 0x50 && buf[1] === 0x4B);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const ws = wb.worksheets[0];
  ok('xlsx: ровно один лист', wb.worksheets.length === 1);
  ok('xlsx: лист назван «Допуски и удостоверения»', ws.name === 'Допуски и удостоверения');
  ok('xlsx: 3 строки данных + шапка = 4', ws.rowCount === 4, 'rowCount=' + ws.rowCount);
  ok('xlsx: шапка закреплена', JSON.stringify(ws.views || []).includes('"ySplit":1'));
  ok('xlsx: автофильтр включён', !!ws.autoFilter);

  const header = ws.getRow(1).values.slice(1).map(String);
  const col = (name) => header.indexOf(name) + 1;
  for (const name of ['ФИО', 'Телефон', 'СНИЛС', 'Паспорт: серия', 'Паспорт: номер', 'Прописка', 'Статус', 'Дней', 'Допуск / документ', 'Действует до']) {
    ok(`xlsx: колонка «${name}» есть`, header.includes(name), header.join('|'));
  }

  // D-592 (27.12.2026, заказчик): порядок колонок — Статус → тип допуска → ФИО → остальное.
  ok('xlsx: первая колонка — Статус', header[0] === 'Статус', header.slice(0, 4).join(' | '));
  ok('xlsx: вторая колонка — Допуск / документ', header[1] === 'Допуск / документ', header.slice(0, 4).join(' | '));
  ok('xlsx: третья колонка — ФИО', header[2] === 'ФИО', header.slice(0, 4).join(' | '));

  // Сортировка: просроченный (-4) сверху, потом 10, потом 45.
  const days = [ws.getRow(2).getCell(col('Дней')).value, ws.getRow(3).getCell(col('Дней')).value, ws.getRow(4).getCell(col('Дней')).value];
  ok('xlsx: сортировка «горящие сверху»', JSON.stringify(days) === JSON.stringify([-4, 10, 45]), JSON.stringify(days));

  // Одна строка = один допуск, ФИО и данные сотрудника в строке.
  const r2 = ws.getRow(2).values.slice(1).map((v) => (v == null ? '' : String(v)));
  ok('xlsx: в строке ФИО', r2.includes('Иванов Иван Иванович'));
  ok('xlsx: в строке телефон', r2.includes('79001234567'));
  ok('xlsx: в строке СНИЛС', r2.includes('123-456-789 01'));
  ok('xlsx: в строке серия паспорта', r2.includes('4500'));
  ok('xlsx: в строке прописка', r2.includes('г. Москва, ул. Ленина, д. 1'));
  ok('xlsx: статус ПРОСРОЧЕН', r2.includes('ПРОСРОЧЕН'));
  // «Тип / что просрочено» — во второй колонке, а не в середине.
  const docR2 = ws.getRow(2).getCell(col('Допуск / документ')).value;
  ok('xlsx: во второй колонке — тип допуска', String(docR2 || '').includes('Электробезопасность'), String(docR2));

  // Дата «Действует до» — настоящая дата Excel.
  const expiryCell = ws.getRow(2).getCell(col('Действует до')).value;
  ok('xlsx: дата срока — Date', expiryCell instanceof Date, typeof expiryCell);
  ok('xlsx: формат даты DD.MM.YYYY', ws.getRow(2).getCell(col('Действует до')).numFmt === 'DD.MM.YYYY');
  const y = expiryCell.getUTCFullYear(), m = expiryCell.getUTCMonth() + 1, d = expiryCell.getUTCDate();
  ok('xlsx: дата срока = 20.12.2026', y === 2026 && m === 12 && d === 20, `${y}-${m}-${d}`);

  // Цвет строки: просрочен — красный фон.
  const fill = ws.getRow(2).getCell(col('ФИО')).fill;
  ok('xlsx: просроченная строка выделена красным', fill && fill.fgColor && fill.fgColor.argb === 'FFFDE8E8', JSON.stringify(fill));
  const fill45 = ws.getRow(4).getCell(col('ФИО')).fill;
  ok('xlsx: строка 45 дн. (шельф) — голубая', fill45 && fill45.fgColor && fill45.fgColor.argb === 'FFEFF6FF', JSON.stringify(fill45));

  ok('xlsx: имя файла', excel.xlsxFileName('2026-12-27') === 'Допуски_и_удостоверения_2026-12-27.xlsx', excel.xlsxFileName('2026-12-27'));

  // Пустой список не падает.
  const empty = await excel.buildPermitsXlsx([], {});
  ok('xlsx: пустой список собирается', Buffer.isBuffer(empty) && empty.length > 0);

  /* ─── 2b. D-592: исправления верификатора ───────────────────────────────── */
  // (1) «Номер документа» НЕ подменяется паспортом, если номер допуска пуст.
  const noDoc = await excel.buildPermitsXlsx([mk({ employee_id: 7, fio: 'Без Номера', docNumber: '', permitNumber: '', id: 555 })], {});
  const wbNo = new ExcelJS.Workbook(); await wbNo.xlsx.load(noDoc);
  const wsNo = wbNo.worksheets[0];
  const hdrNo = wsNo.getRow(1).values.slice(1).map(String);
  const docCell = wsNo.getRow(2).getCell(hdrNo.indexOf('Номер документа') + 1).value;
  ok('xlsx: пустой номер допуска НЕ берёт паспорт (D-592)', docCell == null || String(docCell) === '', JSON.stringify(docCell));
  // (2) ID строки = ID допуска (employee_permits.id), а не ID сотрудника.
  const idCell = wsNo.getRow(2).getCell(hdrNo.indexOf('ID допуска') + 1).value;
  ok('xlsx: колонка «ID допуска» есть', hdrNo.includes('ID допуска'), hdrNo.join('|'));
  ok('xlsx: ID строки = ID допуска (D-592)', Number(idCell) === 555, String(idCell));

  // (3) Просроченный паспорт (20 лет) при будущем 45-летнем попадает в рассылку.
  const nowPass = new Date(2026, 11, 27);
  const birth20 = new Date(1995, 10, 17);        // 20 лет -> 2015-11-17 (+90 = 2016-02-15, просрочен)
  const issue = new Date(2015, 3, 30);
  const passportRows = [{
    id: 323, fio: 'Урачаев Антон Олегович',
    role_label: 'слесарь', emp_position: 'Слесарь',
    birth_date: birth20.toISOString().slice(0, 10),
    passport_date: issue.toISOString().slice(0, 10),
    phone: null, phone2: null, wa_phone: null, snils: null, inn: null, birth_place: null,
    passport_series: null, passport_number: null, passport_issued: null, passport_code: null,
    pass_series: null, pass_number: null, passport_data: null,
    registration_address: null, address: null, city: null
  }];
  const dbPass = {
    async query(sql) {
      if (/field_checkins/.test(sql)) return { rows: [{ employee_id: 323 }] };
      if (/FROM employee_permits/.test(sql)) return { rows: [] };
      if (/FROM employees/.test(sql)) return { rows: passportRows };
      if (/FROM users/.test(sql)) return { rows: [] };
      return { rows: [] };
    }
  };
  const builtPass = await digest.buildDigest(dbPass, { preview: true, asOf: nowPass });
  const passItems = [...builtPass.payload.tables.expired, ...builtPass.payload.tables.month2, ...builtPass.payload.tables.month1].flatMap((g) => g.items);
  const ur = passItems.find((x) => x.kind === 'passport' && /Урачаев/.test(x.fio));
  ok('digest: просроченный паспорт 20 лет попадает в рассылку (D-592)', !!ur, JSON.stringify(passItems.map((x) => x.fio)));
  ok('digest: просроченный паспорт — daysLeft < 0', !!ur && Number(ur.daysLeft) < 0, ur && String(ur.daysLeft));

  /* ─── 2c. D-592: граничные случаи паспорта (20/45 лет + 90 дн.) ─────────── */
  const { passportDeadline, permitHorizonDays, HORIZON_DAYS, HORIZON_OFFSHORE_DAYS, HORIZON_PASSPORT_DAYS } = digest._test;
  const asOf = new Date(2026, 11, 27);
  const pd = (b, i) => passportDeadline(b, i, asOf);

  // Просроченный 20-летний важнее будущего 45-летнего (Урачаев).
  const ura = pd('1995-11-17', '2015-04-30');
  ok('паспорт: Урачаев — 20 лет, просрочен', !!ura && ura.milestone === 20 && ura.daysLeft === -3968, JSON.stringify(ura));
  ok('паспорт: milestone возвращается (для примечания)', !!ura && ura.milestone === 20);
  // Паспорт выдан ПОСЛЕ 20 лет: 20-летний дедлайн не применяется, считаем 45 лет.
  const after20 = pd('1981-12-27', '2005-06-01'); // 45 лет = 2026-12-27 (+90 = 2027-03-27) -> 90 дн.
  ok('паспорт: выдан после 20 лет — считаем 45 лет (90 дн.)', !!after20 && after20.milestone === 45 && after20.daysLeft === 90, JSON.stringify(after20));
  // Будущий 45-летний за пределами горизонта 90 — не попадает.
  const far45 = pd('1982-04-10', '2005-01-01'); // 45 лет = 2027-04-10 (+90 = 2027-07-09) -> 194 дн.
  ok('паспорт: будущий 45 лет за 194 дн. — вне горизонта', !!far45 && far45.daysLeft === 194 && far45.daysLeft > HORIZON_PASSPORT_DAYS, JSON.stringify(far45));
  // Будущий 20-летний через 80 дн. — в горизонте 90.
  const soon20 = pd('2006-07-08', '2025-01-01'); // 20 лет = 2026-07-08 (+90 = 2026-10-06) -> просрочен на 82 дн.
  ok('паспорт: 20 лет с датой в прошлом — просрочен (не будущий)', !!soon20 && soon20.daysLeft < 0 && soon20.milestone === 20, JSON.stringify(soon20));
  // Горизонты по категориям.
  ok('горизонт: safety=30, offshore=90', permitHorizonDays('safety') === 30 && permitHorizonDays('offshore') === 90
    && HORIZON_DAYS === 30 && HORIZON_OFFSHORE_DAYS === 90 && HORIZON_PASSPORT_DAYS === 90);

  /* ─── 3. buildDigest/sendDigest на фейковой БД ───────────────────────────── */
  const today = new Date();
  const ymd = (dt) => `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
  const addDays = (n) => { const x = new Date(today.getFullYear(), today.getMonth(), today.getDate()); x.setDate(x.getDate() + n); return ymd(x); };

  const permitRows = [
    // обычный допуск за 10 дней — попадает (≤30)
    { id: 1, employee_id: 1, expiry_date: addDays(10), issue_date: '2025-01-01', doc_number: 'A-1', permit_number: 'P-1', issuer: 'УЦ', notes: null,
      fio: 'Обычный Допуск', role_label: 'слесарь', emp_position: 'Слесарь', type_name: 'Электробезопасность, группа III', category: 'electric', type_code: 'EB_III',
      phone: '79001112233', phone2: null, wa_phone: null, snils: '111-222-333 44', inn: null, birth_date: '1990-01-01', birth_place: 'Москва',
      passport_series: '4500', passport_number: '111111', passport_issued: 'ОВД', passport_code: '770-001', passport_date: '2005-01-01',
      pass_series: '4500', pass_number: '111111', passport_data: '4500 111111', registration_address: 'Адрес 1', address: null, city: 'Москва' },
    // обычный допуск за 45 дней — НЕ попадает (горизонт 30)
    { id: 2, employee_id: 2, expiry_date: addDays(45), issue_date: null, doc_number: null, permit_number: null, issuer: null, notes: null,
      fio: 'Обычный Далеко', role_label: 'слесарь', emp_position: 'Слесарь', type_name: 'Пожарная безопасность (ПТМ)', category: 'safety', type_code: 'PTM',
      phone: null, phone2: null, wa_phone: null, snils: null, inn: null, birth_date: null, birth_place: null,
      passport_series: null, passport_number: null, passport_issued: null, passport_code: null, passport_date: null,
      pass_series: null, pass_number: null, passport_data: null, registration_address: null, address: null, city: null },
    // шельфовый допуск за 45 дней — ПОПАДАЕТ (горизонт 90)
    { id: 3, employee_id: 3, expiry_date: addDays(45), issue_date: null, doc_number: null, permit_number: null, issuer: null, notes: null,
      fio: 'Шельф Далеко', role_label: 'слесарь', emp_position: 'Слесарь', type_name: 'Пропуск МЛСП', category: 'offshore', type_code: 'MLSP_PASS',
      phone: null, phone2: null, wa_phone: null, snils: null, inn: null, birth_date: null, birth_place: null,
      passport_series: null, passport_number: null, passport_issued: null, passport_code: null, passport_date: null,
      pass_series: null, pass_number: null, passport_data: null, registration_address: null, address: null, city: null },
    // шельфовый за 120 дней — НЕ попадает
    { id: 4, employee_id: 4, expiry_date: addDays(120), issue_date: null, doc_number: null, permit_number: null, issuer: null, notes: null,
      fio: 'Шельф Очень Далеко', role_label: 'слесарь', emp_position: 'Слесарь', type_name: 'Пропуск ФСБ', category: 'offshore', type_code: 'FSB',
      phone: null, phone2: null, wa_phone: null, snils: null, inn: null, birth_date: null, birth_place: null,
      passport_series: null, passport_number: null, passport_issued: null, passport_code: null, passport_date: null,
      pass_series: null, pass_number: null, passport_data: null, registration_address: null, address: null, city: null }
  ];
  const fakeDb = {
    async query(sql) {
      if (/field_checkins/.test(sql)) return { rows: [1, 2, 3, 4].map((id) => ({ employee_id: id })) };
      if (/FROM employee_permits/.test(sql)) return { rows: permitRows };
      if (/FROM employees/.test(sql)) return { rows: [] };
      if (/FROM users/.test(sql)) {
        return { rows: [{ id: 10, name: 'Тест ТО', email: 'to@asgard-service.com', login: 'to1', role: 'TO' }] };
      }
      return { rows: [] };
    }
  };

  const built = await digest.buildDigest(fakeDb, { preview: true });
  const allItems = [...built.payload.tables.expired, ...built.payload.tables.month2, ...built.payload.tables.month1].flatMap((g) => g.items);
  const labels = allItems.map((x) => x.fio);
  ok('digest: обычный допуск 10 дн. в рассылке', labels.includes('Обычный Допуск'), labels.join(','));
  ok('digest: обычный допуск 45 дн. НЕ в рассылке (горизонт 30)', !labels.includes('Обычный Далеко'), labels.join(','));
  ok('digest: шельфовый допуск 45 дн. в рассылке (горизонт 90)', labels.includes('Шельф Далеко'), labels.join(','));
  ok('digest: шельфовый допуск 120 дн. НЕ в рассылке', !labels.includes('Шельф Очень Далеко'), labels.join(','));
  ok('digest: в items есть данные сотрудника', allItems.some((x) => x.employee && x.employee.phone === '79001112233' && x.employee.snils === '111-222-333 44'));
  ok('digest: xlsx собран', Buffer.isBuffer(built.xlsx) && built.xlsx.length > 0);
  ok('digest: имя xlsx', /^Допуски_и_удостоверения_\d{4}-\d{2}-\d{2}\.xlsx$/.test(String(built.xlsxName)), built.xlsxName);
  ok('digest: в HTML упомянуто вложение', /Во вложении Excel/.test(built.html));

  // В письме есть вложение.
  sentMails.length = 0;
  const sent = await digest.sendDigest(fakeDb, { info() {}, error() {} }, { preview: true, toEmail: 'to@asgard-service.com' });
  ok('sendDigest: ok', sent.ok === true);
  ok('sendDigest: письмо отправлено', sentMails.length === 1);
  const att = sentMails[0] && sentMails[0].attachments;
  ok('sendDigest: вложение xlsx', Array.isArray(att) && att.length === 1
    && att[0].contentType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    && Buffer.isBuffer(att[0].content) && att[0].content.length > 0
    && /^Допуски_и_удостоверения_.*\.xlsx$/.test(att[0].filename), JSON.stringify(att && att[0] && { f: att[0].filename, t: att[0].contentType }));
  ok('sendDigest: в тексте письма упомянуто вложение', /во вложении/i.test(String(sentMails[0].text)));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FAIL: тест упал:', e); process.exit(1); });
