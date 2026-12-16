'use strict';

/**
 * Образец технического совещания с заказчиком — для проверки полей шаблона.
 *
 * Показывает то, что ломалось: «Объект» и «Заказчик» объявлены в шаблоне и
 * обязательны, но раньше не печатались вообще (жёсткий список полей).
 *
 * Запуск: node tools/sample_technical_docx.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));
const { skeletonFromTemplate } = require(path.join(ROOT, 'src/services/protocol-structure'));
const letterhead = require(path.join(ROOT, 'src/services/protocol-letterhead'));

const TPL = {
  kind: 'technical',
  code: 'technical',
  title: 'Техническое совещание с заказчиком',
  structure_json: {
    letterhead: {
      doc_title: 'ПРОТОКОЛ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ',
      agenda_title: 'ВОПРОСЫ ТЕХНИЧЕСКОГО СОВЕЩАНИЯ И РЕШЕНИЯ',
      header_fields: [
        { key: 'subject', label: 'Тема совещания', required: true },
        { key: 'project', label: 'Объект', required: true },
        { key: 'customer', label: 'Заказчик', required: true },
        { key: 'place', label: 'Место проведения' },
        { key: 'chairman', label: 'Председатель' },
        { key: 'secretary', label: 'Секретарь', required: true },
        { key: 'responsible', label: 'Ответственный за исполнение', required: true },
        { key: 'basis', label: 'Основание' }
      ]
    },
    sections: [
      { key: 'participants', title: 'Участники', type: 'table', role: 'plain' },
      { key: 'scope', title: 'Готовность объекта к приёмке', type: 'text', role: 'plain' },
      { key: 'customer_notes', title: 'Замечания заказчика', type: 'list', role: 'question' },
      { key: 'assignments', title: 'Поручения', type: 'table', role: 'plain' }
    ]
  }
};

function main() {
  const i = process.argv.indexOf('--out');
  const out = i >= 0 && process.argv[i + 1]
    ? path.resolve(ROOT, process.argv[i + 1])
    : path.join(ROOT, 'tmp', 'technical-sample.docx');

  const c = skeletonFromTemplate(TPL, { title: 'Приёмка работ по объекту', date: '2026-11-18' });
  c.header.subject = 'Приёмка строительно-монтажных работ по объекту';
  c.header.project = 'МЛСП «Приразломная», блок А';
  c.header.customer = 'АО «Нефтегаз-Заказчик», представитель Бутин А.В.';
  c.header.place = 'г. Мурманск, офис заказчика';
  c.header.chairman = 'Сторожев Андрей Александрович';
  c.header.secretary = 'Рулев Даниил Александрович';
  c.header.responsible = 'Яковлев Антон Анатольевич';
  c.header.basis = 'Договор № 14/2026 от 12.01.2026';
  c.participants = [
    { name: 'Сторожев Андрей Александрович', role: 'операционный директор' },
    { name: 'Бутин Андрей Викторович', role: 'представитель заказчика' }
  ];

  const byKey = (k, items) => {
    const s = c.sections.find((x) => x.key === k);
    if (s) s.items = items;
  };
  byKey('scope', [{
    text: 'Работы по монтажу оборудования выполнены в объёме 95 %. '
      + 'Осталось подключение КИП и пусконаладочные работы.'
  }]);
  byKey('customer_notes', [
    {
      text: 'Представить исполнительную документацию по смонтированному оборудованию.',
      assignee: 'Рулев Д.А.',
      due: '2026-11-25'
    },
    {
      text: 'Устранить замечание по креплению кабельных трасс в осях 4–6.',
      assignee: 'Ермошин А.С.',
      due: '2026-11-22'
    }
  ]);
  byKey('assignments', [
    { text: 'Передать комплект исполнительной документации', assignee: 'Рулев Д.А.', due: '2026-11-25' }
  ]);

  fs.mkdirSync(path.dirname(out), { recursive: true });
  const buf = buildProtocolDocx(
    {
      title: 'Приёмка работ по объекту',
      protocol_no: '15/2026',
      protocol_date: '2026-11-18',
      content_json: c,
      created_by_name: 'Рулев Д.А.'
    },
    { template: TPL, profile: letterhead.FALLBACK }
  );
  fs.writeFileSync(out, buf);
  console.log('OK ' + out + ' — ' + buf.length + ' байт');
}

main();
