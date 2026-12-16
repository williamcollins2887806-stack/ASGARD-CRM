'use strict';

/**
 * Образец протокола собеседования с заключением ИИ — для визуальной проверки.
 *
 * Запуск: node tools/sample_interview_docx.js [--out tmp/interview-sample.docx]
 * Собирает .docx тем же кодом, что и прод, чтобы глазами проверить бланк,
 * должность и блок «Заключение по кандидату».
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));
const { skeletonFromTemplate } = require(path.join(ROOT, 'src/services/protocol-structure'));
const letterhead = require(path.join(ROOT, 'src/services/protocol-letterhead'));

const TPL = {
  kind: 'interview',
  code: 'interview',
  title: 'Собеседование',
  structure_json: {
    letterhead: {
      doc_title: 'ПРОТОКОЛ СОБЕСЕДОВАНИЯ',
      agenda_title: 'ВОПРОСЫ СОБЕСЕДОВАНИЯ И РЕШЕНИЕ',
      subject_label: 'Кандидат и вакансия',
      ai_review: true,
      header_fields: [
        { key: 'subject', label: 'Кандидат и вакансия', required: true },
        { key: 'vacancy', label: 'Рассматриваемая должность', required: true },
        { key: 'interviewer', label: 'Кто проводил собеседование', required: true }
      ]
    },
    sections: [
      { key: 'candidate', title: 'Кандидат', type: 'text', role: 'plain' },
      { key: 'experience', title: 'Опыт и квалификация', type: 'list', role: 'plain' },
      { key: 'fit', title: 'Соответствие должности', type: 'list', role: 'plain' },
      { key: 'impression', title: 'Впечатление интервьюера', type: 'text', role: 'plain' },
      { key: 'decision', title: 'Решение по этапу', type: 'text', role: 'plain' }
    ]
  }
};

function main() {
  const i = process.argv.indexOf('--out');
  const out = i >= 0 && process.argv[i + 1]
    ? path.resolve(ROOT, process.argv[i + 1])
    : path.join(ROOT, 'tmp', 'interview-sample.docx');

  const c = skeletonFromTemplate(TPL, { title: 'Собеседование: инженер ПТО', date: '2026-11-16' });
  c.header.subject = 'Рулев Даниил Александрович — инженер ПТО';
  c.header.vacancy = 'Инженер ПТО';
  c.header.secretary = 'Иванейкин Юрий Николаевич';
  c.header.responsible = 'Иванейкин Юрий Николаевич';
  c.participants = [
    { name: 'Рулев Даниил Александрович', role: 'кандидат' },
    { name: 'Иванейкин Юрий Николаевич', role: 'начальник ПТО' }
  ];
  const byKey = (k, items) => {
    const s = c.sections.find((x) => x.key === k);
    if (s) s.items = items;
  };
  byKey('candidate', [{
    text: 'Рулев Даниил Александрович, 8 лет в ПТО подрядных организаций. '
      + 'Собеседование проводил Иванейкин Ю.Н., начальник ПТО.'
  }]);
  byKey('experience', [
    'Ведение исполнительной документации по объектам нефтегаза.',
    'Оформление актов КС-2 и КС-3, работа с субподрядчиками.',
    'Владение ГрандСметой и AutoCAD, знание требований Ростехнадзора.'
  ]);
  byKey('fit', [
    'Требования по исполнительной документации — подтверждены опытом.',
    'Аттестация по промышленной безопасности — отсутствует, кандидат готов пройти.',
    'Опыт на шельфовых объектах — отсутствует.'
  ]);
  byKey('impression', [{
    text: 'Говорит по делу, отвечает конкретно. Ставка 180 тыс. — выше вилки по вакансии, '
      + 'обсуждали на техническом этапе.'
  }]);
  byKey('decision', [{
    text: 'Пригласить на техническое интервью к главному инженеру; '
      + 'запросить готовность пройти аттестацию в течение месяца.'
  }]);

  c.ai_review = {
    enabled: true,
    verdict: 'discuss',
    score: 75,
    headline: 'Опытный специалист по нефтегазовым объектам без аттестации по промбезопасности',
    summary: 'Кандидат обладает релевантным 8-летним опытом работы в ПТО подрядных организаций '
      + 'в нефтегазовом секторе, владеет необходимым ПО (ГрандСмета, AutoCAD) и навыками '
      + 'оформления КС-2, КС-3. Требуется дополнительная проверка технических знаний главным '
      + 'инженером из-за отсутствия опыта на шельфе и аттестации по промбезопасности.',
    strengths: [
      '8 лет профильного опыта в ПТО подрядных организаций',
      'Опыт ведения исполнительной документации на объектах нефтегазовой отрасли',
      'Знание требований Ростехнадзора',
      'Владение программами ГрандСмета и AutoCAD'
    ],
    risks: [
      'Отсутствует аттестация по промышленной безопасности',
      'Нет опыта работы на шельфовых объектах'
    ],
    questions: [
      'Готов ли кандидат оперативно пройти аттестацию по промышленной безопасности?',
      'Насколько критично отсутствие опыта работы на шельфе для текущих проектов?'
    ],
    vacancy: 'Инженер ПТО',
    model: 'deepseek/deepseek-v4.1-flash-1017',
    generated_at: new Date().toISOString()
  };

  fs.mkdirSync(path.dirname(out), { recursive: true });
  const buf = buildProtocolDocx(
    {
      title: 'Собеседование: инженер ПТО',
      protocol_no: '12/2026',
      protocol_date: '2026-11-16',
      content_json: c,
      created_by_name: 'Иванейкин Ю.Н.'
    },
    { template: TPL, profile: letterhead.FALLBACK }
  );
  fs.writeFileSync(out, buf);
  console.log('OK ' + out + ' — ' + buf.length + ' байт');
}

main();
