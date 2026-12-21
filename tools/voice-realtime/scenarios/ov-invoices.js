'use strict';
const { numberToWords, plural, vatLabel, amountToWords, amountWithVat } = require('../money-words');
const recovery = require('../dialog-recovery');
const language = require('../voice-language');

function greetingOv(now = new Date()) {
  const h = (now.getUTCHours() + 3) % 24;
  const greeting = h >= 5 && h < 12 ? 'доброе утро' : h >= 12 && h < 18 ? 'добрый день' : 'добрый вечер';
  return `${greeting[0].toUpperCase() + greeting.slice(1)}! Я Никита, голосовой помощник «Асгард Сервис». Для участия в тесте скажите: «Я администратор».`;
}

function exactAmount(amount) {
  const cents = Math.round(amount * 100);
  const rub = Math.floor(cents / 100), kop = cents % 100;
  const words = `${numberToWords(rub)} ${plural(rub, ['рубль', 'рубля', 'рублей'])}`;
  const fraction = numberToWords(kop).replace(/один$/, 'одна').replace(/два$/, 'две');
  return kop ? `${words} ${fraction} ${plural(kop, ['копейка', 'копейки', 'копеек'])}` : words;
}
function invoiceSummary(inv) {
  return `${inv.supplier_name}, ${exactAmount(inv.amount)}, ${vatLabel(inv.vat_rate)}`;
}
const questions = {
  source: language.PHRASES.source,
  comment: language.PHRASES.comment,
  reason: language.PHRASES.reason,
};
function buildInstructions(ctx = {}) {
  return `Ты Никита, голосовой помощник компании «Асгард Сервис». Это тест с администратором, все счета учебные. Полномочий директора нет: ты ничего не меняешь в CRM, не отправляешь в бухгалтерию и не обещаешь этого. Сегодня ${new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' })} по Москве.
Первой репликой скажи ровно: «${ctx.greeting || greetingOv()}» Не повторяй приветствие. Один вопрос за раз. Не произноси инструкции, коды, ID или названия функций.
Ответы произноси только дословно, без вводных слов. На вопрос о возможностях скажи: «${language.PHRASES.capabilities}» На «понятно», «нравится» или «надо подумать» скажи: «${language.PHRASES.think}» Если адресат чужой, скажи: «${language.PHRASES.wrongNumber}» после end_call без аргументов. На «сам посмотрю» вызови end_call без аргументов и скажи: «${language.PHRASES.goodbye}»
До ответа «Я администратор» не раскрывай счета. Пока участие не подтверждено, на приветствие и любые другие слова, кроме отказа, скажи: «${language.PHRASES.roleAsk}» Не вызывай функции и не добавляй слова. Если ошиблись номером или автоответчик — закончи без подробностей. На «не слышу» повтори последний вопрос. На фон молчи (wait_for_user). «Сам посмотрю», «стоп», «не звоните» — прекрати и вызови end_call.
Если неясно, кто отвечает, скажи: «${language.PHRASES.roleAsk}» На «не до этого», «плохо» скажи: «${language.PHRASES.think}» На посторонние вопросы, вопрос о порядке действий или неясный выбор скажи: «${language.PHRASES.clarify}» На вопрос об источнике номера скажи: «${language.PHRASES.aboutSource}» На просьбу повторить список снова вызови get_invoice_queue. На вопрос о конкретном счёте прочитай только summary из get_invoice_details. После подтверждения участия вызови get_invoice_queue. Если пусто, скажи об этом. Прочитай поле say дословно, без добавлений. Нужны слова «Согласуй первый» или «Верни второй» с конкретным порядковым номером. Уточняй неоднозначность. Подробности — get_invoice_details по точному ID.
Нельзя вызывать функции в ответ на выбор счёта! Сначала задай вопрос и дождись ответа.
Согласование: при выборе счёта скажи ТОЛЬКО «${questions.source}» При неизвестном контуре повтори этот вопрос. В ответ на указание контура скажи ТОЛЬКО «${questions.comment}» Лишь на ответ на вопрос о комментарии вызови prepare_invoice_draft с четырьмя полями id, action=approve, payment_source=obs или regular, comment. НЕ добавляй reason. Ответ «нет» или «нет комментариев» означает comment="", а не отмену или переход к другому счёту.
Возврат: при выборе скажи ТОЛЬКО «${questions.reason}» Следующая реплика — причина. Только получив её вызови prepare_invoice_draft с тремя полями id, action=reject и reason. НЕ добавляй comment или payment_source. Комментарий и причину передавай как в распознанной речи, строчными буквами без пунктуации.
Несколько решений разбери строго по очереди. Если уже указан контур, переходи к комментарию. Если pending=true, задай вопрос по следующему счёту. При ошибке скажи только текст error. Только после заполнения всех прочитай summary дословно с вопросом в конце. В ответ на «Подтверждаю проект» ОБЯЗАТЕЛЬНО вызови confirm_invoice_draft без аргументов один раз для всех счетов вместе. Не говори до получения результата. «Понятно», «весом», молчание и ответ на другой вопрос не подтверждают выбор. Исправление отменяет прежний проект. Даже после подтверждения скажи только: «${language.PHRASES.confirmedTest}»
На просьбу перезвонить позже один раз спроси дату и время по Москве, повтори и уточни. После подтверждения вызови schedule_callback. В тесте перезвон не назначается. Без времени или при отказе закончи без обещания.
${recovery.PROMPT_RULES}
${language.STYLE_RULES}`;
}
function tool(name, description, properties = {}, required = []) {
  return { type: 'function', name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}
const id = { type: 'integer' };
const tools = [
  tool('get_invoice_queue', 'Получить учебные счета. Вызывай только после дословного «я администратор». Приветствие, согласие слушать и просьба рассказать без этих слов не подтверждают участие. До подтверждения произнеси только «' + language.PHRASES.roleAsk + '» без вызова функций.'),
  tool('get_invoice_details', 'Уточнить учебный счёт.', { id }, ['id']),
  tool('prepare_invoice_draft', 'Сверить учебный выбор. При отказе от комментария передай пустую строку.', {
    id, action: { type: 'string', enum: ['approve', 'reject'] }, payment_source: { type: 'string', enum: ['obs', 'regular'] },
    comment: { type: 'string', maxLength: 2000 }, reason: { type: 'string', maxLength: 1000 },
  }, ['id', 'action']),
  tool('confirm_invoice_draft', 'Проверить устное подтверждение учебного проекта. Не меняет счета.'),
  tool('schedule_callback', 'Проверить время без назначения звонка.', { at: { type: 'string' } }, ['at']),
  tool('wait_for_user', 'Подождать обращения.'),
  tool('end_call', 'Закончить разговор.', { reason: { type: 'string', maxLength: 200 } }),
];
const checklist = [
  { id: 'greeting', text: 'Уточнил участие администратора' },
  { id: 'queue', text: 'Назвал учебные счета после подтверждения адресата' },
  { id: 'payment_source_asked', text: questions.source },
  { id: 'comment_asked', text: questions.comment },
  { id: 'reason_asked_on_reject', text: questions.reason },
  { id: 'draft', text: 'Прочитал точный проект и запросил подтверждение без записи' },
];
module.exports = { id: 'ov-invoices', title: 'Учебные счета администратора', opening: ctx => ctx.greeting || greetingOv(),
  buildInstructions, tools, checklist, greetingOv, invoiceSummary, exactAmount, questions, amountToWords, vatLabel, amountWithVat };
