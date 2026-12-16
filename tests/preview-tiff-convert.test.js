/**
 * TIF из архива: имя со скобками и код возврата ImageMagick.
 *
 * Дефект 18.11.2026 (тендер 2170, «Ведомости дефектов.7z»): пользователь
 * открывал скан в предпросмотре и получал
 *   «TIF не удалось преобразовать (нет ImageMagick на сервере)»
 * хотя ImageMagick на сервере ЕСТЬ.
 *
 * Две настоящие причины:
 *   1. Файл называется `17-105.01.00.СБ(v1).tif`. В CLI ImageMagick `(` и `)`
 *      — оператор группировки кадров, поэтому имя разбиралось как список:
 *      `-quality 88` уезжал в «файл 88» (`unable to open image '88'`), и
 *      конвертер завершался кодом 1.
 *   2. `tiffToPng` смотрел только на исключение `execFile`. ImageMagick на
 *      нестандартных тегах скана пишет WARNING в stderr и возвращает 1, хотя
 *      PNG уже создан и валиден (проверено на проде: 822464 Б). Файл на диске
 *      игнорировался, и наружу уходило ложное «нет ImageMagick».
 *
 * Тест проверяет ОБА условия по исходнику (на Windows ImageMagick нет, поэтому
 * функциональный прогон возможен только на проде — он выполнен отдельно:
 * `tiffToPng => OK 822464 bytes | PNG sig true`).
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let pass = 0;
const fails = [];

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

function body() {
  const src = fs.readFileSync(path.join(ROOT, 'src/services/preview.js'), 'utf8');
  const i = src.indexOf('async function tiffToPng');
  assert(i > 0, 'tiffToPng не найден');
  const end = src.indexOf('/** Текст из Word', i);
  return src.slice(i, end > 0 ? end : src.length);
}

check('входной файл копируется под безопасное имя (скобки не ломают CLI)', () => {
  const b = body();
  assert(/copyFile\s*\(/.test(b), 'нет копирования во временное имя — скобки в имени снова сломают convert');
  assert(/safeSrc|srcForConv/.test(b), 'нет безопасного пути для конвертера');
});

check('результат проверяется по ФАЙЛУ, а не по коду возврата', () => {
  const b = body();
  /* stat/размер должны проверяться ПОСЛЕ catch, вне его. */
  const afterCatch = b.slice(b.indexOf('} catch (e) {'));
  assert(/stat\s*\(out\)/.test(afterCatch) || /st\.size\s*>\s*0/.test(afterCatch),
    'проверка размера PNG осталась внутри try — код возврата 1 снова объявят ошибкой');
});

check('ошибка нарушения не врёт про «нет ImageMagick»', () => {
  const b = body();
  assert(!/нет ImageMagick на сервере/.test(b),
    'осталось ложное сообщение «нет ImageMagick» — оно уводит диагностику в сторону');
  assert(/lastErr/.test(b), 'не сохраняется настоящая причина отказа конвертера');
});

console.log('\n=== ' + (pass + fails.length) + ' checks, ' + pass + ' PASS, ' + fails.length + ' FAIL ===');
if (fails.length) {
  fails.forEach((f) => console.log(' - ' + f));
  process.exit(1);
}
process.exit(0);
