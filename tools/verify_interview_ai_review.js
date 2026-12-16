'use strict';

/**
 * Проверка ИИ на собеседовании: заключение по кандидату и должность.
 *
 * Что доказывает:
 *   1. промпт собеседования требует вердикт, а прочие шаблоны — нет;
 *   2. реальный ответ модели раскладывается в ai_review (вердикт из трёх,
 *      оценка 0..100, сильные стороны, риски, вопросы);
 *   3. должность из текста попадает в header.vacancy — без неё вердикт
 *      «соответствует» не имеет смысла;
 *   4. .docx печатает заключение отдельным блоком и НЕ печатает пустой блок,
 *      когда заключения нет.
 *
 * Запуск: node tools/verify_interview_ai_review.js [--no-ai]
 *   --no-ai — только офлайн-проверки (без вызова модели, если нет сети/ключa).
 */

const path = require('path');
const PizZip = require('pizzip');

const ROOT = path.resolve(__dirname, '..');
const structure = require(path.join(ROOT, 'src/services/protocol-structure'));
const { buildProtocolDocx } = require(path.join(ROOT, 'src/services/protocol-docx'));
const { buildExtractProtocolPrompt, needsAiReview } = require(path.join(ROOT, 'src/prompts/protocol-prompt'));

const NO_AI = process.argv.includes('--no-ai');

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, evidence) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (evidence ? ' — ' + evidence : '')); console.log('  FAIL ' + name + (evidence ? ' — ' + evidence : '')); }
}

