'use strict';

/**
 * Разбор текста в протокол через ИИ.
 *
 * Вынесено из роута, потому что:
 *   - падает и ретраится независимо от HTTP;
 *   - из него же будет собираться протокол из расшифровки/аудио (этап 2);
 *   - в тестах вызывается напрямую, без поднятия сервера.
 *
 * Гарантии:
 *   - никогда не возвращает «undefined»-поля: всё проходит normalizeContent;
 *   - если ИИ вернул мусор — бросает ошибку с понятным текстом, а не молчит;
 *   - структура разделов берётся из шаблона: ключи и заголовки не переписываются.
 */

const ai = require('./ai-provider');
const { buildExtractProtocolPrompt, headerKeysOf, needsAiReview } = require('../prompts/protocol-prompt');
const {
  normalizeContent, asString, letterheadOf, normalizeAiReview
} = require('./protocol-structure');

/** Вытащить JSON из ответа модели: бывает в ```json, бывает с текстом вокруг */
function parseJsonLoose(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  // снимаем markdown-забор
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  const candidates = [];
  if (fenced) candidates.push(fenced[1].trim());
  candidates.push(s);
  // первый {...} верхнего уровня
  const objMatch = /\{[\s\S]*\}/.exec(s);
  if (objMatch) candidates.push(objMatch[0]);

  for (const c of candidates) {
    try { return JSON.parse(c); } catch (_) { /* пробуем следующий */ }
  }
  return null;
}

/**
 * Разложить текст по структуре шаблона.
 *
 * @param {object} p
 * @param {string} p.text        — исходный текст (заметки/расшифровка)
 * @param {object|null} p.template — строка protocol_templates
 * @param {string} [p.title]     — название протокола
 * @param {string} [p.date]      — дата (YYYY-MM-DD)
 * @param {Array}  [p.participants]
 * @param {string} [p.resumeText] — текст резюме кандидата (собеседование); ИИ
 *                                  сверяет с ним рассказ и ловит расхождения
 * @param {string} [p.model]
 * @returns {Promise<{content:object, model:string, usage:object|null, raw:string}>}
 */
