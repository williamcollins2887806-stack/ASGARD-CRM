#!/usr/bin/env node
'use strict';

/**
 * RBAC для query_data: РП не читает чужие объекты.
 *
 * Дефект 24.11.2026 (живая приёмка этапа 13, тендер 2195): блок `if (isPM)`
 * в `applyRBAC` был ПУСТЫМ — только комментарии. РП через `query_data` читал
 * любой чужой тендер, и в ответе было «Всего строк: 1».
 *
 * Доказываем:
 *  1. РП получает отказ на чужой тендер.
 *  2. РП получает отказ на чужую работу.
 *  3. РП читает свой тендер (из личных карточек).
 *  4. РП не видит выплаты и паспорта (было и раньше — не сломали).
 *  5. Рук ТО видит тендеры (не переусердствовали с ограничением).
 *  6. Директор видит всё.
 *  7. Запрос без конкретных id не блокируется ложно.
 *  8. Секреты (password_hash) режутся для не-админа.
 *  9. extractObjectIds находит id в типовых формах.
 * 10. extractObjectIds не путает id разных таблиц.
 *
 * Запуск: node tests/mimir-rbac-pm.test.js
 * БД не нужна: подставляем фейковый db.query.
 */

const assert = require('assert');
const path = require('path');

if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const schema = require(path.join(__dirname, '..', 'src', 'services', 'mimir-schema'));

// ── Фейковое соединение: у PM 3999 закреплён тендер 100 и работа 200 ──────
const MY_TENDER = 100;
const MY_WORK = 200;
const FAKE = {
  async query(sql, params) {
    const q = String(sql);
    if (/personal_kanban_cards/.test(q)) {
      return { rows: [{ entity_kind: 'tender', entity_id: MY_TENDER }] };
    }
    if (/FROM works\s+WHERE pm_id/.test(q)) {
      return { rows: [{ id: MY_WORK }] };
    }
    if (/FROM tenders\s+WHERE pm_id/.test(q)) {
      return { rows: [] };
    }
    return { rows: [] };
  }
};

const PM = { id: 3999, role: 'PM' };
const TO = { id: 3462, role: 'HEAD_TO' };
const DIR = { id: 2, role: 'DIRECTOR_GEN' };

async function reject(query, user, db) {
  try {
    await schema.applyRBAC(query, user, db || FAKE);
    return null; // не отказал
  } catch (e) {
    return e.message;
  }
}
async function allow(query, user, db) {
  try {
    await schema.applyRBAC(query, user, db || FAKE);
    return true;
  } catch (_) {
    return false;
  }
}

let pass = 0;
let fail = 0;
const bad = [];

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { pass += 1; console.log('PASS ' + name); })
    .catch((e) => { fail += 1; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); });
}

