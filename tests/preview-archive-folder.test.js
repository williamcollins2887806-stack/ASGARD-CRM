/**
 * Предпросмотр архивов: папка внутри архива не должна подменяться файлом.
 *
 * Дефект 18.11.2026 (тендер 2170, «Ведомости дефектов.7z»):
 *   GET /api/files/preview/archive/1909?inner=Ведомости дефектов
 *   → 415 «Cannot open the file as archive ... asgard_1.tif»
 *
 * Причина: клиент передаёт `inner`, когда пользователь ВХОДИТ в папку. Роут
 * пытался «извлечь» папку как файл; 7z папку не извлекает, `extractOne` уходил
 * в `extractByIndex`, а там при ненайденном пути стояло `idx = 0` — то есть
 * брался ПЕРВЫЙ файл архива (`asgard_1.tif`). Листинг получал TIFF вместо архива.
 *
 * Что проверяем:
 *   1. `isArchiveDir` отличает папку от файла (и не путает вложенность).
 *   2. `extractOne` на несуществующем пути возвращает ошибку, а НЕ первый файл.
 *   3. Счастливый путь не сломан: настоящий файл из архива извлекается.
 *
 * Фикстура собирается настоящим 7z: папка + файлы внутри. Если 7z нет —
 * тест честно пропускает фикстурную часть (SKIP), а не зеленеет молча.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const preview = require('../src/services/preview');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];
const skips = [];

function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fails.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

function checkAsync(name, fn) {
  return fn().then(
    () => { pass += 1; console.log('PASS ' + name); },
    (e) => { fails.push(name + ' — ' + e.message); console.log('FAIL ' + name + ' — ' + e.message); }
  );
}

function sevenZipBin() {
  const candidates = ['7z', 'C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe', '/usr/bin/7z', '/usr/local/bin/7z'];
  for (const c of candidates) {
    try {
      /* `7z i` печатает информацию о сборке и завершается 0. stdout гасим,
         stderr тоже: иначе на части сборок вывод идёт в stderr. */
      execFileSync(c, ['i'], { stdio: 'ignore', timeout: 10000 });
      return c;
    } catch (_) { /* пробуем следующий */ }
  }
  return null;
}

/* ── 1. Статическая проверка: в extractByIndex больше нет «взять первый» ── */
check('extractByIndex не подменяет файл первым из архива', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/preview.js'), 'utf8');
  const i = src.indexOf('async function extractByIndex');
  assert(i > 0, 'extractByIndex не найден');
  const end = src.indexOf('module.exports', i);
  /* Комментарии не считаем: в них описан сам дефект («раньше стояло idx = 0»). */
  const body = src.slice(i, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert(!/idx\s*<\s*0\)\s*idx\s*=\s*0/.test(body),
    'вернулся `idx < 0 → idx = 0`: пользователь снова получит чужой файл');
  assert(/файл «/.test(body), 'нет честной ошибки «файл не найден в архиве»');
});

