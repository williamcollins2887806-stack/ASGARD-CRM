'use strict';

/**
 * Промпты разбора протокола из текста.
 *
 * Отличие от thing-protocol-prompt: тот работает по транскрипту с диаризацией,
 * здесь — произвольный текст (заметки, расшифровка, письмо, файл), поэтому
 * структура берётся из шаблона, а не зашита в промпт.
 *
 * Протокол печатается на официальном бланке, поэтому шапка не «свободная»:
 * тема, присутствовавшие, секретарь, ответственный за исполнение — отдельные
 * поля, и модель обязана разложить по ним факты из текста, а не сваливать всё
 * в разделы. У каждого шаблона набор полей свой (см. structure_json.letterhead).
 */

const { letterheadOf } = require('../services/protocol-structure');

const HEADER_KEYS = ['subject', 'place', 'chairman', 'secretary', 'responsible', 'basis', 'duration'];

/**
 * Сценарий, где ИИ обязан дать своё заключение по человеку.
 *
 * Собеседование — единственный шаблон, где протокол фиксирует не договорённости,
 * а оценку. Без вердикта такой протокол бесполезен: HR получает пересказ
 * разговора и сам решает, что и так слышал на встрече.
 */
const REVIEW_KINDS = new Set(['interview']);

function needsAiReview(template) {
  const kind = String((template && (template.kind || template.code)) || '').toLowerCase();
  if (REVIEW_KINDS.has(kind)) return true;
  const lh = (template && template.structure_json && template.structure_json.letterhead) || {};
  return lh.ai_review === true;
}

/** Схема разделов из структуры шаблона → строки для промпта */
function describeTemplate(template) {
  const sections = template?.structure_json?.sections;
  if (!Array.isArray(sections) || !sections.length) {
    return [
      '- agenda — Повестка (вопрос: заголовок печатается как «Вопрос N», пункты — решения)',
      '- decisions — Решения (список)',
      '- assignments — Поручения (таблица: text, assignee, due)'
    ].join('\n');
  }
  return sections.map((s) => {
    const kind = s.type === 'table'
      ? 'таблица: text, assignee, due'
      : (s.type === 'text' ? 'связный текст' : 'список пунктов');
    const role = s.role === 'question'
      ? ' — ВОПРОС: заголовок печатается как «Вопрос N: …», пункты идут под «Решили:»'
      : ' — обычный раздел';
    const hint = s.hint ? ` — ${s.hint}` : '';
    return `- ${s.key} — ${s.title} (${kind})${role}${hint}`;
  }).join('\n');
}

/** Поля шапки: из настроек бланка шаблона, иначе базовый набор */
function describeHeaderFields(template) {
  const lh = letterheadOf(template);
  const fields = lh.header_fields.length
    ? lh.header_fields
    : [
        { key: 'subject', label: 'Тема совещания', required: true },
        { key: 'place', label: 'Место проведения' },
        { key: 'chairman', label: 'Председатель' },
        { key: 'secretary', label: 'Секретарь' },
        { key: 'responsible', label: 'Ответственный за исполнение' },
        { key: 'basis', label: 'Основание' }
      ];
  return fields.map((f) => {
    const req = f.required ? ' (обязательно)' : '';
    const hint = f.hint ? ` — ${f.hint}` : '';
    return `- ${f.key} — ${f.label}${req}${hint}`;
  }).join('\n');
}

/** Ключи полей шапки, которые модель должна вернуть для этого шаблона */
function headerKeysOf(template) {
  const lh = letterheadOf(template);
  const own = lh.header_fields.map((f) => f.key);
  const extra = ['place', 'chairman', 'secretary', 'responsible', 'basis', 'duration']
    .filter((k) => !own.includes(k));
  // Новые поля шаблона (project, counterparty, customer…) тоже нужны в ответе.
  return own.concat(extra).filter((k, i, arr) => arr.indexOf(k) === i);
}

