'use strict';
/**
 * Разбор возвращённого клиентом опросного листа.
 *
 * СЦЕНАРИЙ. Мы отправили DOCX письмом. Клиент заполнил пустые поля и вернул
 * файл ответом. Нужно вытащить ответы и положить в лист.
 *
 * ПОЧЕМУ НЕ ПРОСТО ПАРСИТЬ ТАБЛИЦУ. Клиент может:
 *   - заполнить наш DOCX (таблица сохраняется);
 *   - ответить письмом текстом «1. Да, 2. Паровая»;
 *   - прислать скан (тогда текстового слоя нет — ручной ввод).
 * Поэтому работаем через текст + LLM: модель сопоставляет вопросы с ответами
 * устойчивее, чем регулярки по XML.
 *
 * ВАЖНО: разбор не затирает то, что уже заполнено оператором. Он идёт через
 * тот же mergeAiAnswers: пустое заполняется, расхождение помечается.
 */

const store = require('./questionnaire-store');

/**
 * Сопоставить текст возврата с вопросами листа.
 *
 * @param {object} opts
 * @param {object} opts.aiProvider
 * @param {object} opts.template
 * @param {string} opts.extractedText — текст из DOCX/PDF (extractTextFromFile)
 * @returns {Promise<{answers: object, uncertain: string[]}>}
 */
async function parseReturnedText(opts) {
  const { aiProvider, template, extractedText } = opts;
  if (!extractedText || String(extractedText).trim().length < 20) {
    return { answers: {}, uncertain: [], error: 'пустой текст возврата' };
  }

  // Список вопросов: модель должна вернуть ответы ПО НОМЕРАМ/ТЕКСТУ,
  // а мы переведём в qid. Так надёжнее: клиент мог перемешать порядок.
  const questions = [];
  for (const b of template.blocks || []) {
    for (const it of b.items || []) {
      if (it.kind === 'note') continue;
      questions.push({ qid: it.qid, q: it.text, type: it.kind, choices: it.options || null });
    }
  }

  const system = `Ты разбираешь заполненный клиентом опросный лист.
Ниже — список вопросов и текст файла, который вернул клиент.

ЗАДАЧА: для каждого вопроса найди ответ клиента. Только то, что он написал.
Не додумывай и не переформулируй.

ВОПРОСЫ (JSON):
${JSON.stringify(questions)}

ПРАВИЛА:
1. Если ответа на вопрос в тексте НЕТ — не включай его в ответ.
2. Если клиент ответил не по порядку — сопоставляй по смыслу вопроса.
3. Для type=choice верни РОВНО один вариант из choices, слово в слово.
   Если клиент написал свой вариант вне списка — оставь как написал и
   поставь confident=false.
4. Короткое значение, как в анкете. Не пересказывай.
5. Пустые прочерки «____», «не заполнено», «—» — это НЕ ответ.

ФОРМАТ — строго JSON:
{
  "answers": {
    "b0q0": { "value": "ООО Теплосеть", "confident": true }
  },
  "uncertain": []
}`;

  const user = `Текст возвращённого файла:\n\n${String(extractedText).slice(0, 24000)}`;

  const completeFn = aiProvider.completeAnalytics || aiProvider.complete || aiProvider;
  let raw = null;
  try {
    const res = await completeFn({
      system,
      messages: [{ role: 'user', content: user }],
      maxTokens: 5000,
      temperature: 0.1,
      model: process.env.QUESTIONNAIRE_MODEL || process.env.CALL_ANALYSIS_MODEL || 'yandex-pro',
      reasoning: { enabled: false },
    });
    const text = typeof res === 'string' ? res : (res && (res.text || res.content)) || '';
    raw = parseJsonLoose(text);
  } catch (e) {
    return { answers: {}, uncertain: [], error: e.message };
  }

  if (!raw || !raw.answers) return { answers: {}, uncertain: [], error: 'не разобрал ответ модели' };

  // Нормализуем так же, как автозаполнение: только валидные qid и варианты.
  const fillPrompt = require('../prompts/questionnaire-fill-prompt');
  const answers = fillPrompt.normalizeAnswers(raw, template);
  return { answers, uncertain: raw.uncertain || [] };
}

function parseJsonLoose(text) {
  const s = String(text || '').trim();
  try { return JSON.parse(s); } catch (_) {}
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch (_) {} }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {} }
  return null;
}

/**
 * Применить разобранный возврат к листу.
 * Пустое заполняется, расхождение с тем, что уже есть — помечается.
 */
async function applyReturned(db, fillId, parsed, { sourceFile } = {}) {
  const { rows } = await db.query('SELECT * FROM questionnaire_fills WHERE id = $1', [fillId]);
  if (!rows.length) throw new Error('Лист не найден');
  const fill = rows[0];

  const res = await store.applyAiAnswers(db, fillId, parsed.answers, {});

  await db.query(
    `UPDATE questionnaire_fills
        SET status = 'returned',
            returned_at = NOW(),
            filled_via = 'client',
            file_path = COALESCE($2, file_path),
            updated_at = NOW()
      WHERE id = $1`,
    [fillId, sourceFile || null]
  );

  return {
    fillId,
    filled: res.changed,
    conflicts: res.conflictsAdded,
    uncertain: parsed.uncertain || [],
  };
}

/**
 * Найти лист, ожидающий возврата, по адресу отправителя.
 * Используется обработчиком входящей почты.
 */
async function findAwaitingReturn(db, fromEmail) {
  if (!fromEmail) return null;
  const { rows } = await db.query(
    `SELECT * FROM questionnaire_fills
      WHERE status = 'sent'
        AND LOWER(sent_to) = LOWER($1)
      ORDER BY sent_at DESC
      LIMIT 1`,
    [String(fromEmail).trim()]
  );
  return rows[0] || null;
}

module.exports = { parseReturnedText, applyReturned, findAwaitingReturn, parseJsonLoose };
