#!/usr/bin/env node
'use strict';
/**
 * tests/mimir-all-access.test.js — Мимир видит всю информацию СРМ.
 *
 * ── Решение заказчика 05.12.2026 ────────────────────────────────────────
 * «Мимир должен видеть все, сканы, текст, любые файлы, и тд. все что есть,
 * звонки, разговоры, абсолютно все... в том числе даем возможность прислать
 * в чат все файлы даже не созданные им.... далее будем делать матрицу
 * доступа».
 *
 * Что проверяется:
 *   A1 роли больше не режут данные (PM/TO/HR/склад видят счета и зарплаты);
 *   A2 секреты закрыты ДЛЯ ВСЕХ, включая ADMIN (раньше ADMIN проходил);
 *   A3 send_file находит файл по каждому источнику;
 *   A4 безопасность пути: `..`, чужой корень, внешний URL, префикс-обман;
 *   A5 list_files показывает папки и сводку;
 *   A6 get_call отдаёт транскрипт по id и не льёт его в списке;
 *   A7 get_payments проверяет файл на ДИСКЕ, а не только поле в базе;
 *   A8 инструменты зарегистрированы: TOOLS, реестр, русские названия.
 *
 * Usage: node tests/mimir-all-access.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-agent-tools.js'), 'utf8');
const SCHEMA = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-schema.js'), 'utf8');
const REG = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-tools-registry.js'), 'utf8');
const NAMES = fs.readFileSync(path.join(ROOT, 'public', 'assets', 'js', 'mimir_stream_names.js'), 'utf8');

let passed = 0;
let failed = 0;
function check(label, fn) {
  try { fn(); passed += 1; console.log('PASS ' + label); }
  catch (e) { failed += 1; console.log('FAIL ' + label + ' — ' + e.message); }
}

/** Тело хендлера до следующего `async`. */
function body(name) {
  const i = SRC.indexOf('async ' + name + '(db, user, args)');
  if (i < 0) throw new Error('нет хендлера ' + name);
  const next = SRC.indexOf('\n  async ', i + 10);
  return SRC.slice(i, next > 0 ? next : i + 6000);
}
/** Определение инструмента для модели. */
function def(name) {
  const i = SRC.indexOf("name: '" + name + "'");
  if (i < 0) throw new Error('нет определения ' + name);
  const next = SRC.indexOf("name: '", i + 10);
  return SRC.slice(i, next > 0 ? next : i + 2000);
}

