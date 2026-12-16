'use strict';

/**
 * src/services/counterparty-contacts.js
 *
 * V499: контакты контрагента из самого счёта.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «перед отправкой мы в модалке должны видеть,
 * если нет емейла, и иметь возможность его добавить или изменить; и контактное
 * лицо — иногда есть, иногда нет».
 *
 * ЧТО БЫЛО: ни `invoice-extract.js`, ни `invoice-ai-extract.js` НЕ извлекали
 * почту и телефон вообще. Проверено на проде: 0 извлечений из счетов, все
 * 1103 адреса в реестре — из легаси-импорта Excel, 236 карточек поставщиков
 * без почты. При этом в счёте УК «МАГИСТР» прямо напечатано
 * «тел.: +7 993 365-28-11» — просто никто не читал.
 *
 * Правила, которые важны и легко ломаются:
 *   1. Наш собственный домен и телефон в карточку контрагента НЕ попадают.
 *      В счёте они есть всегда — в шапке «Поставщик», в блоке «Покупатель»,
 *      в подвале с реквизитами. Без фильтра карточка получит нашу почту.
 *   2. Приоритет — блок «Поставщик»/«Исполнитель»/шапка, затем весь текст.
 *      Иначе первым находится адрес из рекламной подписи или из блока банка.
 *   3. Не выдумываем. Не нашли — пусто. Пустое поле честнее «похожего».
 *   4. Телефон нормализуем к +7XXXXXXXXXX, но исходное написание храним,
 *      чтобы человек узнал его в счёте.
 */

/** Наши домены. Почта с них — это мы, а не контрагент. */
const OWN_DOMAINS = ['asgard-service.com', 'asgard-service.ru', 'asgard-crm.ru', 'asgard-s.ru', 'asgard.ru'];

/** Наши телефоны в любом написании (сравниваем по 10 последним цифрам). */
const OWN_PHONE_TAILS = ['4993223062', '4951200000'];

/** Технические адреса, которые не годятся для переписки. */
const NOISE_EMAIL_RE = /^(no-?reply|donotreply|postmaster|mailer-daemon|bounce|abuse|webmaster|support@1c|noreply)@/i;

/** Служебные префиксы, которые точно не человек. */
const ROLE_MAILBOX_RE = /^(info|sales|office|mail|post|zakaz|order|buh|accounting|docs|doc|kanc|secretar|reception|general)@/i;

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
//
// Первая версия была «мягкой» (`(?:\d[\s\-()]*){10,11}`) и на реальном скане
// ЛЕ МОНЛИД захватывала цифры с соседних строк: «\n50290699679» (это ИНН и
// остатки банковских счетов), а настоящий «8 (800) 700-00-99» теряла, потому
// что он стоял в строке после «корп. 3». Разделители внутри номера — только
// пробел, таб, неразрывный пробел, дефис и скобки; \n и \r запрещены.
const SEP = '[ \\t\\u00a0()\\-]';
const PHONE_RE = new RegExp(
  `(?<!\\d)(?:\\+7|8|7)${SEP}{0,4}\\d{3}${SEP}{0,4}\\d{3}${SEP}{0,3}\\d{2}${SEP}{0,3}\\d{2}(?!\\d)`, 'g');

/** Блоки, где контакт принадлежит поставщику. */
const SUPPLIER_BLOCK_RE = /(поставщик|исполнитель|продавец|подрядчик|реквизиты\s+поставщика|получатель\s+платежа)/i;
/** Блоки, где контакт наш (покупатель). */
const BUYER_BLOCK_RE = /(покупатель|заказчик|плательщик|грузополучатель)/i;

function normEmail(v) {
  let e = String(v || '').trim().toLowerCase().replace(/^mailto:/, '').replace(/[.,;:]+$/, '');
  // Индекс приклеивается к адресу в OCR: «127083services@beeline.ru» — это
  // «127083, services@beeline.ru». Отрезаем ведущие цифры, если они образуют
  // почтовый индекс (6 цифр) и дальше идёт нормальное имя ящика.
  const m = e.match(/^\d{6}([a-z][a-z0-9._%+-]*@[a-z0-9.-]+\.[a-z]{2,})$/);
  if (m) e = m[1];
  return e;
}

