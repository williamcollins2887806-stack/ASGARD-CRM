'use strict';
/**
 * Промпт: написать письмо-напоминание по обещанию клиента.
 *
 * ЗАЧЕМ ИИ, А НЕ ШАБЛОН. Шаблон писал «был звонок от «Нижегородский
 * автокомпонент», обещали документы» — сухо и без сути. Человек, получив
 * такое письмо, всё равно лезет в карточку звонка вспоминать, о чём была речь.
 *
 * ИИ читает: расшифровку этого звонка, резюме, карточку клиента и ВСЕ
 * связанные звонки по этому клиенту. Из этого пишет короткое письмо, где
 * сразу понятно: кто, о чём говорили, чего ждали, что не пришло, что делать.
 *
 * ЖЁСТКИЕ ПРАВИЛА:
 *   - не выдумывать факты и цифры;
 *   - не обещать от лица клиента того, чего он не говорил;
 *   - короткое деловое письмо, не эссе;
 *   - без канцелярита и ИИ-штампов («важно отметить», «в рамках», «таким образом»).
 */

/**
 * @param {object} opts
 * @param {object} opts.promise — строка promised_inbound
 * @param {object|null} opts.call — строка call_history (transcript, ai_summary, ai_lead_data)
 * @param {Array} opts.relatedCalls — другие звонки этого клиента
 * @param {object|null} opts.preTender — заявка
 * @param {string|null} opts.ownerName — кто говорил с клиентом
 */
function buildRemindPrompt(opts) {
  const p = opts.promise || {};
  const call = opts.call || {};
  const related = Array.isArray(opts.relatedCalls) ? opts.relatedCalls : [];
  const pt = opts.preTender || null;

  // Расшифровку режем: нужна суть разговора, а не протокол на 20 тысяч знаков.
  const transcript = String(call.transcript || '').slice(0, 8000);
  const summary = String(call.ai_summary || '').slice(0, 1500);

  const relatedBlock = related.length
    ? related.slice(0, 5).map((c, i) => {
      const when = c.started_at || c.created_at;
      const d = when ? new Date(when).toLocaleDateString('ru-RU') : '—';
      return `  ${i + 1}. ${d}: ${String(c.ai_summary || c.summary || '').slice(0, 300)}`;
    }).join('\n')
    : '  (других звонков от этого клиента нет)';

  const ptBlock = pt
    ? [
      `Заявка #${pt.id}, статус «${pt.status || '—'}»`,
      pt.work_title ? `Тема: ${pt.work_title}` : null,
      pt.customer_name ? `Клиент: ${pt.customer_name}` : null,
    ].filter(Boolean).join('\n')
    : 'Заявки нет';

  const kindWords = {
    docs: 'документы (ТЗ, ведомость, схемы)',
    request: 'запрос на участие / приглашение',
    email: 'письмо',
    other: 'материалы',
  };
  const what = kindWords[p.expect_kind] || 'материалы';

  const whenPromised = p.promised_at
    ? new Date(p.promised_at).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow',
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit',
    })
    : '—';

  const system = `Ты деловой ассистент компании «Асгард-Сервис» (промышленная очистка
и промывка оборудования). Пишешь сотруднику короткое служебное письмо.

СИТУАЦИЯ. ${whenPromised} (МСК) был звонок с клиентом. Клиент обещал
направить ${what} на почту. Ничего не пришло, заявки нет. Сотрудник должен
перезвонить и выяснить.

ТВОЯ ЗАДАЧА — написать письмо сотруднику. Не клиенту.

СТРУКТУРА (ровно 4–6 коротких абзацев, без заголовков):
1. Одна строка: когда был звонок, с кем, от какой организации.
2. О чём говорили — 1–2 предложения по существу из расшифровки. Конкретно:
   что за объект, какая работа, что обсуждали.
3. Что именно обещали прислать — своими словами, но точно по факту.
4. Что не пришло за прошедшее время и что это блокирует (например «без ТЗ
   не посчитать»).
5. Что сделать: перезвонить, номер.
6. Если из разговора понятна важность или срок — упомянуть одной фразой.

ЖЁСТКИЕ ПРАВИЛА:
- НЕ выдумывай факты, цифры, названия оборудования, сроки, суммы.
  Пиши только то, что есть в расшифровке и карточке ниже.
- ПРОВЕРЬ, ЧТО РАЗГОВОР БЫЛ С КЛИЕНТОМ, А НЕ ВНУТРИ КОМПАНИИ.
  Признаки внутреннего разговора: вызываемый номер — телефон сотрудника;
  в разговоре звучит наша компания («Асгард-Сервис») как СВОЯ для клиента;
  имя контакта совпадает или почти совпадает с нашим сотрудником
  («Хас Александр» / «Хосе Александр»); собеседник говорит «звоню вам»,
  «до вас дозвонился», «у вас узнать». Если это так — верни
  {"skip": true, "reason": "внутренний разговор"} вместо письма.
- Если названная компания похожа на нашу («Оазгард», «Азгард», «Asgard») —
  это почти наверняка искажение распознавания речи. НЕ пиши такое письмо,
  верни {"skip": true, "reason": "название похоже на нашу компанию"}.
- НЕ используй канцелярит и штампы: «важно отметить», «в рамках»,
  «таким образом», «в свою очередь», «является», «осуществляется»,
  «данный», «необходимо отметить».
- НЕ пиши «уважаемый», «прошу обратить внимание», «довожу до сведения».
- Пиши по-русски, живым деловым языком, как коллега коллеге.
- Номер телефона приводи в формате для набора.
- Никаких подписей, приветствий и «с уважением» — это служебная записка.
- Максимум 900 символов.
- АДРЕСА ПОЧТЫ: если в расшифровке клиент назвал адрес с ошибкой, пиши
  ТОЛЬКО так: «адрес назван с ошибкой» — и предлагай продублировать на
  info@asgard-service.com. НЕ придумывай других наших адресов: единственный
  правильный — info@asgard-service.com. Если адрес в расшифровке верный —
  используй его как есть.

ФОРМАТ ОТВЕТА — строго JSON:
{
  "subject": "тема письма до 70 символов, с названием клиента",
  "body": "текст письма"
}

ИЛИ, если разговор не про клиента:
{"skip": true, "reason": "короткая причина по-русски"}`;

  const user = `ДАННЫЕ О ЗВОНКЕ
Дата: ${whenPromised} МСК
Сотрудник, который говорил: ${opts.ownerName || '—'}
Телефон клиента: ${p.contact_phone || call.client_number || '—'}

РЕЗЮМЕ ЗВОНКА:
${summary || '(резюме нет)'}

РАСШИФРОВКА (сокращённо):
${transcript || '(расшифровки нет)'}

ЗАЯВКА:
${ptBlock}

ДРУГИЕ ЗВОНКИ ЭТОГО КЛИЕНТА:
${relatedBlock}

ОБЕЩАНИЕ (из разбора):
${p.expectation_note || '(без пояснений)'}
Тип: ${what}`;

  return { system, user };
}

