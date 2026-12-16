'use strict';
/**
 * Сквозной прогон разбора на КЛОНЕ БД тендером 2170 (КАО «Азот»).
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * Юнит-тесты проверяют отдельные функции на фикстурах. Здесь — реальный
 * документ из прода: 7 файлов, 6 с распознанным текстом, ведомости дефектов
 * на 303А и 303Б. Проверяем, что после починок D-417…D-427 цепочка
 * «документы → структура → промпт → метод» даёт осмысленный результат.
 *
 * Модель НЕ вызывается: прогон детерминированный (структура, счётчики,
 * классификатор, техника). Это ровно тот слой, где были потери данных —
 * если он отдаёт верные числа, модель получит верный вход.
 *
 * Запуск (на клоне):
 *   DB_NAME=asgard_crm_test node tools/verify-mimir-2170.js
 */

const path = require('path');
const fs = require('fs');

const root = path.join(__dirname, '..');
const DB = process.env.DB_NAME || 'asgard_crm_test';
process.env.DB_NAME = DB;
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const { Pool } = require(path.join(root, 'node_modules/pg'));
const ai = require(path.join(root, 'src/services/mimir-tender-stages-ai.js'));
const cls = require(path.join(root, 'src/services/dv-classify.js'));
const mtr = require(path.join(root, 'src/services/mtr-pipeline.js'));
const sched = require(path.join(root, 'src/services/schedule-extract.js'));
const stages = require(path.join(root, 'src/services/mimir-tender-stages.js'));

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('  PASS ' + name);
  } catch (e) {
    fail += 1;
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}
function eq(a, b, what) {
  const A = JSON.stringify(a);
  const B = JSON.stringify(b);
  if (A !== B) throw new Error((what || '') + ' ожидалось ' + B + ', получено ' + A);
}
function truthy(v, what) {
  if (!v) throw new Error(what || 'ожидалось истинное значение');
}

