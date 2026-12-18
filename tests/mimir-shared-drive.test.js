#!/usr/bin/env node
'use strict';
/**
 * mimir-shared-drive.test.js — общая папка офиса для Мимира (17.12.2026).
 *
 * ── Что проверяем ───────────────────────────────────────────────────────
 *   1. Роли: общая папка доступна всем рабочим ролям (чтение/запись/правка)
 *      и закрыта для полевых/служебных (FIELD_WORKER, BOT). Тот же список,
 *      что в UI (`shared-drive.js` ALL_ROLES) и в роуте.
 *   2. Инструменты: list_shared_drive (чтение), write_shared_file и
 *      edit_shared_file (запись → требуют подтверждения); read_file и
 *      send_file понимают source="shared_drive".
 *   3. Операции на временном корне SHARED_DRIVE_ROOT: создание txt/xlsx/docx/pdf,
 *      правка (find+replace, ячейка xlsx, пересборка PDF), копия .bak.
 *   4. Jail: выход за корень («..», абсолютный путь) отклоняется.
 *   5. Правка через инструменты возвращает контракт артефакта (url на
 *      /api/shared-drive/download) — карточка файла в чате.
 *
 * Запуск: node tests/mimir-shared-drive.test.js
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Временный корень общей папки ДО загрузки сервисов: ROOT считается при require.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'asgard-shared-drive-test-'));
fs.mkdirSync(path.join(TMP_ROOT, 'ObshayaAsgard'), { recursive: true });
process.env.SHARED_DRIVE_ROOT = TMP_ROOT;
if (!process.env.DB_PASSWORD) process.env.DB_PASSWORD = 'unit-test-no-connection';

const ROOT = path.join(__dirname, '..');
const driveFs = require(path.join(ROOT, 'src/services/shared-drive-fs'));
const ops = require(path.join(ROOT, 'src/services/shared-drive-ops'));
const tools = require(path.join(ROOT, 'src/services/mimir-agent-tools'));

const PM = { id: 3463, role: 'PM', name: 'РП' };
const TO = { id: 100, role: 'TO' };
const WAREHOUSE = { id: 101, role: 'WAREHOUSE' };
const FIELD = { id: 102, role: 'FIELD_WORKER' };
const BOT = { id: 103, role: 'BOT' };
const emptyDb = { query: async () => ({ rows: [] }) };

let pass = 0;
let fail = 0;
const bad = [];
async function check(name, fn) {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; bad.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
}

(async () => {
  console.log('=== 1. ПРАВА РОЛЕЙ ===');

  await check('рабочие роли имеют доступ к общей папке', () => {
    for (const r of ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'BUH', 'HR', 'HR_MANAGER',
      'PROC', 'WAREHOUSE', 'CHIEF_ENGINEER', 'OFFICE_MANAGER', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV']) {
      assert.strictEqual(driveFs.canAccessRole(r), true, 'роль без доступа: ' + r);
    }
  });

  await check('полевые и служебные роли закрыты', () => {
    for (const r of ['FIELD_WORKER', 'BOT', '', null, undefined, 'UNKNOWN']) {
      assert.strictEqual(driveFs.canAccessRole(r), false, 'лишний доступ у ' + String(r));
    }
  });

  await check('управление индексом — только ADMIN и офис-менеджер', () => {
    assert.strictEqual(driveFs.canManageIndexRole('ADMIN'), true);
    assert.strictEqual(driveFs.canManageIndexRole('OFFICE_MANAGER'), true);
    assert.strictEqual(driveFs.canManageIndexRole('PM'), false);
  });

  await check('роут использует тот же список ролей (canAccessRole)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/routes/shared-drive.js'), 'utf8');
    assert.ok(/canAccessRole/.test(src), 'роут не использует общий canAccessRole');
    assert.ok(/require\('\.\.\/services\/shared-drive-fs'\)/.test(src), 'роут не импортирует shared-drive-fs');
    // Переиндексация — не canWrite, а canManageIndex.
    const rebuild = src.slice(src.indexOf("fastify.post('/index/rebuild'"));
    assert.ok(/canManageIndex\(request\)/.test(rebuild.slice(0, 400)), 'переиндексация открыта всем');
  });

  console.log('\n=== 2. ИНСТРУМЕНТЫ ===');

  await check('list_shared_drive, write_shared_file, edit_shared_file объявлены', () => {
    const names = tools.TOOL_NAMES;
    ['list_shared_drive', 'write_shared_file', 'edit_shared_file'].forEach((n) => {
      assert.ok(names.includes(n), 'нет инструмента ' + n);
    });
  });

  await check('WRITE-флаги: запись спрашивает подтверждение, листинг — нет', () => {
    assert.strictEqual(tools.isWriteCall('list_shared_drive', {}), false);
    assert.strictEqual(tools.isWriteCall('write_shared_file', {}), true);
    assert.strictEqual(tools.isWriteCall('edit_shared_file', {}), true);
    assert.ok(tools.IMPLEMENTED_WRITE_TOOLS.has('write_shared_file'));
    assert.ok(tools.IMPLEMENTED_WRITE_TOOLS.has('edit_shared_file'));
  });

  await check('read_file и send_file объявляют source=shared_drive', () => {
    const defs = tools.getToolDefinitions();
    const rf = defs.find((d) => d.function.name === 'read_file');
    const sf = defs.find((d) => d.function.name === 'send_file');
    assert.ok(rf.function.parameters.properties.source.enum.includes('shared_drive'), 'read_file без shared_drive');
    assert.ok(sf.function.parameters.properties.source.enum.includes('shared_drive'), 'send_file без shared_drive');
  });

  console.log('\n=== 3. ОПЕРАЦИИ НА ВРЕМЕННОМ КОРНЕ ===');

  await check('FIELD_WORKER получает честный отказ на запись', async () => {
    const r = await ops.writeFile(FIELD, { path: 'ObshayaAsgard/x.txt', content: 'x' });
    assert.ok(/нельзя/.test(r), 'полевой получил запись: ' + r.slice(0, 120));
    assert.strictEqual(fs.existsSync(path.join(TMP_ROOT, 'ObshayaAsgard/x.txt')), false);
    const r2 = await tools.executeTool(emptyDb, FIELD, 'list_shared_drive', {}, {});
    assert.ok(/нельзя|недоступ|NO_ACCESS/.test(String(r2)), 'list_shared_drive не отказал полевому');
  });

  await check('txt: создать, дописать, заменить, прочитать через read_file', async () => {
    const w = await tools.executeTool(emptyDb, PM, 'write_shared_file', {
      path: 'ObshayaAsgard/заметка.txt', content: 'строка 1\nстрока 2'
    }, {});
    const wj = JSON.parse(String(w));
    assert.strictEqual(wj.ok, true, 'запись не ок: ' + String(w).slice(0, 150));
    assert.ok(/^\/api\/shared-drive\/download\?path=/.test(wj.url), 'url не на роут общей папки: ' + wj.url);

    const e = await tools.executeTool(emptyDb, PM, 'edit_shared_file', {
      path: 'ObshayaAsgard/заметка.txt', find: 'строка 2', replace: 'строка ДВА'
    }, {});
    const ej = JSON.parse(String(e));
    assert.strictEqual(ej.ok, true, 'правка не ок: ' + String(e).slice(0, 150));
    const disk = fs.readFileSync(path.join(TMP_ROOT, 'ObshayaAsgard/заметка.txt'), 'utf8');
    assert.strictEqual(disk, 'строка 1\nстрока ДВА', 'содержимое на диске не совпало');
    assert.ok(fs.existsSync(path.join(TMP_ROOT, 'ObshayaAsgard/заметка.txt.bak')), 'нет копии .bak');

    const r = await tools.executeTool(emptyDb, PM, 'read_file', {
      source: 'shared_drive', path: 'ObshayaAsgard/заметка.txt'
    }, {});
    assert.ok(/строка ДВА/.test(String(r)), 'read_file не отдал текст: ' + String(r).slice(0, 150));
  });

  await check('txt: повторная запись без overwrite не затирает', async () => {
    const r = await ops.writeFile(PM, { path: 'ObshayaAsgard/заметка.txt', content: 'новое' });
    assert.ok(/overwrite=true/.test(r), 'файл затёрт молча: ' + r.slice(0, 120));
    const ok = await ops.writeFile({ id: 1, role: 'ADMIN' }, {
      path: 'ObshayaAsgard/заметка.txt', content: 'новое', overwrite: true
    });
    assert.ok(/"ok":true/.test(ok), 'overwrite не сработал: ' + ok.slice(0, 120));
  });

  await check('xlsx: создание из rows и правка ячейки через инструмент', async () => {
    const w = await tools.executeTool(emptyDb, TO, 'write_shared_file', {
      path: 'ObshayaAsgard/таблица.xlsx', rows: [['Наименование', 'Сумма'], ['Работа', 100]]
    }, {});
    assert.ok(/"ok":true/.test(String(w)), 'xlsx не создан: ' + String(w).slice(0, 150));
    assert.ok(fs.statSync(path.join(TMP_ROOT, 'ObshayaAsgard/таблица.xlsx')).size > 1000, 'xlsx пустой/не zip');

    const e = await tools.executeTool(emptyDb, TO, 'edit_shared_file', {
      path: 'ObshayaAsgard/таблица.xlsx', cell: 'B2', replace: '250'
    }, {});
    assert.ok(/"ok":true/.test(String(e)), 'xlsx правка не прошла: ' + String(e).slice(0, 150));
  });

  await check('docx: создание и замена видимого текста', async () => {
    const w = await tools.executeTool(emptyDb, WAREHOUSE, 'write_shared_file', {
      path: 'ObshayaAsgard/договор.docx', content: 'Договор поставки\n\nПоставщик обязуется передать товар.'
    }, {});
    const wj = JSON.parse(String(w));
    assert.strictEqual(wj.ok, true, 'docx не создан: ' + String(w).slice(0, 150));
    assert.strictEqual(wj.ext, '.docx');

    const e = await ops.editFile(WAREHOUSE, {
      path: 'ObshayaAsgard/договор.docx', find: 'поставки', replace: 'оказания услуг'
    });
    assert.ok(/"ok":true/.test(e), 'docx правка не прошла: ' + e.slice(0, 200));

    const txt = await tools.executeTool(emptyDb, WAREHOUSE, 'read_file', {
      source: 'shared_drive', path: 'ObshayaAsgard/договор.docx'
    }, {});
    assert.ok(/оказания услуг/.test(String(txt)), 'текст docx не обновился: ' + String(txt).slice(0, 150));
  });

  await check('pdf: пересборка из content и отказ на пустую замену', async () => {
    const w = await ops.writeFile(PM, { path: 'ObshayaAsgard/акт.pdf', content: 'АКТ\n\nРаботы приняты' });
    assert.ok(/"ok":true/.test(w), 'pdf не создан: ' + w.slice(0, 150));
    assert.strictEqual(fs.readFileSync(path.join(TMP_ROOT, 'ObshayaAsgard/акт.pdf')).slice(0, 4).toString(), '%PDF');

    const noop = await ops.editFile(PM, { path: 'ObshayaAsgard/акт.pdf', find: 'Работы', replace: 'Услуги' });
    assert.ok(/нельзя|не удалось/.test(noop) && /content|base64/.test(noop),
      'PDF без content/base64 не должен делать вид, что правит текст: ' + noop.slice(0, 160));

    const e = await ops.editFile(PM, { path: 'ObshayaAsgard/акт.pdf', content: 'АКТ (пересобран)' });
    assert.ok(/"ok":true/.test(e), 'пересборка PDF не прошла: ' + e.slice(0, 160));
  });

  await check('pdf: mode=pages отдаёт страницы картинками', async () => {
    // pdftoppm на Windows может отсутствовать — тогда ждём честный отказ
    // «PDF не сконвертирован», а не крэш. Если бинарь есть — проверяем формат
    // ответа {mode:'pages', pages:[{page, mime, base64}]}.
    const r = await tools.executeTool(emptyDb, PM, 'read_file', {
      source: 'shared_drive', path: 'ObshayaAsgard/акт.pdf', mode: 'pages'
    }, {});
    const s = String(r);
    assert.ok(!/TypeError|Cannot read|is not a function/.test(s), 'крэш mode=pages: ' + s.slice(0, 160));
    if (s.charAt(0) === '{') {
      const j = JSON.parse(s);
      assert.strictEqual(j.mode, 'pages');
      assert.ok(Array.isArray(j.pages) && j.pages.length >= 1, 'страниц нет');
      assert.ok(j.pages[0].base64 && j.pages[0].base64.length > 100, 'base64 пустой');
    } else {
      assert.ok(/не удалось|не сконвертирован/.test(s), 'неожиданный ответ mode=pages: ' + s.slice(0, 160));
    }
  });

  await check('send_file(source=shared_drive) отдаёт карточку с url общей папки', async () => {
    const r = await tools.executeTool(emptyDb, PM, 'send_file', {
      source: 'shared_drive', path: 'ObshayaAsgard/заметка.txt'
    }, {});
    const j = JSON.parse(String(r));
    assert.strictEqual(j.ok, true, 'send_file не ок: ' + String(r).slice(0, 150));
    assert.ok(/^\/api\/shared-drive\/download\?path=/.test(j.url), 'url не на общую папку: ' + j.url);
    assert.strictEqual(j.file, 'заметка.txt');
  });

  await check('список папки: list_shared_drive без SMB честно сообщает недоступность', async () => {
    // На тестовой машине SMB-мост не поднимается — ждём честный отказ, не крэш.
    const r = await tools.executeTool(emptyDb, PM, 'list_shared_drive', { path: 'ObshayaAsgard' }, {});
    const s = String(r);
    assert.ok(/[Пп]апка|не удалось|недоступ|пуста/.test(s), 'странный ответ листинга: ' + s.slice(0, 160));
    assert.ok(!/TypeError|Cannot read|is not a function/.test(s), 'крэш листинга: ' + s.slice(0, 160));
  });

  console.log('\n=== 4. JAIL ===');

  await check('выход за корень через .. запрещён', async () => {
    let err = null;
    try { await driveFs.resolveSafe('../outside.txt'); } catch (e) { err = e; }
    assert.ok(err, 'resolveSafe пропустил ..');
    assert.ok(/за пределы/.test(String(err.message)), 'неверная причина: ' + String(err.message));
    assert.ok(/нельзя|не найдено/.test(await ops.writeFile(PM, { path: '../escape.txt', content: 'x' })),
      'запись вышла за корень');
  });

  await check('абсолютный путь не обходит корень (трактуется как относительный внутри)', async () => {
    const ok = await driveFs.resolveSafe('/ObshayaAsgard/jail.txt', { allowMissing: true });
    // На Windows realpathSync может вернуть короткое имя (NIKITA~1), а
    // асинхронный realpath — длинное; сверяем через асинхронный realpath.
    const realRoot = await require('fs').promises.realpath(TMP_ROOT);
    assert.ok(ok.abs.startsWith(realRoot + path.sep), 'путь вне корня: ' + ok.abs + ' vs ' + realRoot);
    assert.strictEqual(ok.rel, 'ObshayaAsgard/jail.txt');
  });

  await check('неизвестный формат на запись отклоняется', async () => {
    const r = await ops.writeFile(PM, { path: 'ObshayaAsgard/script.exe', content: 'MZ' });
    assert.ok(/нельзя/.test(r), 'exe-запись разрешена: ' + r.slice(0, 120));
  });

  console.log('\nИТОГ: ' + pass + ' PASS / ' + fail + ' FAIL');
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  if (fail) {
    bad.forEach((b) => console.log(' - ' + b));
    process.exit(1);
  }
  console.log('OK');
})().catch((e) => {
  console.error('FATAL: ' + (e && e.stack ? e.stack : e));
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