(async () => {
  await check('1. РП: чужой тендер → отказ', async () => {
    const msg = await reject('SELECT * FROM tenders WHERE id = 2195', PM);
    assert.ok(msg, 'отказа не было — чужой тендер прочитан!');
    assert.ok(/Нет доступа/.test(msg), 'невнятный отказ: ' + msg);
    assert.ok(/2195/.test(msg), 'в отказе нет номера: ' + msg);
  });

  await check('2. РП: чужая работа → отказ', async () => {
    const msg = await reject('SELECT * FROM works w WHERE w.id = 999', PM);
    assert.ok(msg, 'отказа не было');
    assert.ok(/Нет доступа/.test(msg), msg);
  });

  await check('3. РП: свой тендер разрешён', async () => {
    const ok = await allow('SELECT * FROM tenders WHERE id = ' + MY_TENDER, PM);
    assert.ok(ok, 'свой тендер заблокирован — ложное срабатывание');
  });

  await check('4. РП: своя работа разрешена', async () => {
    const ok = await allow('SELECT * FROM works WHERE id = ' + MY_WORK, PM);
    assert.ok(ok, 'своя работа заблокирована');
  });

  // ── Обновлено 15.12.2026: паритет прав ──────────────────────────────────
  // Раньше здесь ожидался отказ РП на `worker_payments`. Но в CRM выплаты
  // бригады РП ВИДИТ: `worker-payments.js:59` держит PM в `MANAGE_ROLES`, а
  // матрица `data.js` даёт РП `worker_payments`/`payroll_sheets`/
  // `employee_rates`. Ожидание «отказ» кодировало список, которого в UI нет,
  // и падало на любом честном паритете с интерфейсом.
  //
  // Проверяем то, что действительно верно: выплаты РП доступны (он считает
  // стоимость бригады), а КАССА компании и реестр печатей — нет.
  await check('5. РП: выплаты бригады доступны (как в UI)', async () => {
    const ok = await allow('SELECT * FROM worker_payments', PM);
    assert.ok(ok, 'РП потерял зарплаты бригады — регресс, в UI они у него есть');
  });

  await check('5б. РП: касса компании → отказ', async () => {
    const msg = await reject('SELECT * FROM cash_requests', PM);
    assert.ok(msg, 'касса компании не заблокирована у РП');
  });

  await check('5в. РП: реестр печатей → отказ', async () => {
    const msg = await reject('SELECT * FROM seals', PM);
    assert.ok(msg, 'печати не заблокированы у РП');
  });

  await check('6. РП: паспортные данные → отказ', async () => {
    const msg = await reject('SELECT passport FROM employees', PM);
    assert.ok(msg, 'паспорт не заблокирован');
  });

  await check('7. Рук ТО: тендеры разрешены (не переусердствовали)', async () => {
    const ok = await allow('SELECT * FROM tenders WHERE id = 2195', TO);
    assert.ok(ok, 'Рук ТО потерял доступ к тендерам');
  });

  await check('8. Директор: всё разрешено', async () => {
    const ok = await allow('SELECT * FROM tenders WHERE id = 2195', DIR);
    assert.ok(ok, 'директор потерял доступ');
  });

  await check('9. РП: агрегат без id не блокируется', async () => {
    const ok = await allow('SELECT COUNT(*) FROM tenders', PM);
    assert.ok(ok, 'счётчик заблокирован — ложное срабатывание');
  });

  // ── Обновлено 15.12.2026 ────────────────────────────────────────────────
  // Текст отказа изменился: секреты закрыты для ВСЕХ ролей, включая ADMIN
  // (раньше ADMIN проходил). Это усиление, а не ослабление, поэтому
  // проверяем смысл («закрыт для всех»), а не прежнюю формулировку
  // «конфиденциальные поля».
  await check('10. секреты режутся не-админу', async () => {
    const msg = await reject('SELECT password_hash FROM users', PM);
    assert.ok(msg, 'password_hash не заблокирован');
    assert.ok(/секрет|пароли|ключи|токены/i.test(msg), msg);
  });

  await check('10б. секреты закрыты и администратору', async () => {
    // Утечка ключа — компрометация системы, а не «лишние данные в отчёте».
    const msg = await reject('SELECT password_hash FROM users', { id: 1, role: 'ADMIN' });
    assert.ok(msg, 'ADMIN прочитал password_hash через query_data');
  });

  await check('11. extractObjectIds: форма «tenders WHERE id»', () => {
    const ids = schema.extractObjectIds('SELECT * FROM tenders WHERE id = 2195');
    assert.ok(ids.some((x) => x.table === 'tenders' && x.id === 2195),
      JSON.stringify(ids));
  });

  await check('12. extractObjectIds: форма «w.id = N» для works', () => {
    const ids = schema.extractObjectIds('SELECT * FROM works w WHERE w.id = 999');
    assert.ok(ids.some((x) => x.table === 'works' && x.id === 999), JSON.stringify(ids));
  });

  await check('13. extractObjectIds: tkp по tender_id → доступ к ТЕНДЕРУ', () => {
    const ids = schema.extractObjectIds('SELECT * FROM tkp WHERE tender_id = 1022');
    // Читая ТКП чужого тендера, РП получает чужие данные — проверяем тендер.
    assert.ok(ids.some((x) => x.table === 'tenders' && x.id === 1022),
      'не распознан тендер: ' + JSON.stringify(ids));
    assert.ok(!ids.some((x) => x.table === 'tkp' && x.id === 1022),
      'tender_id ошибочно принят за id ТКП: ' + JSON.stringify(ids));
  });

  await check('14. extractObjectIds: пустой список на агрегате', () => {
    const ids = schema.extractObjectIds('SELECT COUNT(*) FROM tenders');
    assert.strictEqual(ids.length, 0, JSON.stringify(ids));
  });

  await check('15. нет карточек/работ → fail-closed: чужой тендер НЕ читается', async () => {
    const empty = { async query() { return { rows: [] }; } };
    const msg = await reject('SELECT * FROM tenders WHERE id = 2195', PM, empty);
    assert.ok(msg, 'fail-open: РП без данных о привязке прочитал чужой тендер!');
    assert.ok(/Нет доступа/.test(msg), msg);
  });

  await check('16. нет карточек/работ → агрегат всё равно считается', async () => {
    const empty = { async query() { return { rows: [] }; } };
    const ok = await allow('SELECT COUNT(*) FROM tenders', PM, empty);
    assert.ok(ok, 'fail-closed сломал безобидный счётчик');
  });

  await check('17. нет карточек/работ → своя таблица без id не заблокирована', async () => {
    const empty = { async query() { return { rows: [] }; } };
    // Список работ без WHERE по id — не доступ к конкретному объекту.
    const ok = await allow('SELECT id, work_status FROM works LIMIT 10', PM, empty);
    assert.ok(ok, 'безобидный список заблокирован');
  });

  console.log('\nmimir-rbac-pm: ' + pass + '/' + (pass + fail) + ' проверок пройдено');
  if (fail) {
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})();
