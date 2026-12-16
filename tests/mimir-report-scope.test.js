'use strict';
/**
 * Отчёты Мимира: строки РП не должны вырезаться (01.12.2026).
 *
 * ── Дефект, который закрываем ─────────────────────────────────────────────
 * РП просил «расходы по АРХБУМ за апрель». Модель отдавала строки расходов
 * с их собственным `id` (5545) и без `work_id`. `scopeReportRows` искал
 * объект только в полях tender_id/work_id/pre_tender_id/id — ни одно не
 * совпадало, все строки вырезались, и РП получал «в ваших объектах нет
 * строк под этот отчёт». Права были исправны, данные тоже.
 *
 * Что проверяем:
 *  1. Строка с work_id своего объекта проходит.
 *  2. Строка с tender_id своего тендера проходит.
 *  3. Строка с чужим work_id вырезается.
 *  4. Строка с кодом работы (work_code) своего объекта проходит.
 *  5. Строка без всякой привязки вырезается (fail-closed).
 *  6. Строка-примитив (не объект) не роняет проверку.
 *
 * Запуск: node tests/mimir-report-scope.test.js
 */
require('dotenv').config();
const assert = require('assert');
const tools = require('../src/services/mimir-agent-tools');

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS ' + name); }
  catch (e) { fail += 1; console.log('FAIL ' + name + ' — ' + e.message); }
}

// ── Мок базы: только pmScope и запрос по кодам ─────────────────────────
// Пользователь 4610 — РП работ #10 и #11, тендера #887.
function makeDb() {
  return {
    query: async (sql, params) => {
      const q = String(sql);
      // pmScope: карточки канбана
      if (/personal_kanban_cards/.test(q)) {
        return { rows: [] };
      }
      // pmScope: работы по pm_id
      if (/FROM works WHERE pm_id/.test(q)) {
        return { rows: [{ id: 10 }, { id: 11 }] };
      }
      // pmScope: тендеры по pm_id
      if (/FROM tenders WHERE pm_id/.test(q)) {
        return { rows: [{ id: 887 }] };
      }
      // наш запрос по кодам
      // ── Строгая схема (01.12.2026) ─────────────────────────────────────
      // ДЕФЕКТ, который этот мок теперь ловит: код писал `work_code`, а в
      // базе колонка `work_number`. Запрос падал, catch глотал ошибку, и
      // разрешение по шифру молча не работало. Мок отвечал на любое
      // совпадение подстроки, поэтому тест был зелёным при неверном имени.
      // Теперь неизвестная колонка — честная ошибка, как в PostgreSQL.
      if (/work_number = ANY/.test(q)) {
        const codes = (params && params[0]) || [];
        const rows = [];
        if (codes.includes('АС-АРХБУМ-2026/03')) rows.push({ kind: 'works', id: '10', code: 'АС-АРХБУМ-2026/03' });
        if (codes.includes('AS-AZOT-TEST/26')) rows.push({ kind: 'works', id: '11', code: 'AS-AZOT-TEST/26' });
        return { rows };
      }
      if (/work_code\s*=/.test(q)) {
        const err = new Error('column "work_code" does not exist');
        err.code = '42703';
        throw err;
      }
      if (/registry_no = ANY/.test(q)) {
        const codes = (params && params[0]) || [];
        return { rows: codes.includes('REG-887') ? [{ kind: 'tenders', id: '887', code: 'REG-887' }] : [] };
      }
      return { rows: [] };
    }
  };
}

const USER = { id: 4610, role: 'PM' };

