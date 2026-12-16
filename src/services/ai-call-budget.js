'use strict';
/**
 * ai-call-budget.js — сколько токенов просить под ответ и когда резать текст.
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * Разбор ведомости упирался в потолок ответа, а не в контекст. На тендере 2138
 * (675 позиций в 7 приложениях) 32k токенов не хватало: ответ обрывался в
 * finish_reason=length, позиции терялись на стыках добора (675 → 318 → 172).
 *
 * Контекст модели — 1M токенов, документы 318 тыс. символов = 8 % контекста.
 * Значит проблема была НЕ в размере входа, а в размере выхода и в том, что
 * нарезка включалась по размеру текста, а не по потребности в ответе.
 *
 * ── Как считаем ───────────────────────────────────────────────────────────
 * Вход: ожидаемое число позиций (оценка по строкам таблицы или слово модели).
 * Выход: сколько токенов нужно на JSON с позициями + обвязка.
 *
 * Правило простое: пока расчётный выход меньше предела модели — отдаём всю
 * ведомость одним вызовом; иначе режем на порции, которые точно влезают.
 */

const models = require('./ai-models');

/**
 * Токенов на одну позицию ДВ.
 *
 * ВАЖНО (измерено на реальных данных 12.11.2026, тендер #2138): одна позиция
 * в ответе модели — это в среднем 483 символа / 151 токен, потому что в ней
 * лежат name (до 200 симв.), objects[] с тегом/размером, tech_equip,
 * source_ref и method. Здесь стояло 50 — занижение в 3 раза, и бюджет
 * считал, что 673 позиции влезают в один вызов при пределе 128k.
 *
 * Из-за этого нарезка не включалась, модель обрывалась на фактическом пределе
 * провайдера (~46k токенов), и разбор давал 115 позиций из 673 вместо 673.
 * Значение измеряется скриптом tools/measure_position_size.js — если формат
 * позиции меняется, его надо перемерить.
 */
const TOKENS_PER_POSITION = 150;

/**
 * Во сколько раз модель может размножить строки ведомости.
 *
 * ── Почему (дефект 15.11.2026, тендер 2164) ───────────────────────────────
 * Одна строка сметы часто описывает НЕСКОЛЬКО работ: «Чистка теплообменника
 * поз. 314/2 — шт 7, труба Ø25х2х8000, шт 1148, S=605 м²». Модель честно
 * раскладывает это на несколько позиций — по аппаратам или по видам работ.
 *
 * На #2164 ведомость дала 103 строки, а модель вернула **368 позиций** —
 * в 3,6 раза больше. Бюджет считался по 103 × 150 = 15 450 токенов и решил
 * «влезает одним вызовом» при пределе 46 000. По факту нужно было ~55 000:
 * ответ оборвался, и вместо 368 позиций сохранилось 40.
 *
 * Коэффициент 3.5 — по фактическим замерам, а не «среднее по больнице»:
 * #2164 дал 3.6 (103 строки → 368 позиций), #2138 — 1.02 (673 → 685).
 * Берём почти верхний измеренный, чтобы крупная ведомость уходила в порции
 * даже на границе: при 2.5 на 103 строках выходило 42 700 из 46 000, и
 * система всё ещё считала «влезает» — а по факту ответ обрывался.
 */
const POSITION_EXPANSION_FACTOR = 3.5;

/**
 * Токенов на позицию для РАЗМЕРА ПОРЦИИ — только как СТАРТОВАЯ догадка.
 *
 * ВАЖНО: это НЕ измеренная истина и не должно решать судьбу разбора.
 * Размер порции подбирается на ходу: ответ прошёл — растёт, оборвался —
 * делится. Раньше здесь стояло 330 с одного тендера, и смена модели или
 * формата позиции делала число ложью (тихая потеря данных).
 *
 * Значение влияет только на ПЕРВЫЙ вызов. Если провайдер отдаёт меньше,
 * детект обрыва уменьшит порцию сам; если больше — размер вырастет.
 */
const TOKENS_PER_POSITION_PORTION = 300;

/** Обвязка ответа: summary, volume_summary, risks, mtr_suggestions, скобки JSON. */
const RESPONSE_OVERHEAD_TOKENS = 4000;

/** Минимальный запрос выхода: меньше — модель не успеет даже короткий ответ. */
const MIN_OUTPUT_TOKENS = 32_000;

