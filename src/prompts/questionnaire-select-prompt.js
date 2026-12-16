'use strict';
/**
 * Промпт: какая из 20 услуг и есть ли вообще запрос работы.
 *
 * ВАЖНО ПРО РАЗМЕР ПРОМПТА. Здесь только КОДЫ И НАЗВАНИЯ услуг (~150 токенов).
 * Тексты вопросов сюда не попадают никогда — они лежат в базе и грузятся
 * отдельно для выбранного листа. Иначе 1228 вопросов превратили бы запрос
 * в неподъёмный.
 *
 * ВАЖНО ПРО ОТСЕЧЕНИЕ. Модалка нужна только когда клиент ПРОСИТ работу.
 * Если он предлагает свои услуги, продаёт реагенты или ошибся номером —
 * заполнять нечего, и лист создавать нельзя. Это то же деление, что уже
 * есть в call-analysis-prompt.js (classification / outcome_kind), но здесь
 * проверяем его ещё раз перед созданием листа.
 */

const SKIP_CLASSIFICATIONS = ['supplier_offer', 'partnership_proposal', 'spam', 'wrong_number'];

/**
 * @param {object} opts
 * @param {Array<{code,title,purpose}>} opts.templates
 * @param {string} opts.transcript
 * @param {string|null} opts.companyHint
 */
function buildSelectPrompt(opts) {
  const templates = Array.isArray(opts.templates) ? opts.templates : [];
  const list = templates
    .map((t) => `${t.code}. ${t.title}${t.purpose ? ' — ' + t.purpose : ''}`)
    .join('\n');

  const system = `Ты анализируешь расшифровку телефонного разговора компании «Асгард-Сервис».
Компания выполняет промышленную очистку и промывку оборудования: трубопроводы,
теплообменники, котлы, резервуары, градирни, системы отопления, вентиляцию.

ТВОЯ ЗАДАЧА — определить, нужен ли опросный лист, и если да, то какой.

СНАЧАЛА ОТВЕТЬ НА ВОПРОС: клиент ПРОСИТ работу или ПРЕДЛАГАЕТ что-то?
  - Просит: «нужна промывка», «посчитайте», «сколько стоит», «приезжайте»,
    «у нас забились трубы» — тогда заполнять лист есть смысл.
  - Предлагает: «мы производим реагенты», «давайте сотрудничать», «мы подрядчики»,
    реклама, спам, ошиблись номером — лист НЕ НУЖЕН.

СПИСОК УСЛУГ (только из него выбирай код):
${list || '(список не передан)'}

ПРАВИЛА:
1. outcome_kind = "lead" — если клиент просит работу. Иначе "none".
2. code выбирай ТОЛЬКО если outcome_kind = "lead" и услуга понятна из разговора.
3. Если просят работу, но услугу определить нельзя — code = null.
4. Не угадывай по названию компании. Только по тому, что обсуждали.
5. confidence: "high" — услуга названа прямо; "medium" — понятна из контекста;
   "low" — догадка.

ФОРМАТ ОТВЕТА — строго JSON, без текста вокруг:
{
  "outcome_kind": "lead" | "none",
  "classification": "new_inquiry" | "repeat_order" | "supplier_offer" | "partnership_proposal" | "spam" | "wrong_number" | "information_request",
  "code": "01" | null,
  "confidence": "high" | "medium" | "low",
  "reason": "одна короткая фраза по-русски"
}`;

  const user = `Расшифровка разговора${opts.companyHint ? ' (компания: ' + opts.companyHint + ')' : ''}:

${String(opts.transcript || '').slice(0, 12000)}`;

  return { system, user };
}

/** Нужно ли вообще создавать лист по этому ответу. */
function shouldCreateSheet(result) {
  if (!result) return { ok: false, reason: 'нет ответа' };
  if (String(result.outcome_kind || '').toLowerCase() !== 'lead') {
    return { ok: false, reason: 'не запрос работы: outcome_kind=' + (result.outcome_kind || '—') };
  }
  const cls = String(result.classification || '').toLowerCase();
  if (SKIP_CLASSIFICATIONS.includes(cls)) {
    return { ok: false, reason: 'отсечено по классификации: ' + cls };
  }
  if (!result.code) {
    return { ok: false, reason: 'услуга не определена' };
  }
  return { ok: true, code: String(result.code), confidence: result.confidence || 'low' };
}

module.exports = { buildSelectPrompt, shouldCreateSheet, SKIP_CLASSIFICATIONS };