(async () => {
  const db = makeDb();
  const scopeReportRows = tools.__scopeReportRows;
  if (typeof scopeReportRows !== 'function') {
    console.log('SKIP: scopeReportRows не экспортирован для теста');
    process.exit(1);
  }

  // 1. Свой объект по work_id
  const r1 = await scopeReportRows(db, USER, [
    { work_id: 10, date: '01.04.2026', amount: 10000 }
  ]);
  check('строка с work_id своего объекта проходит', () => {
    assert.strictEqual(r1.rows.length, 1, 'вырезана своя строка');
    assert.strictEqual(r1.removed, 0);
  });

  // 2. Свой тендер по tender_id
  const r2 = await scopeReportRows(db, USER, [
    { tender_id: 887, title: 'АРХБУМ' }
  ]);
  check('строка с tender_id своего тендера проходит', () => {
    assert.strictEqual(r2.rows.length, 1, 'вырезана своя строка');
  });

  // 3. Чужой объект
  const r3 = await scopeReportRows(db, USER, [
    { work_id: 999, amount: 5000 }
  ]);
  check('строка с чужим work_id вырезается', () => {
    assert.strictEqual(r3.rows.length, 0, 'пропущена чужая строка');
    assert.strictEqual(r3.removed, 1);
  });

  // 4. Код работы вместо id
  const r4 = await scopeReportRows(db, USER, [
    { work_code: 'АС-АРХБУМ-2026/03', date: '01.04.2026', amount: 10000 }
  ]);
  check('строка с кодом своей работы проходит', () => {
    assert.strictEqual(r4.rows.length, 1, 'вырезана строка с кодом своего объекта');
  });

  // 4б. Номер реестра тендера
  const r4b = await scopeReportRows(db, USER, [
    { registry_no: 'REG-887', title: 'АРХБУМ' }
  ]);
  check('строка с номером реестра своего тендера проходит', () => {
    assert.strictEqual(r4b.rows.length, 1, 'вырезана строка с номером реестра');
  });

  // 4в. Чужой код — вырезается
  const r4c = await scopeReportRows(db, USER, [
    { work_code: 'ЧУЖОЙ-КОД', amount: 1 }
  ]);
  check('строка с чужим кодом вырезается', () => {
    assert.strictEqual(r4c.rows.length, 0, 'пропущена строка с чужим кодом');
  });

  // 5. Без привязки — вырезается
  const r5 = await scopeReportRows(db, USER, [
    { id: 5545, date: '01.04.2026', amount: 10000 }
  ]);
  check('строка без привязки к объекту вырезается (fail-closed)', () => {
    assert.strictEqual(r5.rows.length, 0, 'пропущена строка без объекта');
  });

  // 6. Не объект — не роняет
  const r6 = await scopeReportRows(db, USER, ['строка', 42]);
  check('примитивы не роняют проверку', () => {
    assert.strictEqual(r6.rows.length, 2);
  });

  // 7. Смешанный набор: свои проходят, чужие нет
  const r7 = await scopeReportRows(db, USER, [
    { work_id: 10, amount: 1 },
    { work_id: 999, amount: 2 },
    { work_code: 'AS-AZOT-TEST/26', amount: 3 }
  ]);
  check('смешанный набор: 2 своих из 3', () => {
    assert.strictEqual(r7.rows.length, 2, 'получено ' + r7.rows.length);
    assert.strictEqual(r7.removed, 1);
  });

  // 8. Полный доступ не фильтрует
  const admin = { id: 4604, role: 'ADMIN' };
  const r8 = await scopeReportRows(db, admin, [{ work_id: 999 }]);
  check('полный доступ не режет строки', () => {
    assert.strictEqual(r8.rows.length, 1);
  });

  // 9. Схема: ошибка БД не должна глотаться молча.
  //
  // Живой дефект 01.12.2026: код спрашивал `work_code`, колонка в базе
  // `work_number`. Запрос падал, catch молчал, разрешение по шифру тихо не
  // работало, строки РП вырезались — и понять это было нечем.
  //
  // Проверяем ДВА поведения:
  //   а) правильное имя колонки — строки разрешаются штатно (ok:true);
  //   б) база отвечает ошибкой схемы — наверх уходит понятная причина
  //      (ok:false со словом «схема»), а не молчаливое вырезание.
  const goodDb = {
    query: async (sql) => {
      const q = String(sql);
      if (/personal_kanban_cards/.test(q)) return { rows: [] };
      if (/FROM works WHERE pm_id/.test(q)) return { rows: [{ id: 10 }] };
      if (/FROM tenders WHERE pm_id/.test(q)) return { rows: [] };
      if (/SELECT 'works' AS kind/.test(q)) return { rows: [] };
      if (/SELECT 'tenders' AS kind/.test(q)) return { rows: [] };
      return { rows: [] };
    }
  };
  const rGood = await scopeReportRows(goodDb, USER, [{ work_code: 'X' }]);
  check('при верной схеме строки не ломают запрос', () => {
    assert.strictEqual(rGood.ok, true, 'ok должен быть true: ' + JSON.stringify(rGood));
  });

  // База, которая на любой запрос по коду отвечает ошибкой схемы — как
  // PostgreSQL на несуществующей колонке.
  const brokenDb = {
    query: async (sql) => {
      const q = String(sql);
      if (/personal_kanban_cards/.test(q)) return { rows: [] };
      if (/FROM works WHERE pm_id/.test(q)) return { rows: [{ id: 10 }] };
      if (/FROM tenders WHERE pm_id/.test(q)) return { rows: [] };
      if (/SELECT 'works' AS kind/.test(q)) {
        const e = new Error('column "work_number" does not exist');
        e.code = '42703';
        throw e;
      }
      if (/SELECT 'tenders' AS kind/.test(q)) return { rows: [] };
      return { rows: [] };
    }
  };
  const r9 = await scopeReportRows(brokenDb, USER, [{ work_code: 'X' }]);
  check('ошибка схемы не глотается, а сообщается', () => {
    assert.strictEqual(r9.ok, false, 'ошибка схемы проглочена — строки вырежутся молча');
    assert.ok(/схема/i.test(String(r9.error || '')), 'нет понятной причины: ' + r9.error);
  });

  // 10. Строки-МАССИВЫ (живой дефект на проде, 01.12.2026).
  // Модель кладёт строки массивами в порядке колонок — так требует описание
  // `rows`. У массива нет свойств work_id, поэтому раньше КАЖДАЯ своя
  // строка вырезалась и РП получал «в ваших объектах нет строк».
  const cols = [
    { key: 'work_id', label: 'Работа' },
    { key: 'num', label: 'Шифр' },
    { key: 'amount', label: 'Сумма, ₽' }
  ];
  const rArr = await scopeReportRows(db, USER, [
    [10, 'АС-АРХБУМ-2026/03', 10000],
    [999, 'ЧУЖАЯ', 5000]
  ], cols);
  check('строка-массив со своим work_id проходит', () => {
    assert.strictEqual(rArr.rows.length, 1, 'получено ' + rArr.rows.length + ' из 2');
    assert.strictEqual(rArr.rows[0][0], 10, 'прошла не та строка');
  });

  // 11. Массив без колонки work_id — fail-closed
  const rArr2 = await scopeReportRows(db, USER, [
    ['01.04.2026', 'материалы', 10000]
  ], [{ key: 'date', label: 'Дата' }, { key: 'cat', label: 'Статья' }, { key: 'sum', label: 'Сумма' }]);
  check('массив без work_id вырезается (fail-closed)', () => {
    assert.strictEqual(rArr2.rows.length, 0, 'пропущена строка без объекта');
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  process.exit(fail ? 1 : 0);
})();
