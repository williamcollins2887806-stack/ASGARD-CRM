'use strict';

/**
 * Выгрузка заявок МЛСП в Word.
 * Проверяем: один файл .docx, читается docxtemplater'ом (валидный пакет),
 * в тексте есть заголовок, номера заявок, типы и — при details — состав.
 */

const assert = require('assert');
const PizZip = require('pizzip');
const Docxtemplater = require('docxtemplater');
const { buildApplicationsDocx, filenameForApplications } = require('../src/services/mlsp-passes-docx');

const apps = [
  {
    id: 12,
    app_type: 'pass_mlsp',
    app_type_label: 'Пропуск МЛСП',
    status: 'sent',
    status_label: 'Отправлено',
    date_from: '2026-11-10',
    date_to: '2026-11-25',
    people_count: 2,
    outgoing_number: '141603/04',
    contract_number: 'ГНШ-26/10000/00073/Р от 21.04.26',
    curator: 'Седов В.А.',
    mvz: '58550371101',
    people: [
      { fio: 'Токунов Владимир Николаевич', position: 'Мастер', phone: '+7 980 650-95-50' },
      { fio: 'Закиров Наиль Хамбалович', position: 'Слесарь', phone: '+7 917 806-62-32' }
    ]
  },
  {
    id: 7,
    app_type: 'flight',
    app_type_label: 'Перелёт',
    status: 'received',
    status_label: 'Пропуск получен',
    date_from: '2026-10-30',
    people_count: 1,
    outgoing_number: null,
    contract_number: 'ГНШ-24/10000/00056/Р от 01.04.24 г.',
    curator: 'Марков М.В.',
    people: [{ fio: 'Иванов Иван Иванович', position: 'Инженер', phone: '+7 900 000-00-00' }]
  }
];

function textOf(buf) {
  const doc = new Docxtemplater(new PizZip(buf), {
    paragraphLoop: true,
    delimiters: { start: '⟦', end: '⟧' }
  });
  doc.render({});
  const xml = doc.getZip().file('word/document.xml').asText();
  return xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

async function run() {
  assert.ok(filenameForApplications('2026-11-27').endsWith('2026-11-27.docx'));

  const plain = await buildApplicationsDocx({ apps });
  assert.ok(Buffer.isBuffer(plain) && plain.length > 2000, 'docx собран');

  const plainText = textOf(plain);
  assert.ok(plainText.includes('МЛСП'), 'заголовок');
  assert.ok(plainText.includes('Пропуск МЛСП'), 'тип заявки');
  assert.ok(plainText.includes('141603/04'), 'исходящий номер');
  assert.ok(plainText.includes('10.11.2026'), 'период в дд.мм.гггг');
  assert.ok(plainText.includes('Всего заявок: 2'), 'сводка по числу заявок');
  assert.ok(!plainText.includes('Токунов'), 'без details состава нет');

  const full = await buildApplicationsDocx({ apps, details: true });
  const fullText = textOf(full);
  assert.ok(fullText.includes('Состав заявок'), 'раздел состава');
  assert.ok(fullText.includes('Токунов Владимир Николаевич'), 'ФИО из состава');
  assert.ok(fullText.includes('58550371101'), 'МВЗ в составе');
  assert.ok(fullText.includes('Заявка №12'), 'подпись заявки в составе');

  // Пустой список не должен падать
  const empty = await buildApplicationsDocx({ apps: [] });
  assert.ok(empty.length > 1000, 'пустой список собирается');
  assert.ok(textOf(empty).includes('Всего заявок: 0'));

  // Фигурные скобки в данных не ломают рендер (свои разделители)
  const braces = await buildApplicationsDocx({
    apps: [{ ...apps[0], contract_number: 'ГНШ {тест} от 01.01.26' }],
    details: true
  });
  assert.ok(textOf(braces).includes('{тест}'), 'фигурные скобки сохраняются');

  // Даты из PostgreSQL приходят объектами Date — период не должен превращаться в «Fri Jan 01»
  const dateObj = await buildApplicationsDocx({
    apps: [{
      ...apps[0],
      date_from: new Date(2026, 10, 10),
      date_to: new Date(2026, 10, 25)
    }]
  });
  const dateText = textOf(dateObj);
  assert.ok(dateText.includes('10.11.2026'), 'дата из Date в дд.мм.гггг');
  assert.ok(!/Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec/.test(dateText), 'без английских месяцев');

  console.log('mlsp-passes-docx.test.js OK · plain + details + empty + braces + Date');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