/* ── 2. Роут: папка внутри архива отдаёт листинг, а не извлечение ──────── */
check('роут /preview/archive/:id проверяет, что inner — папка', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/files.js'), 'utf8');
  assert(/isArchiveDir\s*\(/.test(src), 'роут не проверяет isArchiveDir — вернётся 415 на папке');
  const i = src.indexOf('isArchiveDir(');
  const after = src.slice(i, i + 700);
  assert(/listArchive\s*\(/.test(after), 'на папку роут не возвращает листинг архива');
});

/* ── 3. Функциональная часть на настоящем архиве ───────────────────────── */
async function functional() {
  const z = sevenZipBin();
  if (!z) {
    skips.push('7z не установлен — функциональная часть пропущена');
    console.log('SKIP 7z недоступен, функциональные проверки архива пропущены');
    return;
  }
  /* Сервис зовёт `7z` по имени (на проде он в /usr/bin). Локально на Windows
     бинарь часто не в PATH — добавляем его каталог, чтобы проверка была
     настоящей, а не «зелёной из-за ENOENT». */
  if (path.isAbsolute(z)) {
    const dirOfBin = path.dirname(z);
    const parts = String(process.env.PATH || '').split(path.delimiter);
    if (!parts.includes(dirOfBin)) {
      process.env.PATH = dirOfBin + path.delimiter + (process.env.PATH || '');
    }
  }
  /* Имена в фикстуре — ASCII, и это осознанно: на Windows `7z` отдаёт имена
     в OEM-кодировке консоли, и кириллица превращается в заменяющие символы
     (на проде Linux имена приходят в UTF-8 и работают — это проверено
     отдельно на «Ведомостях дефектов.7z»). Здесь проверяется ЛОГИКА:
     папка распознаётся, файл из папки достаётся, отсутствующий путь не
     подменяется первым файлом архива. */
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'asgard-arch-test-'));
  const src = path.join(dir, 'src');
  await fsp.mkdir(path.join(src, 'defects'), { recursive: true });
  await fsp.writeFile(path.join(src, 'defects', 'akt_1.txt'), 'первый акт', 'utf8');
  await fsp.writeFile(path.join(src, 'defects', 'akt_2.txt'), 'второй акт', 'utf8');
  await fsp.writeFile(path.join(src, 'readme.txt'), 'корневой файл', 'utf8');
  const archive = path.join(dir, 'defects.7z');
  /* Собираем настоящий 7z: папка + файлы. */
  try {
    execFileSync(z, ['a', '-t7z', archive, 'defects', 'readme.txt'],
      { cwd: src, stdio: 'ignore' });
  } catch (e) {
    await preview.rmrf(dir);
    throw new Error('не удалось собрать фикстуру 7z: ' + e.message);
  }

  try {
    /* Имена берём ИЗ ЛИСТИНГА, а не из литерала: на Windows `7z` отдаёт имена
       в OEM-кодировке консоли, на Linux — в UTF-8. Сравнение с захардкоженной
       кириллицей проверяло бы кодировку консоли, а не логику. Механизм же
       (папка распознаётся, файл из неё достаётся) от кодировки не зависит. */
    const listing = await preview.listArchive(archive);
    assert(listing.ok === true, 'listArchive не прочитал архив: ' + (listing.error || ''));
    const dirEntry = (listing.entries || []).find((e) => e.dir);
    assert(dirEntry, 'в листинге нет папки (фикстура собрана неверно)');
    const fileEntry = (listing.entries || []).find((e) => !e.dir && /akt_1\.txt$/.test(e.path));
    assert(fileEntry, 'в листинге нет akt_1.txt');

    /* 3a. Папка распознаётся как папка. */
    const isDir = await preview.isArchiveDir(archive, dirEntry.path);
    assert(isDir === true, 'isArchiveDir не увидел папку внутри архива');

    /* 3b. Файл папкой не считается. */
    const notDir = await preview.isArchiveDir(archive, fileEntry.path);
    assert(notDir === false, 'isArchiveDir считает файл папкой');

    /* 3c. Несуществующий путь — честная ошибка, а НЕ первый файл архива. */
    const bogus = await preview.extractOne(archive, 'no-such-file.txt');
    assert(bogus.ok === false, 'несуществующий путь извлёкся как файл (подмена!)');
    assert(!bogus.filePath, 'на несуществующий путь вернулся filePath');
    assert(bogus.code === 404, 'нет кода 404 на отсутствующий файл, получено: ' + bogus.code);

    /* 3d. Счастливый путь не сломан: настоящий файл достаётся. */
    const real = await preview.extractOne(archive, fileEntry.path);
    assert(real.ok === true, 'настоящий файл перестал извлекаться: ' + (real.error || ''));
    const text = await fsp.readFile(real.filePath, 'utf8');
    assert(text === 'первый акт', 'извлёкся не тот файл: ' + JSON.stringify(text));
    await preview.rmrf(real.cleanDir);
  } finally {
    await preview.rmrf(dir);
  }
  pass += 1;
  console.log('PASS архив: папка ≠ файл, отсутствующий путь не подменяется, настоящий файл достаётся');
}

functional()
  .catch((e) => {
    fails.push('функциональные проверки — ' + e.message);
    console.log('FAIL функциональные проверки — ' + e.message);
  })
  .then(() => {
    /* Функциональная часть обязана быть ВЫПОЛНЕНА. Молчаливый SKIP — это
       «зелено без проверки», ровно тот дефект, из-за которого баг и дожил
       до прода. 7z есть на проде и на машине разработчика (в стандартном
       каталоге), поэтому его отсутствие считаем провалом окружения. */
    if (skips.length) {
      fails.push('функциональные проверки НЕ ВЫПОЛНЕНЫ: ' + skips.join('; '));
    }
    console.log('\n=== ' + (pass + fails.length) + ' checks, ' + pass + ' PASS, ' + fails.length + ' FAIL'
      + (skips.length ? ', ' + skips.length + ' SKIP' : '') + ' ===');
    if (fails.length) {
      fails.forEach((f) => console.log(' - ' + f));
      process.exit(1);
    }
    process.exit(0);
  });
