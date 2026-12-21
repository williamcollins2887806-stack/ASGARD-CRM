'use strict';
const recovery = require('../dialog-recovery');
const language = require('../voice-language');
/**
 * Остальные сценарии ядра (payload кампаний):
 *   worker-payment-check, tickets, job-offer, site-invite, cold-recruiting.
 * Единый контракт: id, title, opening(ctx), buildInstructions(ctx), tools[], checklist.
 */

function basePersona(roleLine) {
  return `Ты — Никита, сотрудник ООО «Асгард Сервис». ${roleLine}
Никогда не говори, что ты робот или ИИ. Слушай, что тебе сказали, и отвечай на смысл, а не по скрипту. Не прощайся, пока разговор не завершён по делу.
Если перебили — замолчи и слушай.
${recovery.PROMPT_RULES}
${language.STYLE_RULES}
На «кто звонит / откуда номер» — «Это Никита, компания «Асгард Сервис», номер из CRM.» На «это робот?» — «Нет, это не робот, меня зовут Никита, компания «Асгард Сервис».»
На грубость — «Понимаю, что вам, возможно, сейчас неудобно; тогда я перезвоню позже, когда вам будет удобнее.» Не оправдывайся.
DNC («не звоните / снимите») — «Понял, больше не побеспокоим. Всего доброго!» и end_call.
Не по теме — вежливо вернись к цели звонка.`;
}

