'use strict';
/**
 * Лечение mojibake вида UTF-8 → cp1251 → UTF-8 (класс D-142b).
 *
 * Признак: русский текст выглядит как «РЎРјРѕС‚СЂСЋ» — каждый байт UTF-8
 * истолкован как символ cp1251 и снова сохранён в UTF-8. Файл при этом
 * валидный UTF-8 без U+FFFD, поэтому обычный shell_guard его не ловит.
 *
 * Лечение: символы cp1251 → байты → прочитать как UTF-8. Идемпотентно:
 * корректный текст после такой операции не улучшается, и правка НЕ пишется.
 *
 * Запуск: node tools/fix_mojibake_cp1251.js <файл> [--apply]
 */

const fs = require('fs');
const path = require('path');

// Таблица cp1251 → Unicode для диапазона 0x80..0xBF и 0xC0..0xFF.
// Строим обратное отображение: Unicode-символ → байт.
const CP1251_HIGH = {
  0x0402: 0x80, 0x0403: 0x81, 0x201A: 0x82, 0x0453: 0x83, 0x201E: 0x84,
  0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x20AC: 0x88, 0x2030: 0x89,
  0x0409: 0x8A, 0x2039: 0x8B, 0x040A: 0x8C, 0x040C: 0x8D, 0x040B: 0x8E,
  0x040F: 0x8F, 0x0452: 0x90, 0x2018: 0x91, 0x2019: 0x92, 0x201C: 0x93,
  0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x2122: 0x99,
  0x0459: 0x9A, 0x203A: 0x9B, 0x045A: 0x9C, 0x045C: 0x9D, 0x045B: 0x9E,
  0x045F: 0x9F, 0x00A0: 0xA0, 0x040E: 0xA1, 0x045E: 0xA2, 0x0408: 0xA3,
  0x00A4: 0xA4, 0x0490: 0xA5, 0x00A6: 0xA6, 0x00A7: 0xA7, 0x0401: 0xA8,
  0x00A9: 0xA9, 0x0404: 0xAA, 0x00AB: 0xAB, 0x00AC: 0xAC, 0x00AD: 0xAD,
  0x00AE: 0xAE, 0x0407: 0xAF, 0x00B0: 0xB0, 0x00B1: 0xB1, 0x0406: 0xB2,
  0x0456: 0xB3, 0x0491: 0xB4, 0x00B5: 0xB5, 0x00B6: 0xB6, 0x00B7: 0xB7,
  0x0451: 0xB8, 0x2116: 0xB9, 0x0454: 0xBA, 0x00BB: 0xBB, 0x0458: 0xBC,
  0x0405: 0xBD, 0x0455: 0xBE, 0x0457: 0xBF,
};
// 0xC0..0xFF: А..я (0x0410..0x044F) подряд
for (let i = 0; i < 64; i++) CP1251_HIGH[0x0410 + i] = 0xC0 + i;

function toCp1251Bytes(s) {
  const out = [];
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) { out.push(cp); continue; }
    const b = CP1251_HIGH[cp];
    if (b == null) return null; // символ вне cp1251 — это не наш дефект
    out.push(b);
  }
  return Buffer.from(out);
}

const MOJI_RE = /[РС][\u0403\u0402\u0409\u040A\u040C\u040B\u040F\u040E\u0408\u0404\u0407\u0406\u0453\u0452\u0459\u045A\u045C\u045B\u045F\u045E\u0451\u0454\u0458\u0455\u0457\u0401\u0490\u0491\u2018\u2019\u201A\u201C\u201D\u201E\u2013\u2014\u2026\u2020\u2021\u2030\u2039\u203A\u20AC\u2116\u2122\u00A0-\u00BF]/g;
const CYR_RE = /[А-Яа-яЁё]/g;

function count(re, s) {
  const m = s.match(new RegExp(re.source, 'g'));
  return m ? m.length : 0;
}

const file = process.argv[2];
const apply = process.argv.includes('--apply');
if (!file) { console.error('укажи файл'); process.exit(1); }
const abs = path.resolve(file);
if (!fs.existsSync(abs)) { console.error('нет файла'); process.exit(1); }

const before = fs.readFileSync(abs, 'utf8');
const mojiBefore = count(MOJI_RE, before);
const cyrBefore = count(CYR_RE, before);

console.log('файл: ' + path.relative(process.cwd(), abs));
console.log('  до:   mojibake=' + mojiBefore + ' кириллица=' + cyrBefore);
if (!mojiBefore) { console.log('  дефекта нет'); process.exit(0); }

const bytes = toCp1251Bytes(before);
if (!bytes) { console.log('  есть символы вне cp1251 — не этот класс'); process.exit(2); }
const after = bytes.toString('utf8');
const mojiAfter = count(MOJI_RE, after);
const cyrAfter = count(CYR_RE, after);

console.log('  после: mojibake=' + mojiAfter + ' кириллица=' + cyrAfter);

// Принимаем только явное улучшение: mojibake упал, русский вырос.
if (mojiAfter < mojiBefore && cyrAfter > cyrBefore) {
  console.log('  ВОССТАНОВЛЕНО');
  if (apply) { fs.writeFileSync(abs, after, 'utf8'); console.log('  записано'); }
  else console.log('  сухой прогон, добавь --apply');
} else {
  console.log('  улучшения нет — не трогаю');
  process.exit(3);
}