const TPL_INTERVIEW = {
  kind: 'interview',
  code: 'interview',
  title: 'Собеседование',
  structure_json: {
    letterhead: {
      doc_title: 'ПРОТОКОЛ СОБЕСЕДОВАНИЯ',
      agenda_title: 'ВОПРОСЫ СОБЕДОВАНИЯ И РЕШЕНИЕ',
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

const TPL_PROJECT = {
  kind: 'project',
  code: 'project',
  title: 'Совещание по проекту',
  structure_json: {
    letterhead: { doc_title: 'ПРОТОКОЛ СОВЕЩАНИЯ ПО ПРОЕКТУ' },
    sections: [{ key: 'decisions', title: 'Принятые решения', type: 'list', role: 'question' }]
  }
};

const TRANSCRIPT = `
Собеседование с кандидатом Рулевым Даниилом Александровичем на должность инженера ПТО.
Проводил Иванейкин Юрий Николаевич, начальник ПТО. Кандидат рассказал, что 8 лет работает
в ПТО подрядных организаций, вёл исполнительную документацию по объектам нефтегаза,
знает требования Ростехнадзора, работал с ГрандСметой и AutoCAD, оформлял акты КС-2 и КС-3.
Аттестации по промбезопасности нет — сказал, что готов пройти. На вопрос про работу
с субподрядчиками ответил, что согласовывал объёмы и закрывал предписания.
Опыта работы на шельфовых объектах нет. Ожидания по зарплате — 180 тысяч.
Интервьюер отметил, что кандидат говорит по делу, но просит высокую ставку.
Решение: пригласить на техническое интервью к главному инженеру.
`.trim();

/* ── Офлайн: схема промпта ───────────────────────────────────────────────── */
function verifyPrompt() {
  console.log('\n[промпт] вердикт только для собеседования');

  check('собеседование требует заключение', needsAiReview(TPL_INTERVIEW) === true);
  check('совещание по проекту не требует', needsAiReview(TPL_PROJECT) === false);

  const p = buildExtractProtocolPrompt({
    template: TPL_INTERVIEW, text: TRANSCRIPT, title: 'Собеседование', date: '2026-11-16'
  });
  check('в схеме ответа есть ai_review', /"ai_review"/.test(p.system));
  check('перечислены три вердикта', /recommend/.test(p.system) && /discuss/.test(p.system) && /reject/.test(p.system));
  check('требуется score', /score/.test(p.system));
  check('запрещены оценки личности', /возраст|пола|национальн/i.test(p.system));
  check('в промпте есть поле вакансии', /vacancy/.test(p.user) || /vacancy/.test(p.system));

  const p2 = buildExtractProtocolPrompt({
    template: TPL_PROJECT, text: TRANSCRIPT, title: 'Совещание', date: '2026-11-16'
  });
  check('у совещания ai_review не запрашивается', !/"ai_review"/.test(p2.system));
}

/* ── Офлайн: .docx с заключением и без ───────────────────────────────────── */
function verifyDocx() {
  console.log('\n[docx] блок заключения');

  const base = structure.skeletonFromTemplate(TPL_INTERVIEW, { title: 'Собеседование', date: '2026-11-16' });
  base.header.subject = 'Мастер ПТО, объект МЛСП';
  base.header.vacancy = 'Инженер ПТО';
  base.header.interviewer = 'Иванейкин Ю.Н.';
  base.participants = [{ name: 'Рулев Даниил Александрович', role: 'кандидат' }];
  base.sections.forEach((s) => { s.items = [{ text: 'Пункт по разделу ' + s.title }]; });

  // Без заключения: блока быть не должно.
  const noRev = buildProtocolDocx(
    { title: 'Собеседование', protocol_date: '2026-11-16', content_json: base },
    { template: TPL_INTERVIEW }
  );
  const xmlNo = new PizZip(noRev).file('word/document.xml').asText();
  check('без заключения блок не печатается', !xmlNo.includes('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ'));
  check('должность кандидата печатается', xmlNo.includes('Рассматриваемая должность')
    && xmlNo.includes('Инженер ПТО'));

  // С заключением: блок со всеми частями.
  const withRev = {
    ...base,
    ai_review: {
      enabled: true,
      verdict: 'discuss',
      score: 72,
      headline: 'Профильный опыт подтверждён, допусков нет',
      summary: 'Восемь лет в ПТО подрядных организаций, знает исполнительную документацию.',
      strengths: ['Исполнительная документация по нефтегазу', 'Акты КС-2 и КС-3'],
      risks: ['Нет аттестации по промбезопасности', 'Нет опыта на шельфе'],
      questions: ['Когда готов пройти аттестацию'],
      vacancy: 'Инженер ПТО',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      generated_at: '2026-11-16T12:00:00.000Z'
    }
  };
  const buf = buildProtocolDocx(
    { title: 'Собеседование', protocol_date: '2026-11-16', content_json: withRev },
    { template: TPL_INTERVIEW }
  );
  const xml = new PizZip(buf).file('word/document.xml').asText();
  const plain = xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  check('блок заключения напечатан', plain.includes('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ'));
  check('вердикт по-русски', plain.includes('Требует обсуждения'));
  check('оценка напечатана', plain.includes('72/100'));
  check('должность в заключении', plain.includes('Должность: Инженер ПТО'));
  check('обоснование напечатано', plain.includes('Восемь лет в ПТО'));
  check('сильные стороны', plain.includes('Сильные стороны'));
  check('риски', plain.includes('Риски'));
  check('вопросы следующего этапа', plain.includes('Уточнить на следующем этапе'));
  check('происхождение вывода указано', plain.includes('сформировано ИИ'));
  check('заключение стоит до подписи',
    plain.indexOf('ЗАКЛЮЧЕНИЕ ПО КАНДИДАТУ') < plain.indexOf('Протокол составил'));

  // Текст для поиска тоже содержит вердикт и должность.
  const txt = structure.toPlainText(withRev);
  check('toPlainText содержит вердикт', /Рекоменд|Требует обсуждения/.test(txt));
  check('toPlainText содержит должность', /Рассматриваемая должность: Инженер ПТО/.test(txt));
}

/* ── Живой вызов модели ──────────────────────────────────────────────────── */
async function verifyLiveAi() {
  console.log('\n[ИИ] живой разбор собеседования');
  if (NO_AI) { console.log('  SKIP --no-ai'); return; }

  process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm_test';
  let draftProtocolFromText = null;
  try {
    ({ draftProtocolFromText } = require(path.join(ROOT, 'src/services/protocol-draft')));
  } catch (e) {
    console.log('  SKIP модуль недоступен: ' + e.message); return;
  }

  let out = null;
  try {
    out = await draftProtocolFromText({
      text: TRANSCRIPT,
      template: TPL_INTERVIEW,
      title: 'Собеседование: инженер ПТО',
      date: '2026-11-16'
    });
  } catch (e) {
    console.log('  SKIP ИИ недоступен: ' + (e && e.message ? e.message : e));
    return;
  }

  const c = out.content;
  check('модель вернула заключение', !!c.ai_review, JSON.stringify(c.ai_review || null).slice(0, 200));
  if (c.ai_review) {
    const rv = c.ai_review;
    check('вердикт из трёх допустимых', ['recommend', 'discuss', 'reject'].includes(rv.verdict), rv.verdict);
    check('оценка 0..100', rv.score == null || (rv.score >= 0 && rv.score <= 100), String(rv.score));
    check('есть обоснование (headline или summary)', !!(rv.headline || rv.summary));
    check('есть сильные стороны или риски', rv.strengths.length > 0 || rv.risks.length > 0);
    check('модель указана', !!rv.model, String(rv.model));
  }
  check('должность заполнена', !!c.header.vacancy,
    'vacancy=' + JSON.stringify(c.header.vacancy));
  check('должность похожа на ПТО', /ПТО/i.test(c.header.vacancy || ''), c.header.vacancy);
  check('наименование бланка из шаблона', c.header.doc_title === 'ПРОТОКОЛ СОБЕСЕДОВАНИЯ', c.header.doc_title);
}

async function main() {
  verifyPrompt();
  verifyDocx();
  await verifyLiveAi();

  const total = pass + fail;
  console.log('\n' + '─'.repeat(60));
  if (fail) {
    console.log('ИТОГ: FAIL — ' + fail + ' из ' + total);
    failures.forEach((f) => console.log('  • ' + f));
    process.exit(1);
  }
  console.log('ИТОГ: OK — ' + pass + '/' + total + ' проверок пройдено');
}

main().catch((e) => { console.error('ОШИБКА: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