/**
 * ФИО из «Фамилия Имя Отчество» + мусор от OCR.
 *
 * OCR часто склеивает подпись с соседней подписью блока платёжки:
 * «Татьяна Валерьевна Получа» — это «Татьяна Валерьевна» + «Получатель».
 * Хвостовые обрывки служебных слов отбрасываем; иначе в письме будет
 * «Уважаемая Татьяна Валерьевна Получа».
 */
const PERSON_STOP = /^(получа|платель|покупат|постав|подпис|банк|счет|счёт|итого|всего|дата|инн|кпп|бик|сч|№)/i;

function cleanPerson(v) {
  let s = String(v || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const parts = s.split(' ');
  // Хвост-служебное слово: «Получа», «Получатель», «Банк». Срезаем, пока в
  // хвосте есть хоть что-то похожее на обрывок реквизита. Длину не ограничиваем:
  // «Получатель» — 10 символов, и именно так OCR склеивает подпись.
  while (parts.length > 1) {
    const last = parts[parts.length - 1];
    if (PERSON_STOP.test(last) || /^[а-яё]{0,3}$/i.test(last)) parts.pop();
    else break;
  }
  s = parts.join(' ');
  // Одно слово после чистки — это не ФИО (осталось «Получатель» или «Татьяна»).
  if (s.split(' ').length < 2) return null;
  if (/асгард|asgard/i.test(s)) return null;
  return s;
}

function domainOf(email) {
  const m = String(email || '').toLowerCase().match(/@([a-z0-9.-]+\.[a-z]{2,})$/);
  return m ? m[1] : '';
}

function isOwnEmail(email) {
  const d = domainOf(email);
  return !!d && OWN_DOMAINS.some((x) => d === x || d.endsWith('.' + x));
}

function normPhone(raw) {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.length === 11 && (d[0] === '7' || d[0] === '8')) d = d.slice(1);
  if (d.length !== 10) return null;
  return { digits10: d, e164: '+7' + d };
}

function isOwnPhone(digits10) {
  return OWN_PHONE_TAILS.includes(digits10);
}

/**
 * Разбить текст на блоки «поставщик» / «покупатель», чтобы понять, чей контакт.
 * Возвращает массив { text, owner } — owner: 'supplier' | 'buyer' | 'unknown'.
 */
function splitBlocks(text) {
  const lines = String(text || '').split(/\n/);
  const blocks = [];
  let cur = { owner: 'unknown', lines: [] };
  for (const line of lines) {
    const isSupplier = SUPPLIER_BLOCK_RE.test(line);
    const isBuyer = BUYER_BLOCK_RE.test(line);
    if (isSupplier || isBuyer) {
      // Заголовок блока открывает новый сегмент; строка идёт в него же.
      if (cur.lines.length) blocks.push(cur);
      cur = { owner: isBuyer ? 'buyer' : 'supplier', lines: [] };
    }
    cur.lines.push(line);
  }
  if (cur.lines.length) blocks.push(cur);
  return blocks.map((b) => ({ owner: b.owner, text: b.lines.join('\n') }));
}

/**
 * Извлечь контакты из текста счёта.
 *
 * @param {string} text — OCR/текстовый слой счёта
 * @param {object} [opts] — { extraOwnEmails: string[] }
 * @returns {{
 *   emails: string[], phones: Array<{e164:string, raw:string}>,
 *   contact_person: string|null,
 *   email: string|null, phone: string|null,
 *   source: 'invoice', warnings: string[]
 * }}
 */
