/**
 * auto-reply-templates.js — тексты автоответов клиенту (D-448).
 *
 * Вынесено из `crm-mailer.js` отдельным модулем по двум причинам:
 *  1. Тест обязан проверять ПОВЕДЕНИЕ (подставили параметры → прочитали текст),
 *     а `crm-mailer` тянет пул БД и в статическом тесте падает без DB_PASSWORD.
 *  2. Шаблон — это то, что читает клиент, поэтому он должен быть проверяем
 *     без поднятия SMTP/БД.
 *
 * ПРАВИЛО D-448: текст говорит только то, что реально произошло.
 * Раньше при любом раскладе уходило «Заявка №{applicationId} создана», где
 * applicationId — id `inbox_applications`, а не карточки. Клиент письма #5877
 * получил «Заявка №57 создана», хотя его запрос ушёл в чужую #1025.
 */
'use strict';

const AUTO_REPLY_TEMPLATES = {
  corporate_received: (params) => {
    // linked — письмо добавлено к существующей заявке (клиент уже в работе),
    // иначе создана новая. Без id заявки — нейтральная формулировка.
    const linked = !!(params && params.linked);
    const ptId = params && params.preTenderId;
    const numberLine = ptId
      ? (linked
        ? `Ваш запрос добавлен к заявке №${ptId} (клиент уже в работе).\n`
        : `Заявка №${ptId} создана из вашего письма.\n`)
      : 'Ваш запрос принят в работу.\n';
    return {
      subjectPrefix: 'Re: ',
      text: 'Здравствуйте!\n\n' +
        numberLine +
        (params && params.aiSummary
          ? `Сводка разбора: ${params.aiSummary}\n`
          : 'Сводка разбора будет добавлена после анализа.\n') +
        '\nЕсли что-то распознано неверно — ответьте в этой же ветке.\n\n' +
        '— АСГАРД CRM'
    };
  },
  external_received: () => ({
    subjectPrefix: 'Re: ',
    text: 'Здравствуйте!\n\n' +
      'Спасибо за обращение! Ваш запрос принят, мы свяжемся с вами в течение рабочего дня.\n\n' +
      '— АСГАРД'
  }),
  // mode='assigned' / mode='rejected' — не клиентские автоответы на входящее письмо.
  // Назначение РП на просчёт: письмо шлётся из tender-assign-notify (sendAssignEmail), не отсюда.
  // rejected — отдельная логика в inbox_applications_ai.js (POST /:id/reject).
  assigned: null,
  rejected: null
};

module.exports = { AUTO_REPLY_TEMPLATES };
