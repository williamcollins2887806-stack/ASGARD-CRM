/**
 * Проверка на НАСТОЯЩЕМ архиве с прода (тендер 2170, «Ведомости дефектов.7z»).
 *
 * Воспроизводит исходный сбой:
 *   GET /api/files/preview/archive/1909?inner=<папка> → 415
 *     «Cannot open the file as archive ... asgard_1.tif»
 *
 * Проверяет после фикса:
 *   • папку в листинге видно (Attributes = D), isArchiveDir её распознаёт;
 *   • extractOne на папке НЕ отдаёт первый файл архива (раньше — TIF → 415);
 *   • настоящий TIF/JPG из папки извлекается и это действительно TIFF/JPEG;
 *   • листинг отдаёт 5 файлов.
 *
 * ВАЖНО: все пути берутся ИЗ ЛИСТИНГА, а не из литералов. На Windows `7z`
 * отдаёт имена в OEM-кодировке консоли, на Linux — в UTF-8; сравнение с
 * захардкоженной кириллицей проверяло бы кодировку консоли, а не логику.
 *
 * Путь к архиву — ASGARD_REAL_ARCHIVE. Без него тест печатает SKIP.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');

const preview = require('../src/services/preview');

const REAL = process.env.ASGARD_REAL_ARCHIVE || '';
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

async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log('PASS ' + name);
  } catch (e) {
    fails.push(name + ' — ' + e.message);
    console.log('FAIL ' + name + ' — ' + e.message);
  }
}

async function main() {
  if (!REAL || !fs.existsSync(REAL)) {
    skips.push('ASGARD_REAL_ARCHIVE не задан — проверка на реальном архиве пропущена');
    console.log('SKIP реальный архив не передан (ASGARD_REAL_ARCHIVE)');
    console.log('\n=== 0 checks, 0 PASS, 0 FAIL, 1 SKIP ===');
    return;
  }

  const list = await preview.listArchive(REAL);
  const entries = list.entries || [];
  const dirEntry = entries.find((e) => e.dir);
  const tifEntry = entries.find((e) => /\.tif$/i.test(e.path));
  const jpgEntry = entries.find((e) => /\.jpg$/i.test(e.path));

  check('listArchive читает реальный архив: 5 файлов + папка', () => {
    assert(list.ok === true, 'не прочитан: ' + (list.error || ''));
    assert(list.files === 5, 'ожидалось 5 файлов, получено: ' + list.files);
    assert(dirEntry, 'в листинге нет папки (Attributes = D)');
    assert(tifEntry, 'в листинге нет TIF');
  });

  await checkAsync('isArchiveDir распознаёт папку из архива', async () => {
    const ok = await preview.isArchiveDir(REAL, dirEntry.path);
    assert(ok === true, 'папка не распознана — снова уйдёт в extractOne и подменится файлом');
  });

  await checkAsync('isArchiveDir НЕ считает папкой настоящий файл', async () => {
    const ok = await preview.isArchiveDir(REAL, tifEntry.path);
    assert(ok === false, 'TIF принят за папку');
  });

  await checkAsync('extractOne на папке НЕ отдаёт первый файл архива', async () => {
    const r = await preview.extractOne(REAL, dirEntry.path);
    assert(r.ok === false, 'папка «извлеклась» как файл — это и был баг (415 на TIF)');
    assert(!r.filePath, 'вернулся filePath на папку');
    if (r.code !== undefined) assert(r.code === 404, 'ожидался код 404, получен ' + r.code);
  });

  await checkAsync('extractOne достаёт настоящий TIF из папки', async () => {
    const r = await preview.extractOne(REAL, tifEntry.path);
    assert(r.ok === true, 'TIF не извлечён: ' + (r.error || ''));
    const st = fs.statSync(r.filePath);
    assert(st.size === tifEntry.size, 'размер не совпал: ' + st.size + ' vs ' + tifEntry.size);
    const head = Buffer.alloc(4);
    const fd = fs.openSync(r.filePath, 'r');
    fs.readSync(fd, head, 0, 4, 0);
    fs.closeSync(fd);
    const isTiff = (head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00)
      || (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a);
    assert(isTiff, 'извлечённый файл не TIFF: ' + head.toString('hex'));
    await preview.rmrf(r.cleanDir);
  });

  await checkAsync('extractOne достаёт JPG из той же папки', async () => {
    const r = await preview.extractOne(REAL, jpgEntry.path);
    assert(r.ok === true, 'JPG не извлечён: ' + (r.error || ''));
    const st = fs.statSync(r.filePath);
    assert(st.size === jpgEntry.size, 'размер не совпал: ' + st.size + ' vs ' + jpgEntry.size);
    const head = Buffer.alloc(2);
    const fd = fs.openSync(r.filePath, 'r');
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    assert(head[0] === 0xff && head[1] === 0xd8, 'извлечённый файл не JPEG: ' + head.toString('hex'));
    await preview.rmrf(r.cleanDir);
  });

  console.log('\n=== ' + (pass + fails.length) + ' checks, ' + pass + ' PASS, ' + fails.length + ' FAIL'
    + (skips.length ? ', ' + skips.length + ' SKIP' : '') + ' ===');
  if (fails.length) {
    fails.forEach((f) => console.log(' - ' + f));
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.log('FAIL непойманная ошибка — ' + e.message);
  process.exit(1);
});
