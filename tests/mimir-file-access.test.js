'use strict';
/**
 * Регрессия на обход прав к файлам (дефект 07.12.2026).
 *
 * Верификатор под ролью PM без прав на чужие объекты получил:
 *   • файл из чужой папки agent_files/{чужой id};
 *   • чужой счёт контрагента из uploads/payment-invoices (312 КБ).
 * Контур прав на данные работал (list_documents → NO_ACCESS), файловый
 * канал его обходил.
 *
 * Тест проверяет assertFilePathAccess без БД: она не нужна, правила
 * определяются ролью и путём.
 *
 * Запуск: node tests/mimir-file-access.test.js
 */

const assert = require('assert');

let pass = 0;
let fail = 0;

async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log('  OK   ' + name);
  } catch (e) {
    fail++;
    console.log('  FAIL ' + name + ' — ' + e.message);
  }
}

(async () => {
  const tools = require('../src/services/mimir-agent-tools');
  const { assertFilePathAccess } = tools;

  console.log('Права на файлы — регрессия обхода\n');

  const PM = { id: 3463, role: 'PM' };
  const OTHER_PM = { id: 3474, role: 'PM' };
  const DIRECTOR = { id: 3455, role: 'DIRECTOR_GEN' };
  const ADMIN = { id: 1, role: 'ADMIN' };
  const RP = { id: 5000, role: 'RP' };

  // ── Чужая папка агента ───────────────────────────────────────────────────
  await check('PM не читает чужую папку agent_files', async () => {
    const r = await assertFilePathAccess(null, OTHER_PM, '/agent_files/3463/секрет.txt');
    assert.strictEqual(r.ok, false, 'доступ выдан — обход не закрыт');
  });

  await check('PM читает СВОЮ папку agent_files', async () => {
    const r = await assertFilePathAccess(null, PM, '/agent_files/3463/отчёт.xlsx');
    assert.strictEqual(r.ok, true, 'свой файл недоступен — сломали обычную работу');
  });

  // ── Общий uploads: счета, документы ──────────────────────────────────────
  await check('PM не читает чужой счёт из uploads', async () => {
    const r = await assertFilePathAccess(null, PM, 'uploads/payment-invoices/1185от_14.07.26.pdf');
    assert.strictEqual(r.ok, false, 'чужой счёт читается — обход не закрыт');
  });

  await check('RP не читает произвольный uploads', async () => {
    const r = await assertFilePathAccess(null, RP, 'uploads/tender_docs/чужое_ТЗ.pdf');
    assert.strictEqual(r.ok, false, 'RP получил файл без привязки к объекту');
  });

  // ── Роли, видящие всё ────────────────────────────────────────────────────
  await check('DIRECTOR_GEN читает uploads', async () => {
    const r = await assertFilePathAccess(null, DIRECTOR, 'uploads/payment-invoices/x.pdf');
    assert.strictEqual(r.ok, true, 'директору закрыли доступ — сломали работу');
  });

  await check('ADMIN читает чужую папку агента', async () => {
    const r = await assertFilePathAccess(null, ADMIN, '/agent_files/9999/x.txt');
    assert.strictEqual(r.ok, true, 'админу закрыли доступ');
  });

  // ── Обходы пути ──────────────────────────────────────────────────────────
  await check('подмена пути с .. не даёт доступ', async () => {
    const r = await assertFilePathAccess(null, PM, '/agent_files/3463/../../agent_files/3474/x.txt');
    // Путь нормализуется safeUploadPath выше; здесь проверяем, что чужая
    // папка в любом виде не открывается для PM.
    assert.strictEqual(r.ok, false, 'обход через .. открыл чужую папку');
  });

  await check('без пользователя — отказ', async () => {
    const r = await assertFilePathAccess(null, null, '/agent_files/3463/x.txt');
    assert.strictEqual(r.ok, false, 'доступ без пользователя');
  });

  // ── Реальные вызовы инструментов ─────────────────────────────────────────
  await check('read_file(upload_path) чужой файл — отказ', async () => {
    const res = await tools.executeTool(null, OTHER_PM, 'read_file', {
      source: 'upload_path',
      path: '/agent_files/3463/секрет.txt',
    }, {});
    const s = String(res);
    assert.ok(/нельзя|нет доступа/i.test(s), 'read_file отдал чужой файл: ' + s.slice(0, 120));
  });

  console.log('\n─────────');
  console.log(`пройдено: ${pass}, провалено: ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('тест упал:', e);
  process.exit(1);
});