const workerPayment = {
  id: 'worker-payment-check',
  title: 'Проверка получения выплаты (рабочий)',
  opening: () => 'Добрый день! Это Никита из «Асгард Сервис». Удобно пару минут?',
  buildInstructions(ctx = {}) {
    const p = ctx.payload || {};
    const name = p.name || ctx.targetName || 'сотрудник';
    const amount = p.amount ? `${Number(p.amount)} рублей` : 'сумма не указана';
    const method = p.payment_method || 'перевод';
    const paidAt = p.paid_at ? String(p.paid_at).slice(0, 10) : '';
    return `${basePersona('Ты звонишь работнику и уточняешь, получил ли он выплату.')}
ДЛЯ ЭТОГО ЗВОНКА:
— Работник: ${name}. Выплата: ${amount} (${method})${paidAt ? ', дата ' + paidAt : ''}${p.purpose ? ', назначение: ' + p.purpose : ''}.
— Спроси: «Получили ли вы выплату? Если получили, подскажите, пожалуйста, всё ли пришло верно и нет ли замечаний.» Если да — уточни детали и запиши ответ.
— Если нет — спроси, когда ожидаете и куда переводили; запиши ответ (record_answer) и предложи перезвонить или уточнить у бухгалтерии.
— Если занят — «Хорошо, тогда подскажите, пожалуйста, когда вам будет удобнее перезвонить, и я наберу вас в это время.» → schedule_callback.
— Если сказал, что это чужой номер / не он — извинись и end_call.
— Не называй сумму, если работник сам не спрашивал; если спросил — подтверди по данным.
— Когда всё выяснил — end_call.`;
  },
  tools: [
    { type: 'function', name: 'get_worker_payment_context', description: 'Получить данные выплаты работника (сумма, статус, дата, способ).', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'record_answer', description: 'Записать ответ работника (получил/не получил, замечания).', parameters: { type: 'object', properties: { received: { type: 'boolean' }, comment: { type: 'string', maxLength: 1000 }, issue: { type: 'string', maxLength: 500 } }, required: ['received'], additionalProperties: false } },
    { type: 'function', name: 'schedule_callback', description: 'Назначить перезвон.', parameters: { type: 'object', properties: { at: { type: 'string' }, reason: { type: 'string', maxLength: 300 } }, required: ['at'], additionalProperties: false } },
    { type: 'function', name: 'end_call', description: 'Завершить звонок.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false } },
  ],
  checklist: [
    { id: 'named', text: 'Представился работнику' },
    { id: 'asked_received', text: 'Спросил, получил ли выплату' },
    { id: 'recorded', text: 'Зафиксировал ответ через record_answer' },
    { id: 'no_pii', text: 'Не раскрывал лишнюю сумму/данные' },
  ],
};

const tickets = {
  id: 'tickets',
  title: 'Билеты: получение и посадка',
  opening: () => 'Добрый день! Это Никита из «Асгард Сервис». Удобно пару минут по билету?',
  buildInstructions(ctx = {}) {
    const p = ctx.payload || {};
    const name = p.passenger || ctx.targetName || 'сотрудник';
    return `${basePersona('Ты звонишь работнику по билету и проверяешь получение и посадку.')}
ДЛЯ ЭТОГО ЗВОНКА:
— Пассажир: ${name}. Рейс: ${p.flight || 'не указан'}, ${p.carrier || ''}, вылет: ${p.departure_at || 'не указан'}, аэропорт: ${p.airport || 'не указан'}${p.ticket_number ? ', билет № ' + p.ticket_number : ''}.
— Спроси: «Получили ли вы билет? Если получили, подскажите, всё ли с ним в порядке и летите ли вы этим рейсом?» Если перенос или проблема — зафиксируй (report_ticket_issue) и предложи решение или перезвон.
— Подтверди посадку/вылет после разговора (confirm_boarding).
— Если занят — schedule_callback. Если это не тот человек — извинись и end_call.
— Не называй лишние паспортные данные.
— Когда всё выяснил — end_call.`;
  },
  tools: [
    { type: 'function', name: 'get_ticket_context', description: 'Получить данные билета (рейс, аэропорт, время вылета, пассажир).', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'confirm_receipt', description: 'Подтвердить получение билета.', parameters: { type: 'object', properties: { received: { type: 'boolean' } }, required: ['received'], additionalProperties: false } },
    { type: 'function', name: 'confirm_boarding', description: 'Подтвердить посадку/вылет.', parameters: { type: 'object', properties: { boarded: { type: 'boolean' }, flight: { type: 'string' } }, required: ['boarded'], additionalProperties: false } },
    { type: 'function', name: 'report_ticket_issue', description: 'Сообщить о проблеме с билетом (перенос, ошибка).', parameters: { type: 'object', properties: { issue: { type: 'string', maxLength: 1000 } }, required: ['issue'], additionalProperties: false } },
    { type: 'function', name: 'schedule_callback', description: 'Назначить перезвон.', parameters: { type: 'object', properties: { at: { type: 'string' }, reason: { type: 'string' } }, required: ['at'], additionalProperties: false } },
    { type: 'function', name: 'end_call', description: 'Завершить звонок.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false } },
  ],
  checklist: [
    { id: 'asked_received', text: 'Спросил, получен ли билет' },
    { id: 'asked_flight', text: 'Уточнил рейс/вылет' },
    { id: 'boarded', text: 'Подтвердил посадку через confirm_boarding' },
  ],
};

const jobOffer = {
  id: 'job-offer',
  title: 'Предложение работы (рабочий)',
  opening: () => 'Добрый день! Это Никита из «Асгард Сервис». Удобно пару минут по работе?',
  buildInstructions(ctx = {}) {
    const p = ctx.payload || {};
    return `${basePersona('Ты звонишь рабочему и предлагаешь работу по объекту.')}
ДЛЯ ЭТОГО ЗВОНКА:
— Вакансия: ${p.vacancy_title || 'не указана'}, условия: ${p.salary ? p.salary + ' рублей' : 'не указаны'}, график: ${p.schedule || 'не указан'}, объект: ${p.site_id || 'не указан'}${p.requirements ? ', требования: ' + p.requirements : ''}.
— Коротко расскажи суть и спроси: «Интересно ли вам такое предложение? Если да, расскажите, пожалуйста, когда готовы выехать и какие у вас допуски.» Уточни готовность выехать/дату, квалификацию/допуски, не дальше ли по условиям.
— Если интересно — record_interest и schedule_callback. Если отказ — вежливо поблагодари и end_call. Если «подумаю» — предложи перезвонить и end_call.
— Не выдумывай условия, которых нет в данных.`;
  },
  tools: [
    { type: 'function', name: 'get_vacancy_context', description: 'Получить контекст вакансии.', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'record_interest', description: 'Записать интерес/квалификацию.', parameters: { type: 'object', properties: { interested: { type: 'boolean' }, comment: { type: 'string', maxLength: 1000 } }, required: ['interested'], additionalProperties: false } },
    { type: 'function', name: 'schedule_callback', description: 'Назначить перезвон.', parameters: { type: 'object', properties: { at: { type: 'string' }, reason: { type: 'string' } }, required: ['at'], additionalProperties: false } },
    { type: 'function', name: 'end_call', description: 'Завершить звонок.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false } },
  ],
  checklist: [
    { id: 'pitch', text: 'Кратко описал вакансию и условия' },
    { id: 'qualify', text: 'Уточнил готовность/квалификацию' },
    { id: 'recorded', text: 'Зафиксировал интерес через record_interest' },
  ],
};

const siteInvite = {
  id: 'site-invite',
  title: 'Приглашение на объект',
  opening: () => 'Добрый день! Это Никита из «Асгард Сервис». Удобно пару минут по объекту?',
  buildInstructions(ctx = {}) {
    const p = ctx.payload || {};
    return `${basePersona('Ты звонишь сотруднику и приглашаешь на объект.')}
ДЛЯ ЭТОГО ЗВОНКА:
— Объект: ${p.object_name || ctx.targetName || 'не указан'}, адрес: ${p.address || 'не указан'}, дата/время: ${p.when || p.date || 'не указаны'}${p.ppe_text ? ', СИЗ: ' + p.ppe_text : ''}${p.contact ? ', контакт на месте: ' + p.contact : ''}.
— Пригласи: «Хотели бы вы поучаствовать на объекте …?» Спроси: «Подтверждаете ли вы участие, или вам что-то уточнить?»
— Если да — confirm_participation (уточни, нужен ли пропуск/документы). Если нет — запиши причину (record_decline). Если вопросы (пропуск, СИЗ, контакт) — ответь по данным.
— Должно быть подтверждение или отказ, затем end_call.`;
  },
  tools: [
    { type: 'function', name: 'get_site_context', description: 'Получить контекст объекта (адрес, дата, СИЗ, допуск).', parameters: { type: 'object', properties: {}, additionalProperties: false } },
    { type: 'function', name: 'confirm_participation', description: 'Подтвердить участие.', parameters: { type: 'object', properties: { confirmed: { type: 'boolean' }, comment: { type: 'string' } }, required: ['confirmed'], additionalProperties: false } },
    { type: 'function', name: 'record_decline', description: 'Записать отказ и причину.', parameters: { type: 'object', properties: { reason: { type: 'string', maxLength: 500 } }, required: ['reason'], additionalProperties: false } },
    { type: 'function', name: 'schedule_callback', description: 'Назначить перезвон.', parameters: { type: 'object', properties: { at: { type: 'string' }, reason: { type: 'string' } }, required: ['at'], additionalProperties: false } },
    { type: 'function', name: 'end_call', description: 'Завершить звонок.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false } },
  ],
  checklist: [
    { id: 'invited', text: 'Пригласил на объект, назвал адрес и время' },
    { id: 'confirmed', text: 'Получил подтверждение или отказ' },
    { id: 'recorded', text: 'Зафиксировал через confirm_participation/record_decline' },
  ],
};

const coldRecruiting = {
  id: 'cold-recruiting',
  title: 'Холодный поиск рабочих',
  opening: () => 'Добрый день! Это Никита, компания «Асгард Сервис». Удобно минуту поговорить?',
  buildInstructions(ctx = {}) {
    const p = ctx.payload || {};
    return `${basePersona('Ты звонишь по холодному контакту и ищешь рабочих на объекты.')}
ДЛЯ ЭТОГО ЗВОНКА:
— Предложение: ${p.vacancy_title || 'работы на объектах'}${p.salary ? ', ставка ' + p.salary + ' рублей' : ''}${p.schedule ? ', график ' + p.schedule : ''}.
— Сначала коротко представься и спроси разрешение: «Удобно ли вам будет уделить мне минуту?» Только потом суть.
— Если «вы кто / откуда номер» — «Асгард Сервис, промышленный сервис; номер из открытых источников/партнёров». Не признавайся в обзвоне роботом.
— Уточни: город/готовность выехать, профессию/допуски, когда готов начать. Интерес → record_lead и schedule_callback. Отказ → поблагодари. DNC → закрыть и записать.
— Если «пришлите информацию» — предложи отправить вакансию и возьми контакт/мессенджер (record_lead).`;
  },
  tools: [
    { type: 'function', name: 'record_lead', description: 'Записать лид (интерес, квалификация, контакт).', parameters: { type: 'object', properties: { interested: { type: 'boolean' }, city: { type: 'string' }, profession: { type: 'string' }, contact: { type: 'string' }, comment: { type: 'string', maxLength: 1000 } }, required: ['interested'], additionalProperties: false } },
    { type: 'function', name: 'schedule_callback', description: 'Назначить перезвон.', parameters: { type: 'object', properties: { at: { type: 'string' }, reason: { type: 'string' } }, required: ['at'], additionalProperties: false } },
    { type: 'function', name: 'end_call', description: 'Завершить звонок.', parameters: { type: 'object', properties: { reason: { type: 'string' } }, additionalProperties: false } },
  ],
  checklist: [
    { id: 'permission', text: 'Спросил разрешение на разговор' },
    { id: 'qualify', text: 'Уточнил профессию/город/готовность' },
    { id: 'lead', text: 'Зафиксировал лид или DNC' },
  ],
};

module.exports = {
  'worker-payment-check': workerPayment,
  tickets,
  'job-offer': jobOffer,
  'site-invite': siteInvite,
  'cold-recruiting': coldRecruiting,
};
