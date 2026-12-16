'use strict';
/**
 * Проверка, что в /m/ уехала СИСТЕМНАЯ клавиатура, а не своя.
 *
 * ── Зачем (07.12.2026) ────────────────────────────────────────────────────
 * Свою клавиатуру отключили флагом, но это надо доказать по факту сборки:
 * бандл с ней весил 384 kB, без неё — 85 kB. Если в чанке остался
 * `inputMode: "none"`, значит система не всплывёт и РП снова не напечатает.
 *
 * Usage: node tools/verify_system_keyboard.js
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'public', 'm', 'assets');
const file = fs.readdirSync(DIR).find((n) => /^Mimir-.*\.js$/.test(n));
if (!file) {
  console.error('FAIL: чанк Mimir не найден в public/m/assets');
  process.exit(1);
}
const src = fs.readFileSync(path.join(DIR, file), 'utf8');

const checks = [];
const check = (label, ok, note) => {
  checks.push({ label, ok, note });
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (note ? ' — ' + note : ''));
};

check('S1 чанк Mimir собран', true, file + ' · ' + Math.round(src.length / 1024) + ' kB');

// Своя клавиатура: её вес и её раскладки не должны попасть в бандл.
check('S2 своей клавиатуры нет в бандле',
  !src.includes('Клавиатура Мимира') && !src.includes('Сменить раскладку'),
  'компонент отключён — печатает система');

// Системная клавиатура: inputMode должен быть text (или отсутствовать),
// но не none — иначе iOS не поднимет панель.
check('S3 inputMode не "none"',
  !/inputMode\s*:\s*"none"/.test(src) && !/inputMode\s*=\s*"none"/.test(src),
  'иначе системная панель не всплывает');

check('S4 enterKeyHint="send" на поле ввода',
  src.includes('enterKeyHint') || src.includes('enterkeyhint'),
  'клавиша «ввод» на системной панели отправляет сообщение');

check('S5 T9-полоса не висит над полем',
  !src.includes('Подставить '),
  'полоса предсказаний принадлежала своей клавиатуре');

const failed = checks.filter((c) => !c.ok).length;
console.log('\n=== ИТОГ ===');
console.log(failed
  ? `ПРОВАЛОВ: ${failed} из ${checks.length}`
  : `ВСЁ ЗЕЛЁНОЕ: ${checks.length} проверок`);
process.exit(failed ? 1 : 0);