/** Запас под промпт и системный текст при проверке контекста. */
const CONTEXT_SAFETY_TOKENS = 16_000;

/** Сколько символов примерно в одном токене (русский текст + JSON). */
const CHARS_PER_TOKEN = 3.2;

/**
 * Сколько токенов выхода нужно под ожидаемое число позиций.
 *
 * `expectedPositions` — это строки ВЕДОМОСТИ, а ответ модели содержит
 * ПОЗИЦИИ, которых обычно больше: одна строка сметы раскладывается на
 * несколько работ (по аппаратам или видам). На #2164 было 103 строки и
 * 368 позиций. Поэтому к ожиданию применяется коэффициент размножения —
 * иначе бюджет говорит «влезает», а ответ обрывается.
 *
 * @param {number} expectedPositions — строк ведомости
 * @returns {number}
 */
function neededOutputTokens(expectedPositions) {
  const n = Math.max(0, Number(expectedPositions) || 0);
  const expanded = Math.ceil(n * POSITION_EXPANSION_FACTOR);
  return Math.round(expanded * TOKENS_PER_POSITION + RESPONSE_OVERHEAD_TOKENS);
}

/**
 * Лимит выхода для конкретного вызова.
 *
 * @param {object} p
 * @param {number} p.expectedPositions — сколько позиций ждём
 * @param {string} [p.model] — id модели (предел берётся из каталога)
 * @returns {{ limit:number, needed:number, modelCap:number, fitsOneCall:boolean }}
 */
function outputLimit(p) {
  const o = p || {};
  const needed = neededOutputTokens(o.expectedPositions);
  const modelCap = models.maxOutputTokensFor(o.model);
  const limit = Math.min(modelCap, Math.max(MIN_OUTPUT_TOKENS, needed));
  return {
    limit,
    needed,
    modelCap,
    // Один вызов достаточен, если нужный выход не упирается в предел модели.
    fitsOneCall: needed <= modelCap
  };
}

/**
 * Влезает ли текст в контекст модели при заданном выходе.
 *
 * @param {object} p
 * @param {number} p.chars — длина текста в символах
 * @param {number} p.outputTokens — сколько просим на выход
 * @param {number} [p.contextTokens] — контекст модели (по умолчанию 1M)
 * @returns {{ fits:boolean, inputTokens:number, total:number, contextTokens:number }}
 */
function contextFit(p) {
  const o = p || {};
  const inputTokens = Math.ceil((Number(o.chars) || 0) / CHARS_PER_TOKEN);
  const contextTokens = Number(o.contextTokens) || 1_000_000;
  const total = inputTokens + (Number(o.outputTokens) || 0) + CONTEXT_SAFETY_TOKENS;
  return { fits: total <= contextTokens, inputTokens, total, contextTokens };
}

/**
 * Главное решение: отдавать одним вызовом или резать.
 *
 * Нарезка нужна только когда ответ не влезает в предел модели. Размер входа
 * при контексте 1M почти никогда не является причиной — 318 тыс. символов
 * это 8 % контекста.
 *
 * @param {object} p
 * @param {number} p.expectedPositions
 * @param {number} p.chars
 * @param {string} [p.model]
 * @param {number} [p.contextTokens]
 * @returns {{ chunk:boolean, reason:string, output:object, context:object }}
 */
function planCall(p) {
  const o = p || {};
  const output = outputLimit({ expectedPositions: o.expectedPositions, model: o.model });
  const context = contextFit({ chars: o.chars, outputTokens: output.limit, contextTokens: o.contextTokens });

  if (!output.fitsOneCall) {
    return {
      chunk: true,
      reason: `ответ не влезает: нужно ~${output.needed} токенов, предел модели ${output.modelCap}`,
      output,
      context
    };
  }
  if (!context.fits) {
    return {
      chunk: true,
      reason: `вход не влезает в контекст: ~${context.total} при ${context.contextTokens}`,
      output,
      context
    };
  }
  return { chunk: false, reason: 'влезает одним вызовом', output, context };
}

module.exports = {
  TOKENS_PER_POSITION,
  TOKENS_PER_POSITION_PORTION,
  RESPONSE_OVERHEAD_TOKENS,
  MIN_OUTPUT_TOKENS,
  neededOutputTokens,
  outputLimit,
  contextFit,
  planCall
};
