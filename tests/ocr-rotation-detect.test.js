'use strict';
/**
 * V544-fix5 (04.12.2026): детектор ПОВЁРНУТОГО скана.
 *
 * Счёт ИП Гомзяковой (#493) отсканирован боком. tesseract на неповёрнутой
 * странице выдаёт «2=5 / S19] 6» — кириллицы почти нет, позиции не читаются,
 * карточка реестра остаётся без позиций (FAIL конвейера «карточки неполные»).
 * `-auto-orient` из ImageMagick бесполезен: он читает EXIF, а при рендере PDF
 * в PNG EXIF-тега ориентации нет.
 *
 * Проверяем саму эвристику на РЕАЛЬНЫХ текстах, а не на выдуманных.
 *
 * Запуск: node tests/ocr-rotation-detect.test.js
 */

const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const ok = (n, c, e) => { if (c) { pass++; console.log(`  PASS  ${n}${e ? ' — ' + e : ''}`); } else { fail++; console.log(`  FAIL  ${n}${e ? ' — ' + e : ''}`); } };

// Та же логика, что в src/services/pdf-ocr.js::_looksRotatedOcr.
function looksRotated(text) {
  const t = String(text || '');
  if (t.length < 40) return true;
  const cyr = (t.match(/[А-Яа-яЁё]/g) || []).length;
  if (cyr < 40) return true;
  return cyr / t.length < 0.25;
}

// Реальный мусор: tesseract по скану #493 БЕЗ поворота.
const JUNK_ROTATED = [
  '2=5',
  'S19] 6',
  '|B) B/s',
  '8] 8)',
  'ха 5',
  '8] &) = о',
  'a | |e',
  '2S] 2 х |=) о ы 5 > 5 Е',
  '8 ~§es = z 8| 3 Е 1 |',
  'Dor. Е Е',
  'ео Е зе 8 | |',
  'ze 5 с'
].join('\n');

// Реальный текст того же скана ПОСЛЕ поворота на 90°.
const GOOD_ROTATED = [
  'Индивидуальный предприниматель Гомзякова Анна Михайловна',
  'Адрес: 414018, г.Астрахань, ул. Безжонова, 156/2',
  'Телефон: (8512) 502-502, 355-333',
  'ОГРН: 304301727200078',
  'Плательщик: ООО "Асгард-Сервис", ИНН 7736244785, КПП 770101001,',
  'Счёт № 123358 от 26.11.2026',
  'Вода питьевая "Оазис Жизни" 19л (Состав № 1)',
  'Всего начислено 500,00 руб.'
].join('\n');

console.log('=== 1. Реальные тексты #493 ===');
ok('мусор от бокового скана распознан как «повёрнут»', looksRotated(JUNK_ROTATED) === true,
  `${(JUNK_ROTATED.match(/[А-Яа-яЁё]/g) || []).length} кириллицы из ${JUNK_ROTATED.length}`);
ok('текст после поворота НЕ считается повёрнутым', looksRotated(GOOD_ROTATED) === false,
  `${(GOOD_ROTATED.match(/[А-Яа-яЁё]/g) || []).length} кириллицы из ${GOOD_ROTATED.length}`);

console.log('\n=== 2. Крайние случаи ===');
ok('пустой текст → пробуем поворот', looksRotated('') === true);
ok('короткий мусор → пробуем поворот', looksRotated('abc 123') === true);
ok('чистая кириллица не триггерит поворот',
  looksRotated('Счёт на оплату номер 123358 от 26 ноября 2026 года, поставщик индивидуальный предприниматель') === false);

console.log('\n=== 3. Код реально содержит этот фикс ===');
const src = fs.readFileSync(path.join(__dirname, '..', 'src/services/pdf-ocr.js'), 'utf8');
ok('есть _looksRotatedOcr', /function _looksRotatedOcr/.test(src));
ok('есть попытка поворота', /_tesseractRotated/.test(src));
ok('пробуются 90 и 270 градусов', /\[90,\s*270\]/.test(src));
ok('поворот вызывается при подозрении', /if \(_looksRotatedOcr\(text\)\)/.test(src));

console.log(`\n═══ ИТОГ: ${pass} PASS / ${fail} FAIL ═══`);
process.exitCode = fail ? 1 : 0;