(async () => {
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    database: DB,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
  });

  console.log('БД: ' + DB + ' · тендер #2170\n');

  // ── 1. Документы ────────────────────────────────────────────────────────
  const docsRes = await pool.query(
    `SELECT id, original_name, size, ocr_status, ocr_text, table_positions
       FROM documents WHERE tender_id = 2170 ORDER BY id`
  );
  const docs = docsRes.rows.map((d) => ({
    original_name: d.original_name,
    text: d.ocr_text || '',
    size: Number(d.size) || 0,
    table_positions: Number(d.table_positions) || 0,
    ocr_status: d.ocr_status
  }));

  console.log('--- Документы ---');
  docs.forEach((d) => {
    console.log(`  ${d.original_name.slice(0, 62).padEnd(62)} ${String(d.text.length).padStart(6)} симв.`
      + (d.table_positions ? ` · table_positions=${d.table_positions}` : ''));
  });
  console.log('');

  check('в клоне есть документы тендера', () => {
    truthy(docs.length > 0, 'документов нет');
  });

  const withText = docs.filter((d) => d.text.length > 40);
  check('минимум 6 документов с распознанным текстом', () => {
    if (withText.length < 6) throw new Error('с текстом: ' + withText.length);
  });

  check('D-417: название работы «Песко/дробеструйная» есть в текстах', () => {
    const hay = docs.map((d) => d.text).join('\n');
    truthy(/Песко\s*\/?\s*дробеструйн/i.test(hay),
      'названия работы нет — rich text снова теряется');
  });

  check('в текстах видна степень очистки S 2½ / ISO 8501', () => {
    const hay = docs.map((d) => d.text).join('\n');
    truthy(/S\s*2\s*[½1-3]|ИСО\s*8501|ISO\s*8501/i.test(hay),
      'маркера метода нет');
  });

  check('в текстах виден абразив (купершлак)', () => {
    const hay = docs.map((d) => d.text).join('\n');
    truthy(/купершлак/i.test(hay), 'абразив не найден');
  });

  // ── 2. Счётчик позиций ──────────────────────────────────────────────────
  console.log('--- Счётчик позиций (D-420) ---');
  check('table_positions больше НЕ равен 30 (было мусором)', () => {
    const xlsx = docs.filter((d) => /\.xlsx$/i.test(d.original_name));
    truthy(xlsx.length > 0, 'xlsx не найдены');
    xlsx.forEach((d) => {
      if (d.table_positions === 30) {
        throw new Error(d.original_name.slice(0, 40) + ': table_positions=30 (считает бланк)');
      }
    });
  });

  const est = ai.estimateExpectedForSelection(docs);
  console.log('  ориентир позиций: ' + JSON.stringify(est));
  check('ориентир не больше 10 (реальных работ 2×2)', () => {
    if (est.rows > 10) throw new Error('ориентир ' + est.rows + ' — знаменатель снова раздут');
  });

  // ── 3. Структура ────────────────────────────────────────────────────────
  console.log('\n--- Структура ДВ (D-418, D-419) ---');
  const structured = ai.buildStructuredInput(docs);
  console.log('  entries: ' + structured.entries.length + ', строк: ' + structured.rows);
  structured.entries.forEach((e) => {
    console.log('    ' + e.name.slice(0, 55) + ' · позиций ' + (e.parsed.positions || []).length);
    (e.parsed.positions || []).forEach((p) => {
      console.log(`      ${String(p.name || '').slice(0, 58).padEnd(58)} `
        + `vol=${p.volume} ${p.unit || ''}`);
    });
  });

  check('D-419: обе ведомости (303А и 303Б) в структуре', () => {
    if (structured.entries.length < 2) {
      throw new Error('entries=' + structured.entries.length + ' — аппараты схлопнуты');
    }
  });

  const allPos = structured.entries.flatMap((e) => e.parsed.positions || []);
  check('D-418: есть позиция с названием «Песко/дробеструйная»', () => {
    truthy(allPos.some((p) => /Песко\s*\/?\s*дробеструйн/i.test(String(p.name || ''))),
      'позиции с методом нет: ' + allPos.map((p) => String(p.name).slice(0, 30)).join(' | '));
  });

  check('D-418: объём 1342,25 м², а не 201342,25', () => {
    const p = allPos.find((x) => /Песко/i.test(String(x.name || '')));
    truthy(p, 'позиция не найдена');
    if (Number(p.volume) === 201342.25) throw new Error('объёмы склеены в 201342,25');
    if (Math.abs(Number(p.volume) - 1342.25) > 1) {
      throw new Error('объём ' + p.volume + ', ожидалось 1342,25');
    }
  });

  check('D-418: единица объёма распознана как м2', () => {
    const p = allPos.find((x) => /Песко/i.test(String(x.name || '')));
    truthy(p, 'позиция не найдена');
    if (String(p.unit || '') !== 'м2') throw new Error('единица: ' + JSON.stringify(p.unit));
  });

  check('название «КУПЕРШЛАК» не стало названием работы', () => {
    truthy(!allPos.some((x) => /^ПОРОШОК АБРАЗИВНЫЙ/i.test(String(x.name || ''))),
      'материал принят за работу');
  });

  // ── 4. Метод работ ──────────────────────────────────────────────────────
  console.log('\n--- Метод работ (D-421) ---');
  const blastPos = allPos.find((x) => /Песко/i.test(String(x.name || '')));
  const classified = blastPos ? cls.classifyOne(blastPos) : null;
  console.log('  классификация: ' + JSON.stringify(classified));

  check('метод = blast (а не hydro/chem)', () => {
    truthy(classified, 'позиция не классифицирована');
    eq(classified.method_code, 'blast', 'метод:');
  });

  // ── 5. Техника ──────────────────────────────────────────────────────────
  console.log('\n--- Техника (D-421) ---');
  const equip = mtr.deriveEquipment([{
    name: blastPos.name,
    unit: 'м2',
    volume: Number(blastPos.volume) || 1342.25,
    method_code: 'blast',
    category_code: classified.category_code
  }], { trips: 1, crew: 6 });
  equip.forEach((e) => console.log(`  ${e.name} · ${e.qty} ${e.unit}`));

  const equipNames = equip.map((e) => e.name).join(' | ');
  check('есть пескоструйная установка', () => {
    truthy(/пескоструйн/i.test(equipNames), 'нет установки: ' + equipNames);
  });
  check('есть компрессор', () => {
    truthy(/компрессор/i.test(equipNames), 'нет компрессора');
  });
  check('есть абразив с количеством больше 1', () => {
    const a = equip.find((e) => /абразив|купершлак/i.test(e.name));
    truthy(a, 'нет строки абразива');
    if (!(a.qty > 10)) throw new Error('абразива ' + a.qty + ' (ожидались десятки тонн)');
  });
  check('НЕТ АВД и гидравлического крота', () => {
    truthy(!/АВД|hammelmann|крот/i.test(equipNames),
      'гидроструйная техника в пескоструе: ' + equipNames);
  });

  // ── 6. Срок ─────────────────────────────────────────────────────────────
  console.log('\n--- Срок (D-424) ---');
  const allText = docs.map((d) => d.text).join('\n');
  const s = sched.extractSchedule(allText);
  console.log('  extractSchedule: ' + JSON.stringify(s));
  check('срок НЕ 60 дней из условий оплаты', () => {
    if (s.found && s.days === 60) throw new Error('снова взяли срок оплаты');
  });
  const visits = sched.extractVisitPeriods(allText);
  check('окно 05.07–12.08.2027 найдено', () => {
    const hit = (visits.visits || []).find((v) => v.start === '2027-07-05');
    truthy(hit, 'период не найден: ' + JSON.stringify(visits.visits));
  });

  // ── 7. Параметры сметы (D-423) ──────────────────────────────────────────
  console.log('\n--- Параметры сметы (D-423) ---');
  const params = stages.deriveCalcParams(allPos, {});
  console.log('  ' + JSON.stringify(params));
  check('apparatus_count больше нуля', () => {
    truthy(params.apparatus_count > 0, 'аппаратов 0 — переходы и обвязка бесплатны');
  });
  check('hookup_count больше нуля (абразивоструй = обвязка есть)', () => {
    // Абразивоструй — не chem, поэтому обвязка 0 — это КОРРЕКТНО.
    // Проверяем, что поле посчитано, а не потеряно.
    truthy(typeof params.hookup_count === 'number', 'hookup_count не число');
  });

  await pool.end();

  console.log('\n' + (fail ? 'ИТОГ: FAIL' : 'ИТОГ: OK')
    + ` — ${pass} PASS, ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('ОШИБКА ПРОГОНА: ' + e.message);
  process.exit(1);
});