function extractContacts(text, opts) {
  const o = opts || {};
  const t = String(text || '');
  const extraOwn = (o.extraOwnEmails || []).map(normEmail).filter(Boolean);
  const warnings = [];
  if (!t.trim()) return { emails: [], phones: [], contact_person: null, email: null, phone: null, source: 'invoice', warnings };

  const blocks = splitBlocks(t);
  const supplierText = blocks.filter((b) => b.owner === 'supplier').map((b) => b.text).join('\n');
  const buyerText = blocks.filter((b) => b.owner === 'buyer').map((b) => b.text).join('\n');

  // ── Почта ────────────────────────────────────────────────────────────────
  const collectEmails = (src) => {
    const out = [];
    for (const m of String(src || '').matchAll(EMAIL_RE)) {
      const e = normEmail(m[0]);
      if (!e || e.length > 120) continue;
      if (isOwnEmail(e)) { warnings.push('own_email_skipped'); continue; }
      if (extraOwn.includes(e)) { warnings.push('own_email_skipped'); continue; }
      if (NOISE_EMAIL_RE.test(e)) { warnings.push('noise_email_skipped'); continue; }
      if (!out.includes(e)) out.push(e);
    }
    return out;
  };

  // Приоритет: блок поставщика → весь текст без блока покупателя → весь текст.
  let emails = collectEmails(supplierText);
  if (!emails.length) {
    // Убираем блок покупателя, чтобы наша почта не всплыла из него.
    const withoutBuyer = blocks.filter((b) => b.owner !== 'buyer').map((b) => b.text).join('\n');
    emails = collectEmails(withoutBuyer);
  }
  if (!emails.length) {
    emails = collectEmails(t);
    if (emails.length && buyerText && collectEmails(buyerText).length) warnings.push('email_only_in_buyer_block');
  }
  // Деловые ящики вперёд: docs/buh/general приоритетнее info.
  emails.sort((a, b) => {
    const rank = (e) => (/^(docs|doc|buh|accounting|general|office)@/i.test(e) ? 0
      : ROLE_MAILBOX_RE.test(e) ? 1 : 2);
    return rank(a) - rank(b);
  });

  // ── Телефон ──────────────────────────────────────────────────────────────
  const collectPhones = (src) => {
    const out = [];
    for (const m of String(src || '').matchAll(PHONE_RE)) {
      const raw = m[0].trim();
      const p = normPhone(raw);
      if (!p) continue;
      if (isOwnPhone(p.digits10)) { warnings.push('own_phone_skipped'); continue; }
      if (!out.some((x) => x.digits10 === p.digits10)) out.push({ ...p, raw: raw.slice(0, 40) });
    }
    return out;
  };

  let phones = collectPhones(supplierText);
  if (!phones.length) {
    const withoutBuyer = blocks.filter((b) => b.owner !== 'buyer').map((b) => b.text).join('\n');
    phones = collectPhones(withoutBuyer);
  }

  // ── Контактное лицо ──────────────────────────────────────────────────────
  // Ищем ФИО рядом с телефоном/почтой или после «Контактное лицо».
  let contactPerson = null;
  const expl = t.match(/(?:контактн\w*\s+лиц\w*|контакт\w*\s*[:\-]|менеджер|представитель\s+поставщика)[\s:]*([А-ЯЁ][а-яё\-]{2,20}\s+[А-ЯЁ][а-яё\-]{2,20}(?:\s+[А-ЯЁ][а-яё\-]{2,20})?)/);
  if (expl) contactPerson = expl[1].trim();
  if (!contactPerson) {
    // «Иванов Иван Иванович, тел. +7…» или «Яковлев Антон Анатольевич +7 985 …».
    const near = t.match(/([А-ЯЁ][а-яё\-]{2,20})\s+([А-ЯЁ][а-яё\-]{2,20})(?:\s+([А-ЯЁ][а-яё\-]{2,20}))?[,\s]{0,4}(?:тел|т\.|phone|\+7|8\s?\()/);
    if (near) {
      contactPerson = [near[1], near[2], near[3]].filter(Boolean).join(' ').trim();
    }
  }
  if (contactPerson && /асгард|asgard/i.test(contactPerson)) contactPerson = null;
  contactPerson = cleanPerson(contactPerson);

  return {
    emails,
    phones,
    contact_person: contactPerson || null,
    email: emails[0] || null,
    phone: phones[0] ? phones[0].e164 : null,
    source: 'invoice',
    warnings: [...new Set(warnings)],
  };
}

/** Обращение одной строкой: «Уважаемые коллеги!» / «Уважаемый Иван Иванович!». */
function buildGreeting(person) {
  const p = String(person || '').trim();
  if (!p) return 'Уважаемые коллеги!';
  // Отчество → мужчина/женщина определяется по окончанию: «…вич» / «…вна».
  const parts = p.split(/\s+/);
  const patronymic = parts.length >= 3 ? parts[2] : '';
  const female = /(вна|чна|шна)$/i.test(patronymic);
  const name = parts.length >= 2 ? `${parts[1]}${patronymic ? ' ' + patronymic : ''}` : p;
  return `${female ? 'Уважаемая' : 'Уважаемый'} ${name}!`;
}

module.exports = {
  extractContacts,
  normEmail,
  normPhone,
  isOwnEmail,
  isOwnPhone,
  domainOf,
  cleanPerson,
  buildGreeting,
  OWN_DOMAINS,
};
