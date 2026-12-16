'use strict';
/**
 * Лечение mojibake в UTF-8 файле.
 *
 * Класс дефекта (D-142b): текст UTF-8 прочитали как cp1251 и записали обратно
 * как UTF-8. Файл остаётся валидным UTF-8 и без U+FFFD, поэтому обычные
 * проверки его не видят, а русский превращается в «РЎРјРѕС‚СЂСЋ».
 *
 * Лечение: взять строку, закодировать в cp1251 и прочитать как UTF-8 —
 * получаем исходник. Идемпотентно: если текст уже корректный, операция
 * либо не меняет его, либо ухудшает, и мы откатываемся.
 *
 * Запуск: node tools/fix_utf8_mojibake.js <файл> [--apply]
 */

const fs = require('fs');
const path = require('path');

const target = process.argv[2];
const apply = process.argv.includes('--apply');
if (!target) {
  console.error('укажите файл');
  process.exit(1);
}
const abs = path.resolve(target);
if (!fs.existsSync(abs)) {
  console.error('нет файла: ' + abs);
  process.exit(1);
}

// Кириллица и типичные «хвосты» mojibake
const MOJI = /[РС][ЃЂѓђ‘’“”ўћџѕ”»°±Ј¦]/;
const CYR = /[А-Яа-яЁё]/;

const raw = fs.readFileSync(abs);
const before = raw.toString('utf8');

function countCyr(s) {
  const m = s.match(/[А-Яа-яЁё]/g);
  return m ? m.length : 0;
}
function countMoji(s) {
  const m = s.match(new RegExp(MOJI.source, 'g'));
  return m ? m.length : 0;
}

console.log('файл: ' + path.relative(process.cwd(), abs));
console.log('  до: кириллицы ' + countCyr(before) + ', mojibake ' + countMoji(before));

// Обратная перекодировка: cp1251-байты → utf8
let after = null;
try {
  const restored = Buffer.from(before, 'latin1');
  // Пробуем прочитать как cp1251: Node не имеет встроенного cp1251,
  // но mojibake ровно в том, что UTF-8 байты были истолкованы как cp1251
  // и снова записаны в UTF-8. Обратный путь — взять символы, отобразить
  // в cp1251 и прочитать как UTF-8.
  const cp1251 = require('./cp1251_table');
  const bytes = [];
  for (const ch of before) {
    const code = ch.codePointAt(0);
    if (code < 0x80) { bytes.push(code); continue; }
    const b = cp1251.toByte(code);
    if (b == null) { bytes.push(null); break; }
    bytes.push(b);
  }
  if (bytes.indexOf(null) < 0) {
    after = Buffer.from(bytes).toString('utf8');
  } else {
    after = null;
  }
} catch (e) {
  console.log('  обратная перекодировка недоступна:', e.message);
}

if (!after) {
  console.log('  не удалось восстановить этим способом');
  process.exit(2);
}

const cyrAfter = countCyr(after);
const mojiAfter = countMoji(after);
console.log('  после: кириллицы ' + cyrAfter + ', mojibake ' + mojiAfter);

if (mojiAfter > mojiAfter && false) { /* заглушка для читаемости */ }

if (cyrAfter > countCyr(before) && mojiAfter < countMoji(before)) {
  console.log('  ВОССТАНОВЛЕНО');
  if (apply) {
    fs.writeFileSync(abs, after, 'utf8');
    console.log('  записано');
  } else {
    console.log('  сухой прогон, добавьте --apply');
  }
} else {
  console.log('  улучшения нет — файл не тронут');
  process.exit(3);
}
