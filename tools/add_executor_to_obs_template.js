#!/usr/bin/env node
'use strict';

/**
 * tools/add_executor_to_obs_template.js
 *
 * Добавляет строку «Исп.: {executor_name}   {executor_phone_email}» в шаблон
 * письма ОБС, если её там нет.
 *
 * ЗАЧЕМ. Заказчик 17.11.2026: «исп ответственный за документы, а у тебя пусто».
 * Выяснилось, что в `obs-letter-tpl.docx` тега исполнителя НЕТ ВООБЩЕ (в
 * официальном `customer-letter-tpl.docx` он есть). Письма ОБС поэтому печатались
 * без «Исп.», и это считалось нормой, пока исполнитель не понадобился.
 *
 * КАК. Не пересобираем шаблон целиком: вставляем абзац-копию того же вида,
 * что в официальном бланке, сразу после блока подписи/МП. Идемпотентно:
 * повторный запуск ничего не меняет.
 *
 * Запуск:
 *   node tools/add_executor_to_obs_template.js --dry    # показать, что будет
 *   node tools/add_executor_to_obs_template.js          # изменить файл
 */

const fs = require('fs');
const path = require('path');
const AdmZip = require('adm-zip');

const DRY = process.argv.includes('--dry');
const TPL = path.join(__dirname, '..', 'templates', 'obs-letter-tpl.docx');

if (!fs.existsSync(TPL)) {
  console.error('Шаблон не найден: ' + TPL);
  process.exit(1);
}

const zip = new AdmZip(TPL);
const entry = zip.getEntry('word/document.xml');
const xml = entry.getData().toString('utf8');

if (xml.includes('executor_name')) {
  console.log('OK: тег исполнителя уже есть, менять нечего');
  process.exit(0);
}

// Абзац «Исп.: …».
//
// ПОЧЕМУ ПРОСТО «в конец body» НЕ ГОДИТСЯ. В бланке ОБС подпись — это
// ТАБЛИЦА из трёх колонок (должность | линия | ФИО), а «МП» стоит после неё
// отдельным абзацем. Если вставить «Исп.» последним, LibreOffice ставит его
// на уровне «(расшифровка подписи)» — и строки визуально наезжают друг на
// друга (проверено на PDF). Поэтому:
//   • вставляем СРАЗУ ПОСЛЕ абзаца «МП», до конца таблицы подписи;
//   • задаём левый отступ 0 и левое выравнивание — строка уходит под таблицу,
//     в свободную левую колонку, как в эталонном письме ОБС;
//   • кегль 9 pt и серый цвет: это служебная строка, не часть подписи.
const EXECUTOR_PARA = '<w:p><w:pPr><w:spacing w:before="120" w:after="0" w:line="240" w:lineRule="auto"/>'
  + '<w:jc w:val="left"/><w:ind w:left="0"/>'
  + '<w:rPr><w:sz w:val="18"/><w:color w:val="555555"/></w:rPr></w:pPr>'
  + '<w:r><w:rPr><w:sz w:val="18"/><w:color w:val="555555"/></w:rPr>'
  + '<w:t xml:space="preserve">Исп.: {executor_name}   {executor_phone_email}</w:t></w:r></w:p>';

// Точка вставки: сразу после абзаца, который содержит «МП».
// Ищем закрывающий </w:p> этого абзаца.
const mpMatch = xml.match(/<w:p\b[^>]*>(?:(?!<\/w:p>)[\s\S])*?<w:t[^>]*>МП<\/w:t>(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/);
if (!mpMatch || mpMatch.index == null) {
  console.error('Не найден абзац «МП» — правку не делаю, структура шаблона другая');
  process.exit(1);
}
const insertAt = mpMatch.index + mpMatch[0].length;
const next = xml.slice(0, insertAt) + EXECUTOR_PARA + xml.slice(insertAt);

if (DRY) {
  const i = next.indexOf('Исп.:');
  console.log('DRY: абзац будет вставлен. Контекст:');
  console.log(next.slice(Math.max(0, i - 150), i + 150).replace(/<[^>]+>/g, '|'));
  process.exit(0);
}

// Резервная копия: шаблон правится один раз, но откатиться должно быть можно.
const bak = TPL + '.bak.before_executor_' + Date.now();
fs.copyFileSync(TPL, bak);

entry.setData(Buffer.from(next, 'utf8'));
zip.writeZip(TPL);
console.log('OK: тег исполнителя добавлен в ' + path.basename(TPL));
console.log('резервная копия: ' + path.basename(bak));