/**
 * Фолбэк: если ИИ недоступен, собираем письмо шаблоном.
 * Хуже, но лучше, чем ничего — напоминание всё равно должно уйти.
 */
function buildFallbackLetter(promise, opts = {}) {
  const when = promise.promised_at ? new Date(promise.promised_at) : new Date();
  const dateStr = when.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const who = promise.company || promise.contact_name || promise.contact_phone || 'клиент';
  const kindWords = {
    docs: 'документы (ТЗ, ведомость)',
    request: 'запрос на участие',
    email: 'письмо',
    other: 'материалы',
  };
  const what = kindWords[promise.expect_kind] || 'материалы';
  const phone = promise.contact_phone || promise.client_number || '';

  const body = [
    `${dateStr} был звонок с «${who}».`,
    promise.expectation_note
      ? `О чём говорили: ${promise.expectation_note}`
      : null,
    `Клиент обещал прислать ${what} на почту. За прошедшее время ничего не пришло, заявка не создана.`,
    phone ? `Перезвоните: ${phone}` : null,
  ].filter(Boolean).join('\n\n');

  return {
    subject: `Не прислали: ${who} — обещали ${what}`,
    body,
    source: 'fallback',
  };
}

/** Разбор ответа модели: JSON с subject/body. */
function parseLetter(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && raw.subject && raw.body) return raw;
  const s = String(raw).trim();
  try { return JSON.parse(s); } catch (_) { /* ниже */ }
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) { try { return JSON.parse(fenced[1].trim()); } catch (_) {} }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch (_) {} }
  return null;
}

/** Проверка на ИИ-штампы. Возвращает найденные нарушения. */
const AI_CLICHES = [
  'важно отметить', 'следует отметить', 'стоит отметить', 'необходимо отметить',
  'таким образом', 'в заключение', 'в свою очередь', 'вместе с тем',
  'тем не менее', 'подводя итог', 'резюмируя', 'в конечном счёте',
  'в рамках', 'в целях', 'в части', 'в области', 'является',
  'осуществляется', 'вышеуказанный', 'нижеследующий', 'настоящим',
  'довожу до сведения', 'прошу обратить внимание',
];

/**
 * Найти в тексте адреса почты, которых у нас нет.
 *
 * ЗАЧЕМ (22.11.2026): ИИ в письме по #3209 написал «info@asgardservice.ru» —
 * такого ящика не существует. Модель домыслила по аналогии. Промпт правит
 * поведение, но гарантии нет — проверяем кодом.
 *
 * @returns {string[]} подозрительные адреса
 */
function findFakeEmails(text) {
  const { OUR_DOMAINS } = require('../services/email-guard');
  const re = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
  const found = String(text || '').match(re) || [];
  const bad = [];
  for (const addr of found) {
    const domain = addr.split('@')[1].toLowerCase();
    // Наши домены — ок. Внешние (клиентские) — тоже ок: клиент мог назвать свой.
    // Плохо только когда домен похож на наш, но не наш.
    if (OUR_DOMAINS.includes(domain)) continue;
    const nearOur = /asgard/i.test(domain);
    if (nearOur) bad.push(addr);
  }
  return bad;
}

function findCliches(text) {
  const low = String(text || '').toLowerCase();
  return AI_CLICHES.filter((c) => low.includes(c));
}

module.exports = {
  buildRemindPrompt,
  buildFallbackLetter,
  parseLetter,
  findCliches,
  findFakeEmails,
  AI_CLICHES,
};
