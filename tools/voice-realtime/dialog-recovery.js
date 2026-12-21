'use strict';
/**
 * Восстановление диалога при непонимании — общая механика для всех голосовых
 * сценариев Никиты (пилот, сценарии с моделью, будущие обзвоны).
 *
 * Тексты переспросов живут в одном месте — voice-language.js, чтобы стиль
 * речи не расходился между модулями. Здесь — только распознавание интентов
 * и выбор контекстной фразы под шаг диалога.
 *
 * Правила:
 *   - «не расслышал / не понял / повторите» — переспросить по сути текущего шага,
 *     а не шаблонной фразой;
 *   - услышали часть фразы и догадались о смысле — НЕ применять догадку сразу:
 *     спросить «Правильно ли я понял, что…?» и дождаться явного «да»;
 *   - «нет» — сбросить догадку и уточнить заново;
 *   - молчание/неясный ответ при нерешённой догадке — повторить проверку.
 */

const language = require('./voice-language');
const { PHRASES } = language;

const norm = text => String(text || '').toLowerCase().replace(/ё/g, 'е').replace(/[^а-яa-z0-9]+/g, ' ').trim();

const CLARIFY_RE = /^(?:я )?(?:не расслышал[аи]?|не понял[аи]?|не понимаю|не слышу|плохо слышно|плохо слышал[аи]?|не разобрал[аи]?|повтори(?:те)?|повтори ещё раз|повторите ещё раз|ещё раз|простите|прошу прощения|извините|не то|кажется не то|вы уверены|не уверен[а]?|сомневаюсь|не понял[а]? вопрос|что|а|как|что вы сказали|что сказали)$/;
const YES_RE = /^(?:да|ага|угу|верно|правильно|точно|именно так|именно|подтверждаю|да правильно|да верно|да именно так|да точно|всё верно|все верно)$/;
const NO_RE = /^(?:нет|неа|не правильно|неверно|не так|другое|не то|не совсем|нет не так|нет не правильно|нет неверно)$/;
const DONT_KNOW_RE = /^(?:не знаю|пока не знаю|не уверен[а]?|не могу сказать|затрудняюсь|пока нет|не сейчас|не готов[а]?)$/;

// Шаг диалога -> контекстный переспрос (тексты — из voice-language.js).
const STEP_PHRASES = Object.freeze({
  role: PHRASES.roleNotHeard,
  choice: PHRASES.notHeardChoice,
  source: PHRASES.notHeardSource,
  comment: PHRASES.notHeardComment,
  reason: PHRASES.notHeardReason,
  confirm: PHRASES.notHeardConfirm,
  callbackTime: PHRASES.notHeardCallback,
  callbackBadTime: PHRASES.callbackBadTime,
  generic: PHRASES.notHeardGeneric,
});

function isClarifyRequest(text) { return CLARIFY_RE.test(norm(text)); }
function isConfirmYes(text) { return YES_RE.test(norm(text)); }
function isConfirmNo(text) { return NO_RE.test(norm(text)); }
function isDontKnow(text) { return DONT_KNOW_RE.test(norm(text)); }

/** Контекстный переспрос для текущего шага диалога. */
function clarifyReply(step) {
  return STEP_PHRASES[step] || STEP_PHRASES.generic;
}

/** Вопрос-проверка догадки. Догадка не применяется до явного «да». */
function guessQuestion(clause) {
  return language.guessQuestion(clause);
}

/** Переспрос, пока догадка не подтверждена и не опровергнута. */
function clarifyGuess(question) {
  return `${question} Ответьте, пожалуйста, «да» или «нет».`;
}

/** Правила для промптов сценарных инструкций (модель ведёт диалог сама). */
const PROMPT_RULES = `Если не расслышал или не понял реплику — скажи об этом и переспроси по сути текущего вопроса, не выдумывай ответ.
Если услышал только часть фразы и догадался о смысле — не действуй сразу: спроси «Правильно ли я понял, что…?» и дождись явного «да». На «нет» уточни заново.`;

module.exports = {
  norm,
  PHRASES,
  PROMPT_RULES,
  isClarifyRequest,
  isConfirmYes,
  isConfirmNo,
  isDontKnow,
  clarifyReply,
  guessQuestion,
  clarifyGuess,
};