function buildExtractProtocolPrompt({ template, text, title, date, participants, resumeText }) {
  const known = Array.isArray(participants) && participants.length
    ? participants.map((p) => `- ${p.name || p.fio || p}${p.role ? ' · ' + p.role : ''}`).join('\n')
    : '';

  const lh = letterheadOf(template);
  const keys = headerKeysOf(template);
  const withReview = needsAiReview(template);
  const resume = String(resumeText || '').trim();
  const hasResume = withReview && resume.length >= 40;

  /* Собеседование: вердикт — часть ответа. Отдельным блоком правил, потому что
     модель иначе скатывается в пересказ («кандидат рассказывал про…») вместо
     оценки соответствия вакансии. */
  const reviewRules = withReview ? [
    '',
    'ДОПОЛНИТЕЛЬНО для собеседования — заключение по кандидату:',
    'Ты оцениваешь соответствие кандидата рассматриваемой должности, а не пересказываешь разговор.',
    'Вердикт строго один из трёх: "recommend" (зовём дальше), "discuss" (есть вопросы, нужен ещё этап), "reject" (отказ).',
    'Score — целое 0..100, насколько кандидат соответствует должности. Без score ставь null.',
    'Опирайся только на текст. Если по какому-то качеству данных нет — не додумывай, пиши в risks как «не проверено».',
    'Никаких оценок личности, возраста, пола, национальности, семейного положения — только профессиональное соответствие.',
    'Strengths/risks/questions — короткие фразы по существу, до 12 пунктов.',
    'Поле vacancy — должность, на которую рассматривается кандидат (из текста или из шапки).'
  ].join('\n') : '';

  /* Сверка с резюме — только когда резюме реально загрузили. Тон правил важен:
     расхождение — это повод задать вопрос, а не приговор человеку. Модель не
     имеет права обвинять кандидата во лжи, она фиксирует несовпадения фактов. */
  const resumeRules = hasResume ? [
    '',
    'ДОПОЛНИТЕЛЬНО — СВЕРКА С РЕЗЮМЕ КАНДИДАТА (ниже есть текст резюме):',
    'Сравни резюме с тем, что кандидат рассказал на собеседовании. Ищи:',
    '  • расхождение дат и сроков работы (в резюме 2020–2023, на встрече «три года до 2022»);',
    '  • расхождение должностей и обязанностей;',
    '  • приписанный опыт, которого в резюме нет или он короче;',
    '  • умолчание о важном: в резюме есть опыт, о котором на встрече не сказали.',
    'Заполни resume_used: true и consistency:',
    '  "match" — существенных расхождений нет;',
    '  "gaps" — есть пробелы или неполные сведения, надо уточнить;',
    '  "contradiction" — факты прямо противоречат друг другу.',
    'Каждое расхождение — отдельный объект в mismatches:',
    '  {"topic":"что сверяем","resume":"цитата или суть из резюме","interview":"что сказано на встрече",',
    '   "severity":"critical|check|minor","comment":"что уточнить и почему это важно"}.',
    'ЖЁСТКИЕ ОГРАНИЧЕНИЯ:',
    '  • Не называй кандидата лжецом, не пиши «врёт», «обманывает», «фальсификация».',
    '    Формулировки нейтральные: «указано иное», «требует уточнения», «не совпадает».',
    '  • Не делай выводов о честности по одному пункту: один пробел — это "gaps", не "contradiction".',
    '  • Не выдумывай то, чего нет ни в резюме, ни в расшифровке.',
    '  • Если резюме не относится к этому кандидату (другое ФИО, другая профессия) —',
    '    поставь resume_used: false и напиши об этом в risks, не сравнивай.',
    'Сверка с резюме дополняет вердикт, но не заменяет его: вердикт по-прежнему',
    'о соответствии должности, а расхождения — отдельное поле.'
  ].join('\n') : '';

  const reviewSchema = withReview
    ? ', "ai_review": { "verdict": "recommend|discuss|reject", "score": 0..100, "headline": "...", "summary": "...", '
      + '"strengths": ["..."], "risks": ["..."], "questions": ["..."]'
      + (hasResume
        ? ', "resume_used": true, "consistency": "match|gaps|contradiction", '
          + '"mismatches": [ { "topic": "...", "resume": "...", "interview": "...", "severity": "critical|check|minor", "comment": "..." } ]'
        : '')
      + ' }'
    : '';

  return {
    system: [
      'Ты секретарь компании Асгард. Собираешь протокол на русском языке.',
      'Протокол печатается на официальном бланке компании — это документ, а не заметки.',
      'Тебе дают текст: заметки, расшифровку разговора, письмо или документ.',
      '',
      'Жёсткие правила:',
      '1. Не выдумывай факты, которых нет в тексте. Если чего-то нет — пустой массив или пустая строка.',
      '2. Не добавляй общих слов и вежливых оборотов. Пиши по существу, коротко.',
      '3. Пункты формулируй законченными фразами, без «обсудили вопрос» — пиши, что именно решили.',
      '4. Ответственный указывается только если он назван в тексте или однозначно следует из ролей.',
      '5. Срок только если назван. Формат: ДД.ММ.ГГГГ. Если сказано «до конца недели» — оставь как в тексте.',
      '6. Не используй markdown, звёздочки, решётки. Только чистый текст.',
      '7. Текст темы (subject) — одна-две фразы, без переноса строк.',
      '8. Присутствовавших бери из текста целиком: «Фамилия Имя Отчество (должность)».',
      '9. Если в тексте названа должность, на которую рассматривается кандидат, — заполни vacancy дословно.',
      reviewRules,
      resumeRules,
      '',
      'Ответ — строго JSON без пояснений вокруг:',
      '{',
      '  "header": { ' + keys.map((k) => `"${k}": "..."`).join(', ') + ', "date": "ГГГГ-ММ-ДД" },',
      '  "participants": [ { "name": "...", "role": "..." } ],',
      '  "sections": [ { "key": "<ключ из схемы>", "title": "<заголовок из схемы>", "type": "list|table|text",',
      '                  "items": [ { "text": "...", "assignee": "...", "due": "..." } ] } ]' + reviewSchema,
      '}'
    ].filter((x) => x !== null).join('\n'),

    user: [
      lh.doc_title ? `Документ печатается как «${lh.doc_title}».` : '',
      '',
      'Поля шапки бланка (заполняй по одному, чего нет — пустая строка):',
      describeHeaderFields(template),
      '',
      'Схема разделов протокола (соблюдай ключи, заголовки и роль раздела):',
      describeTemplate(template),
      '',
      title ? `Название встречи: ${title}` : '',
      date ? `Дата: ${date}` : `Дата: ${new Date().toISOString().slice(0, 10)}`,
      known ? 'Известные участники:\n' + known : '',
      '',
      'Текст для разбора:',
      '---',
      text,
      '---',
      hasResume ? [
        '',
        'РЕЗЮМЕ КАНДИДАТА (второй источник — сверяй с рассказом на встрече):',
        '---',
        resume,
        '---'
      ].join('\n') : '',
      '',
      'Верни только JSON по схеме. Разделы, которых нет в схеме, не добавляй.',
      'Разделы с ролью «ВОПРОС» заполняй решениями: пункт = конкретное действие, а не название вопроса.',
      withReview ? 'Блок ai_review обязателен: это заключение по кандидату, ради него протокол и собирается.' : '',
      hasResume ? 'Блок сверки с резюме (resume_used, consistency, mismatches) обязателен: резюме приложено.' : ''
    ].filter(Boolean).join('\n')
  };
}

/** Доразбор одного раздела, если основной ответ пришёл неполным */
function buildSectionRepairPrompt({ section, chunk }) {
  return {
    system: [
      'Ты дополняешь один раздел протокола на русском языке.',
      'Не выдумывай факты. Ответ — JSON: { "items": [ { "text": "...", "assignee": "...", "due": "..." } ] }'
    ].join('\n'),
    user: [
      `Раздел: ${section.title} (${section.type})`,
      section.hint ? `Что писать: ${section.hint}` : '',
      '',
      'Текст:',
      chunk
    ].filter(Boolean).join('\n')
  };
}

module.exports = {
  HEADER_KEYS,
  REVIEW_KINDS,
  needsAiReview,
  buildExtractProtocolPrompt,
  buildSectionRepairPrompt,
  describeTemplate,
  describeHeaderFields,
  headerKeysOf
};