(async () => {
  // ── A1: роли не режут данные ─────────────────────────────────────────
  check('A1 RBAC не содержит ролевых запретов на данные', () => {
    // Старые ветки резали чтение по роли. Их не должно остаться.
    for (const bad of ['isPM(role)', 'isTO(role)', 'isHR(role)', 'isBUH(role)']) {
      assert.ok(SCHEMA.indexOf(bad) === -1,
        'осталась ролевая ветка ' + bad + ' — она снова спрячет данные');
    }
    // `pmScope` может упоминаться в комментарии (объясняем, почему не
    // применяем), но ВЫЗОВА быть не должно.
    assert.ok(!/await pmScope\(/.test(SCHEMA),
      'pmScope всё ещё фильтрует запросы Мимира');
    assert.ok(/return query;/.test(SCHEMA), 'запрос не возвращается без фильтров');
  });

  // ── A2: секреты закрыты для всех ─────────────────────────────────────
  check('A2 секреты закрыты для всех ролей, включая ADMIN', () => {
    const i = SCHEMA.indexOf('async function applyRBAC');
    const seg = SCHEMA.slice(i, i + 3000);
    assert.ok(/password_hash/.test(seg), 'нет запрета на password_hash');
    assert.ok(/refresh_token|access_token/.test(seg), 'нет запрета на токены');
    // Проверка обязана стоять ДО возврата запроса, иначе ADMIN её обойдёт.
    const guardPos = seg.search(/password_hash/);
    const returnPos = seg.search(/return query;/);
    assert.ok(guardPos > 0 && returnPos > guardPos,
      'проверка секретов стоит после возврата — ADMIN проходит мимо');
  });

  // ── A3: send_file по источникам ──────────────────────────────────────
  check('A3 send_file знает все источники файлов', () => {
    const b = body('send_file');
    for (const src of ['payment_invoice', 'document', 'doc_registry',
      'email_attachment', 'call', 'upload_path']) {
      assert.ok(b.indexOf(src) !== -1, 'нет источника ' + src);
    }
    // Оба поля платежа: скан счёта И платёжка.
    assert.ok(/pp_file_path/.test(b), 'не смотрит pp_file_path (платёжка)');
    assert.ok(/file_path/.test(b), 'не смотрит file_path (скан счёта)');
    // Файла нет — честный отказ, а не пустая строка.
    assert.ok(/не найдено/.test(b), 'нет честного отказа');
  });

  // ── A4: безопасность пути ────────────────────────────────────────────
  check('A4 путь не выходит за разрешённые корни', () => {
    const i = SRC.indexOf('function safeUploadPath');
    assert.ok(i > 0, 'нет safeUploadPath');
    const next = SRC.indexOf('\nfunction ', i + 10);
    const fnSrc = SRC.slice(i, next > 0 ? next : i + 3000);
    const sandbox = { require: (m) => require(m), process, module: { exports: {} } };
    vm.createContext(sandbox);
    vm.runInContext(fnSrc + '\nmodule.exports = safeUploadPath;', sandbox);
    const safe = sandbox.module.exports;

    const must = (p, why) => {
      const r = safe(p);
      assert.ok(r && r.ok === false, why + ': путь прошёл (' + p + ')');
    };
    must('uploads/../../etc/passwd', 'traversal');
    must('/etc/passwd', 'чужой корень');
    must('http://evil.com/a.pdf', 'внешний URL');
    must('uploadsBAD/x', 'префикс-обман');
    must('', 'пустой путь');
  });

  // ── A5: list_files ───────────────────────────────────────────────────
  check('A5 list_files показывает папки и сводку по источникам', () => {
    const b = body('list_files');
    assert.ok(/readdirSync/.test(b), 'не читает диск');
    assert.ok(/payment_invoices/.test(b), 'нет сводки по счетам');
    assert.ok(/pp_file_path/.test(b), 'нет счётчика платёжек');
  });

  // ── A6: get_call с транскриптом ──────────────────────────────────────
  check('A6 get_call отдаёт транскрипт, но не в списке', () => {
    const b = body('get_call');
    assert.ok(/transcript/.test(b), 'не читает transcript');
    assert.ok(/ai_summary/.test(b), 'не отдаёт резюме ИИ');
    // Потолок: длинный разговор не должен съесть контекст.
    assert.ok(/slice\(0, 12000\)|12000/.test(b), 'нет потолка на транскрипт');
    // В списке — только признак и длина.
    assert.ok(/tr_len|length\(coalesce\(transcript/.test(b),
      'в списке нет длины транскрипта вместо самого текста');
  });

  // ── A7: get_payments проверяет диск ──────────────────────────────────
  check('A7 get_payments проверяет файл на диске, а не поле в базе', () => {
    const b = body('get_payments');
    assert.ok(/safeUploadPath/.test(b), 'не проверяет существование файла');
    assert.ok(/БИТАЯ ССЫЛКА/.test(b),
      'нет честного «битая ссылка» — будет обещать несуществующий файл');
    assert.ok(/without_pp/.test(b), 'нет ответа на «где оплачено без платёжки»');
  });

  // ── A8: регистрация ──────────────────────────────────────────────────
  check('A8 новые инструменты зарегистрированы везде', () => {
    const names = ['send_file', 'list_files', 'get_call', 'get_chat',
      'get_email', 'get_payments', 'get_cash', 'get_approvals'];
    for (const n of names) {
      assert.ok(def(n).length > 0, 'нет определения ' + n);
      assert.ok(REG.indexOf("name: '" + n + "'") !== -1, n + ' нет в реестре');
      assert.ok(NAMES.indexOf(n + ':') !== -1, n + ' без русского названия');
    }
  });

  // ── A9: промпт запрещает «нет доступа» ───────────────────────────────
  check('A9 промпт требует искать, а не отказывать', () => {
    const chat = fs.readFileSync(path.join(ROOT, 'src', 'services', 'mimir-chat.js'), 'utf8');
    assert.ok(/Никогда не отвечай «нет доступа»/.test(chat),
      'нет прямого запрета отвечать «нет доступа»');
    assert.ok(/send_file/.test(chat), 'промпт не знает про send_file');
    assert.ok(/get_call/.test(chat), 'промпт не знает про звонки');
  });

  console.log('\n=== ИТОГ ===');
  console.log(failed ? `ПРОВАЛОВ: ${failed}` : `ВСЁ ЗЕЛЁНОЕ: ${passed} проверок`);
  process.exit(failed ? 1 : 0);
})();
