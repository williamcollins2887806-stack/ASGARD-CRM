'use strict';
/**
 * Промпт: заполнить поля ОДНОГО листа по расшифровке разговора.
 *
 * РАЗМЕР. Сюда попадают вопросы только выбранного листа (56-75 штук,
 * ~2000-3000 токенов). Не 1228 вопросов всех листов — это было бы и дорого,
 * и бессмысленно: половина вопросов не про эту услугу.
 *
 * ГЛАВНЫЕ ПРАВИЛА (из них складывается доверие к автозаполнению):
 *   1. Не выдумывать. Нет ответа в разговоре — поле пустое.
 *   2. Короткое значение, не пересказ. «4» лучше, чем «клиент сказал, что
 *      у него четыре котла».
 *   3. Для choice — только вариант из списка. Иначе поле невалидно.
 *   4. Цитата обязательна: оператор должен видеть основание.
 *   5. Уверенность. Если сомневаешься — confident=false, поле не применится.
 */

/**
 * Компактное описание вопросов: только то, что нужно модели.
 * Полный объект вопроса (с блоком, индексом) раздувает промпт впустую.
 */
function compactQuestions(template) {
  const out = [];
  for (const b of template.blocks || []) {
    for (const it of b.items || []) {
      if (it.kind === 'note') continue;
      const q = { qid: it.qid, q: it.text, type: it.kind };
      if (it.kind === 'choice' && Array.isArray(it.options)) {
        q.choices = it.options;
      }
      if (it.kind === 'table') q.note = 'таблица, верни массив объектов';
      out.push(q);
    }
  }
  return out;
}

/**
 * @param {object} opts
 * @param {object} opts.template — {code,title,blocks}
 * @param {string} opts.transcript
 * @param {object} opts.currentAnswers — что уже введено (чтобы ИИ не тратил силы)
 */
function buildFillPrompt(opts) {
  const template = opts.template || {};
  const questions = compactQuestions(template);
  const current = opts.currentAnswers || {};

  // Уже заполненные не исключаем: ИИ должен увидеть их и, если расходится,
  // сказать об этом — расхождение показываем оператору, а не молчим.
  const filledHints = Object.keys(current)
    .filter((k) => current[k] != null && String(current[k]).trim() !== '')
    .map((k) => `  ${k}: ${String(current[k]).slice(0, 120)}`)
    .join('\n');

  const qJson = JSON.stringify(questions, null, 0);

  const system = `Ты заполняешь опросный лист «${template.title || ''}» по расшифровке
телефонного разговора компании «Асгард-Сервис» с клиентом.

ЗАДАЧА: вытащить из разговора ответы на вопросы листа. Только то, что
реально прозвучало. Не додумывать, не оценивать, не советовать.

ВОПРОСЫ (JSON):
${qJson}

ЖЁСТКИЕ ПРАВИЛА:
1. Нет ответа в разговоре — НЕ включай поле в ответ вообще. Пустое лучше
   выдуманного.
2. Значение — КОРОТКОЕ, как в анкете. «4» или «4 котла», а не «клиент
   упомянул, что на объекте установлено четыре котла».
3. type=choice — верни РОВНО один вариант из choices, слово в слово.
4. type=num — верни число без единиц измерения.
5. type=table — верни массив объектов, ключи — названия колонок.
6. quote — обязателен: короткая фраза из разговора, на которой основан
   ответ (до 100 символов, дословно).
7. confident=false, если ответ косвенный или из оговорки. Такое поле
   оператор увидит как предложение, а не как факт.
8. Если в разговоре ЧИСЛО названо словами («в двадцать втором»), переведи
   в цифры и укажи это в quote как есть.
9. Не пиши в поля наши внутренние термины, цены и сроки, которых клиент
   не называл.

${filledHints ? 'УЖЕ ЗАПОЛНЕНО ОПЕРАТОРОМ (не переписывай, но если разговор\nпротиворечит — всё равно верни свой вариант с confident=true, система\nпокажет расхождение):\n' + filledHints : ''}

ФОРМАТ ОТВЕТА — строго JSON, без текста вокруг:
{
  "answers": {
    "b0q0": { "value": "ООО Теплосеть", "quote": "мы Теплосеть из Кирова", "confident": true }
  },
  "uncertain": ["b2q5"]
}`;

  const user = `Расшифровка разговора:

${String(opts.transcript || '').slice(0, 24000)}`;

  return { system, user };
}

/** Приводим ответ модели к формату {qid: {value, quote, confident}}. */
function normalizeAnswers(raw, template) {
  const valid = new Set();
  for (const b of template.blocks || []) {
    for (const it of b.items || []) {
      if (it.kind !== 'note') valid.add(it.qid);
    }
  }
  const byQid = {};
  for (const b of template.blocks || []) {
    for (const it of b.items || []) byQid[it.qid] = it;
  }

  const out = {};
  const answers = (raw && raw.answers) || {};
  for (const [qid, v] of Object.entries(answers)) {
    if (!valid.has(qid)) continue;                    // вопроса нет в листе
    const item = byQid[qid];
    let value = v && typeof v === 'object' && 'value' in v ? v.value : v;
    const quote = v && typeof v === 'object' ? (v.quote || null) : null;
    const confident = v && typeof v === 'object' ? v.confident !== false : true;

    if (value == null) continue;
    if (typeof value === 'string') value = value.trim();
    if (value === '') continue;

    // choice: оставляем только точное попадание в список вариантов.
    if (item.kind === 'choice' && Array.isArray(item.options)) {
      const exact = item.options.find((o) => String(o).trim() === String(value).trim());
      if (!exact) {
        // нечёткое совпадение: «энергетика» -> «Энергетика, ТЭЦ, ГРЭС»
        const low = String(value).toLowerCase();
        const fuzzy = item.options.find((o) => String(o).toLowerCase().includes(low)
          || low.includes(String(o).toLowerCase().split(',')[0].trim()));
        if (!fuzzy) continue;                          // невалидный вариант — выкидываем
        value = fuzzy;
      } else {
        value = exact;
      }
    }

    // num: вытаскиваем число из строки вида «4 котла»
    if (item.kind === 'num' && typeof value === 'string') {
      const m = value.replace(',', '.').match(/-?\d+(\.\d+)?/);
      if (m) value = m[0];
    }

    out[qid] = { value, quote, confident };
  }
  return out;
}

module.exports = { buildFillPrompt, normalizeAnswers, compactQuestions };
