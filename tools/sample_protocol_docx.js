'use strict';

/**
 * Сборка образца протокола на бланке для визуальной проверки.
 *
 * Собирает .docx тем же кодом, что и прод (buildProtocolDocx), чтобы глазами
 * проверить шапку, вопросы, ответственных и подпись. Запуск из корня:
 *   node tools/sample_protocol_docx.js [--out tmp/protocol-sample.docx]
 *
 * Второй образец — у каждого типа шаблона свой заголовок бланка и свои поля,
 * чтобы было видно, что шаблоны не «все как один».
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));
const { skeletonFromTemplate } = require(path.join(ROOT, 'src/services/protocol-structure'));
const letterhead = require(path.join(ROOT, 'src/services/protocol-letterhead'));

const TPL = {
  kind: 'project',
  code: 'project',
  title: 'Внутреннее совещание по проекту',
  structure_json: {
    letterhead: {
      doc_title: 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ',
      agenda_title: 'ВОПРОСЫ СОВЕЩАНИЯ И РЕШЕНИЯ'
    },
    sections: [
      { key: 'q-mtr', title: 'Актуализация перечня МТР для проведения ремонта ОП', type: 'list', role: 'question' },
      { key: 'q-lesa', title: 'Потребность в строительных лесах', type: 'list', role: 'question' },
      { key: 'risks', title: 'Проблемы и риски', type: 'list', role: 'plain' }
    ]
  }
};

const TPL_NEG = {
  kind: 'negotiation',
  code: 'negotiation',
  title: 'Коммерческие / технические переговоры',
  structure_json: {
    sections: [
      { key: 'q-terms', title: 'Условия поставки и сроки', type: 'list', role: 'question' },
      { key: 'agreements', title: 'Достигнутые договорённости', type: 'list', role: 'plain' }
    ]
  }
};

function buildSample() {
  const sk = skeletonFromTemplate(TPL, { title: 'Ремонт ОП «А»', date: '2026-11-03' });
  sk.header.subject = 'Дополнения к Протоколу совещания от 29.10.2026: допущенные ошибки '
    + 'при проведении ремонта Огневого подогревателя (ОП) «Р» — подготовка к ремонту ОП «А».';
  sk.header.secretary = 'Данилова Елизавета Олеговна';
  sk.header.responsible = 'Яковлев Антон Анатольевич';
  sk.participants = [
    { name: 'Климакин Дмитрий Владимирович', role: 'и.о. Главного инженера' },
    { name: 'Яковлев Антон Анатольевич', role: 'Руководитель проекта' },
    { name: 'Сторожев Андрей Александрович', role: 'Операционный директор' },
    { name: 'Зубань Руслан Владимирович', role: 'Ведущий инженер' }
  ];
  sk.sections[0].items = [
    {
      text: 'Актуализировать перечень необходимого МТР, учесть опыт ремонта ОП «Р»; '
        + 'сформировать перечень МТР к закупке для ремонта ОП «А».',
      assignee: 'Климакин Д.В. / Зубань Р.В.',
      due: '2026-11-03'
    },
    {
      text: 'Включить в перечень строительные леса, 40 комплектов спецовок, стабилизатор для плазмореза.',
      assignee: 'Зубань Р.В.',
      due: '2026-11-05'
    }
  ];
  sk.sections[1].items = [{
    text: 'Оценить необходимый объём хомутовых лесов для замены ВТД; проработать закупку '
      + 'или перемещение объёма из астраханского филиала.',
    assignee: 'Зубань Р.В. / Ермошин А.С.',
    due: '2026-11-10'
  }];
  sk.sections[2].items = [
    { text: 'Сроки поставки ЗИП для вальцовочного оборудования остаются неопределёнными.' }
  ];
  return {
    title: 'Ремонт ОП «А»',
    protocol_no: '7/2026',
    protocol_date: '2026-11-03',
    content_json: sk,
    created_by_name: 'Данилова Е.О.'
  };
}

function buildNegotiationSample() {
  const sk = skeletonFromTemplate(TPL_NEG, { title: 'Переговоры по МЛСП', date: '2026-11-05' });
  sk.header.subject = 'Обсуждение условий и сроков поставки оборудования по объекту МЛСП.';
  sk.header.place = 'г. Москва, офис заказчика';
  sk.header.chairman = 'Сторожев Андрей Александрович';
  sk.header.responsible = 'Яковлев Антон Анатольевич';
  sk.participants = [
    { name: 'Сторожев Андрей Александрович', role: 'Операционный директор' },
    { name: 'Бутин Андрей Викторович', role: 'Представитель заказчика' }
  ];
  sk.sections[0].items = [
    {
      text: 'Согласовать поставку оборудования двумя партиями до 01.02.2027.',
      assignee: 'Яковлев А.А.',
      due: '2026-11-20'
    }
  ];
  sk.sections[1].items = [
    { text: 'Цена работ фиксируется на уровне согласованной сметы без НДС.' },
    { text: 'Приёмка — по акту на объекте, с участием представителя заказчика.' }
  ];
  return {
    title: 'Переговоры по МЛСП',
    protocol_no: '8/2026',
    protocol_date: '2026-11-05',
    content_json: sk,
    created_by_name: 'Яковлев А.А.'
  };
}

function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const out = outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(ROOT, args[outIdx + 1])
    : path.join(ROOT, 'tmp', 'protocol-sample.docx');

  fs.mkdirSync(path.dirname(out), { recursive: true });

  // Реквизиты берём как в проде; без БД — дефолты бланка.
  const profile = letterhead.FALLBACK;

  const sample = buildProtocolDocx(buildSample(), { template: TPL, profile });
  fs.writeFileSync(out, sample);

  const negPath = out.replace(/\.docx$/, '-negotiation.docx');
  const neg = buildProtocolDocx(buildNegotiationSample(), { template: TPL_NEG, profile });
  fs.writeFileSync(negPath, neg);

  console.log('OK');
  console.log('  ' + out + ' — ' + sample.length + ' байт');
  console.log('  ' + negPath + ' — ' + neg.length + ' байт');
}

main();