async function draftProtocolFromText({ text, template, title, date, participants, resumeText, model }) {
  const src = String(text || '').trim();
  if (src.length < 20) {
    const e = new Error('Слишком короткий текст для разбора — нужно хотя бы несколько фраз');
    e.statusCode = 400;
    throw e;
  }

  const prompt = buildExtractProtocolPrompt({
    template,
    text: src,
    title,
    date,
    participants,
    resumeText
  });

  let result;
  try {
    result = await ai.complete({
      system: prompt.system,
      messages: [{ role: 'user', content: prompt.user }],
      maxTokens: 8000,
      temperature: 0.15,
      responseFormat: { type: 'json_object' },
      model: model || process.env.PROTOCOL_AI_MODEL || require('./ai-models').MODEL_DEFAULT
    });
  } catch (e) {
    const err = new Error('ИИ не смог разобрать текст: ' + (e?.message || e));
    err.statusCode = 502;
    err.cause = e;
    throw err;
  }

  const raw = String(result?.text || '');
  if (!raw.trim()) {
    const e = new Error('ИИ вернул пустой ответ. Попробуйте ещё раз или заполните протокол вручную');
    e.statusCode = 502;
    throw e;
  }

  const parsed = parseJsonLoose(raw);
  if (!parsed || typeof parsed !== 'object') {
    const e = new Error('ИИ вернул ответ не в формате JSON — протокол не собран');
    e.statusCode = 502;
    e.aiRaw = raw.slice(0, 2000);
    throw e;
  }

  const content = normalizeContent(parsed);

  // Шапка: не даём ИИ затереть то, что человек уже указал явно
  if (title) content.header.title = asString(title, 500) || content.header.title;
  if (date) content.header.date = asString(date, 32);
  if (!content.header.date) content.header.date = new Date().toISOString().slice(0, 10);

  /* Заголовки бланка берём из шаблона, а не из ответа модели: даже если она
     придумает своё «Протокол совещания», документ напечатает утверждённое
     «ПРОТОКОЛ ПЕРЕГОВОРОВ». */
  const lh = letterheadOf(template);
  if (lh.doc_title) content.header.doc_title = lh.doc_title;
  if (lh.agenda_title) content.header.agenda_title = lh.agenda_title;

  /* Поля шапки конкретного шаблона (project, counterparty, customer…) живут в
     content_json.header, но normalizeContent знает только канон. Переносим их,
     чтобы данные не потерялись при сохранении и печати. */
  if (parsed && parsed.header && typeof parsed.header === 'object') {
    const known = new Set(Object.keys(content.header));
    for (const key of headerKeysOf(template)) {
      if (known.has(key)) continue;
      const v = asString(parsed.header[key], 300);
      if (v) content.header[key] = v;
    }
    /* Вакансия — не служебное поле шаблона, а основа вердикта: если модель
       вернула её в header, сохраняем всегда (в т.ч. когда шаблон свой ключ
       vacancy не объявлял). */
    if (!content.header.vacancy && parsed.header.vacancy) {
      content.header.vacancy = asString(parsed.header.vacancy, 300);
    }
  }

  /* Заключение ИИ по кандидату. Модель отдаёт его в ai_review; помечаем
     модель и время, чтобы в документе было видно происхождение вывода. */
  if (needsAiReview(template)) {
    const aiRaw = (parsed.ai_review && typeof parsed.ai_review === 'object') ? parsed.ai_review : {};
    const hasResumeText = !!String(resumeText || '').trim();
    const rv = normalizeAiReview({
      ...aiRaw,
      vacancy: aiRaw.vacancy || content.header.vacancy || '',
      /* resume_used решает СЕРВЕР, а не модель: только факт переданного текста.
         Иначе модель могла объявить сверку без резюме, и документ печатал
         «расхождений не найдено» там, где документа не было. */
      resume_used: hasResumeText,
      ...(hasResumeText ? {} : { mismatches: [], consistency: undefined }),
      model: result?.model || null,
      generated_at: new Date().toISOString()
    });
    content.ai_review = rv;
  } else {
    content.ai_review = null;
  }

  /* Метаданные резюме в контенте: экран и печать должны знать, что резюме
     приложено, не запрашивая полный текст. */
  if (String(resumeText || '').trim()) {
    content.resume = {
      used: true,
      chars: String(resumeText).length
    };
  }

  // Разделы шаблона должны присутствовать, даже если ИИ их пропустил:
  // человек должен увидеть всю структуру, а не только то, что модель сочла важным.
  const tplSections = template?.structure_json?.sections;
  if (Array.isArray(tplSections) && tplSections.length) {
    const byKey = new Map(content.sections.map((s) => [String(s.key), s]));
    const merged = tplSections.map((t, i) => {
      const key = String(t.key || `s${i + 1}`);
      const found = byKey.get(key);
      // Роль раздела задаёт шаблон: ИИ не должен решать, «вопрос» это или нет.
      const role = t.role === 'question' ? 'question' : 'plain';
      if (found) {
        return {
          ...found,
          key,
          role,
          title: asString(t.title, 200) || found.title
        };
      }
      return {
        key,
        title: asString(t.title, 200) || `Раздел ${i + 1}`,
        type: t.type === 'table' || t.type === 'text' ? t.type : 'list',
        role,
        items: []
      };
    });
    // Разделы, которых нет в шаблоне, но которые ИИ добавил, оставляем в конце:
    // лучше показать лишнее, чем потерять сказанное на встрече.
    const extra = content.sections.filter((s) => !tplSections.some((t) => String(t.key) === String(s.key)));
    content.sections = merged.concat(extra);
  }

  if (!content.header.title) {
    content.header.title = title || template?.title || 'Протокол';
  }

  return {
    content,
    model: result?.model || null,
    usage: result?.usage || null,
    raw
  };
}

module.exports = { draftProtocolFromText, parseJsonLoose };
