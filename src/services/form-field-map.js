'use strict';
/**
 * form-field-map.js — словарь «как поле названо в форме → где взять значение».
 * ═══════════════════════════════════════════════════════════════════════════
 * Зачем отдельный модуль: заявка на участие, анкета участника и согласие
 * называют одно и то же поле по-разному — «Наименование Заказчика»,
 * «ЗАКАЗЧИК», «customer_name», «Заказчик:». Если сопоставление писать в
 * заполнителе, оно размажется по трём веткам (docx, xlsx, DOCX-плейсхолдеры)
 * и начнёт расходиться. Здесь ОДИН список синонимов и одна нормализация.
 *
 * Правила:
 *   • Значение берётся только из данных. Нет данных — null, а не «ООО Ромашка»
 *     (реквизиты в документ заказчику не выдумываются).
 *   • «ИНН» без уточнения — это ИНН УЧАСТНИКА (нас), потому что заявку подаём
 *     мы. Если рядом в строке есть «заказчик» — значит заказчика: решает
 *     контекст, а не догадка (см. `findField`).
 * ═══════════════════════════════════════════════════════════════════════════
 */

/**
 * Синонимы: подпись поля → путь в данных.
 * Ключи нормализуются при загрузке модуля, поэтому «р/с» и «Корр. счёт»
 * пишутся как в форме — поиск идёт по нормализованному виду.
 */
const FIELD_SYNONYMS = {
  // ── Заказчик ────────────────────────────────────────────────────────────
  'заказчик': 'tender.customer_name',
  'наименование заказчика': 'tender.customer_name',
  'заказчик закупки': 'tender.customer_name',
  'наименование заказчика закупки': 'tender.customer_name',
  'customer': 'tender.customer_name',
  'customer_name': 'tender.customer_name',
  'муниципальный заказчик': 'tender.customer_name',
  'государственный заказчик': 'tender.customer_name',
  'инн заказчика': 'tender.customer_inn',
  'инн заказчика закупки': 'tender.customer_inn',
  'customer_inn': 'tender.customer_inn',
  'адрес заказчика': 'tender.customer_address',
  'место нахождения заказчика': 'tender.customer_address',
  'почтовый адрес заказчика': 'tender.customer_address',
  'customer_address': 'tender.customer_address',

  // ── Участник (мы) ───────────────────────────────────────────────────────
  'участник': 'company.name',
  'участник закупки': 'company.name',
  'наименование участника': 'company.name',
  'наименование участника закупки': 'company.name',
  'наименование организации': 'company.name',
  'наименование поставщика': 'company.name',
  'наименование исполнителя': 'company.name',
  'полное наименование': 'company.name',
  'полное наименование организации': 'company.name',
  'полное наименование участника': 'company.name',
  'организация': 'company.name',
  'поставщик': 'company.name',
  'исполнитель': 'company.name',
  'подрядчик': 'company.name',
  'company_name': 'company.name',
  // Голое «ИНН» — по контексту: в строке с «заказчик» это заказчик, иначе мы
  // (заявку подаёт участник). Решается в `findField`, а не словарём.
  'инн': 'company.inn',
  'инн участника': 'company.inn',
  'инн участника закупки': 'company.inn',
  'инн поставщика': 'company.inn',
  'инн организации': 'company.inn',
  'company_inn': 'company.inn',
  'кпп': 'company.kpp',
  'кпп участника': 'company.kpp',
  'company_kpp': 'company.kpp',
  'огрн': 'company.ogrn',
  'огрн участника': 'company.ogrn',
  'company_ogrn': 'company.ogrn',
  'юридический адрес': 'company.address',
  'адрес': 'company.address',
  'адрес организации': 'company.address',
  'юридический адрес участника': 'company.address',
  'адрес участника': 'company.address',
  'адрес места нахождения': 'company.address',
  'место нахождения': 'company.address',
  'company_address': 'company.address',

  // ── Банк ────────────────────────────────────────────────────────────────
  'бик': 'company.bank.bik',
  'бик банка': 'company.bank.bik',
  'bank_bik': 'company.bank.bik',
  'банк': 'company.bank.name',
  'наименование банка': 'company.bank.name',
  'bank_name': 'company.bank.name',
  'расчетный счет': 'company.bank.account',
  'расчётный счет': 'company.bank.account',
  'р с': 'company.bank.account',
  'расчетный счет участника': 'company.bank.account',
  'bank_account': 'company.bank.account',
  'корр счет': 'company.bank.corr_account',
  'корреспондентский счет': 'company.bank.corr_account',
  'корр счет банка': 'company.bank.corr_account',
  'к с': 'company.bank.corr_account',
  'bank_corr_account': 'company.bank.corr_account',

  // ── Контакты и подписант ────────────────────────────────────────────────
  /* D-560r (13.12.2026, линт `no-dupe-keys`): здесь стояли ключи
     'телефон', 'контактный телефон', 'company_phone' → company.phone, а ниже,
     в блоке «Наше контактное лицо» (06.12.2026), те же ключи объявлены
     повторно → actor.contact_phone. В литерале объекта побеждает ПОСЛЕДНИЙ,
     то есть первые три строки не работали никогда: молчаливая перезапись.
     Поведение оставлено текущим (телефон = сотрудник, от имени которого идёт
     работа), мёртвые строки убраны. 'номер телефона' — уникальный, оставлен. */
  'номер телефона': 'company.phone',
  'email': 'company.email',
  'e mail': 'company.email',
  'электронная почта': 'company.email',
  'адрес электронной почты': 'company.email',
  'company_email': 'company.email',
  'руководитель': 'company.director_name',
  'фио руководителя': 'company.director_name',
  'фамилия имя отчество руководителя': 'company.director_name',
  'генеральный директор': 'company.director_name',
  'директор': 'company.director_name',
  'должность руководителя': 'company.director_title',
  'должность подписанта': 'company.director_title',
  'контактное лицо заказчика': 'tender.contact_person',
  'телефон заказчика': 'tender.contact_phone',
  // ── Наше контактное лицо — ТОТ, КТО РАБОТАЕТ С МИМИРОМ (06.12.2026) ────
  // В формах КП и заявок подпись идёт без «заказчика»: просто «Контактное
  // лицо». Раньше такие подписи не распознавались вовсе, и `values` от РП
  // не срабатывал: поле не находилось, подставлять было некуда.
  //
  // Сначала сюда подставлялся руководитель компании — как «кто подписывает
  // КП». Это неверно: с заказчиком по объекту общается РП или тендерный
  // специалист, а не генеральный директор. Теперь берём сотрудника, от
  // имени которого идёт работа: `actor.contact_*` — текущий пользователь
  // чата (у каждого РП в `users` есть имя, телефон и почта).
  // Руководитель остаётся запасным вариантом, если пользователь не определён.
  'контактное лицо': 'actor.contact_person',
  'контактное лицо исполнителя': 'actor.contact_person',
  'контактное лицо организации': 'actor.contact_person',
  'контактное лицо поставщика': 'actor.contact_person',
  'наш контакт': 'actor.contact_person',
  'contact_person': 'actor.contact_person',
  'телефон': 'actor.contact_phone',
  'телефон организации': 'actor.contact_phone',
  'контактный телефон': 'actor.contact_phone',
  'company_phone': 'actor.contact_phone',
  'почта': 'actor.contact_email',
  'e mail контактного лица': 'actor.contact_email',

  // ── Предмет и сроки ─────────────────────────────────────────────────────
  'предмет': 'tender.tender_title',
  'предмет закупки': 'tender.tender_title',
  'предмет договора': 'tender.tender_title',
  'предмет контракта': 'tender.tender_title',
  'наименование объекта закупки': 'tender.tender_title',
  'наименование закупки': 'tender.tender_title',
  'tender_title': 'tender.tender_title',
  'номер закупки': 'tender.tender_number',
  'номер извещения': 'tender.tender_number',
  'срок исполнения': 'tender.deadline',
  'срок выполнения работ': 'tender.deadline',
  'срок оказания услуг': 'tender.deadline',
  'срок поставки': 'tender.deadline',
  'срок': 'tender.deadline',
  'deadline': 'tender.deadline'
};

/**
 * Подписи, которые в формах стоят ПОДСКАЗКОЙ в скобках на месте значения:
 * `(должность полностью)`, `(сокращенное наименование Участника, ИНН)`.
 * Отдельный список — потому что там нет ни «подпись: ___», ни `{тег}`.
 */
Object.assign(FIELD_SYNONYMS, {
  'сокращенное наименование участника': 'company.name',
  'сокращенное наименование': 'company.name',
  'должность': 'company.director_title',
  'должность полностью': 'company.director_title',
  'наименование организации участника': 'company.name',
  // Пояснение в скобках — часть подписи, а не отдельное поле. Без явных
  // значений «Заказчик (полное наименование)» получает хвост 17 символов и
  // уходит в `low`, после чего поле теряется молча (дефект FAIL-2 аудита).
  'заказчик полное наименование': 'tender.customer_name',
  'наименование заказчика полное': 'tender.customer_name',
  'полное наименование заказчика': 'tender.customer_name',
  'наименование участника полное': 'company.name',
  'полное наименование участника закупки': 'company.name',
  'полное наименование поставщика': 'company.name'
});

/** Пути, которые заполнитель понимает как есть (плейсхолдеры вида `{company.inn}`). */
const DIRECT_PATHS = new Set([
  'tender.customer_name', 'tender.customer_inn', 'tender.customer_address',
  'tender.tender_title', 'tender.deadline', 'tender.contact_person',
  'tender.contact_phone', 'tender.tender_number',
  'company.name', 'company.full_name', 'company.inn', 'company.kpp',
  'company.ogrn', 'company.address', 'company.phone', 'company.email',
  'company.director_name', 'company.director_title',
  'company.bank.bik', 'company.bank.name', 'company.bank.account',
  'company.bank.corr_account'
]);

/**
 * Нормализация подписи: нижний регистр, ё→е, пунктуация и кавычки в пробел,
 * пробелы схлопнуты. «Наименование Заказчика:» → «наименование заказчика».
 *
 * Подчёркивание НЕ вырезается: плейсхолдеры `{customer_name}` должны
 * оставаться узнаваемыми.
 *
 * @param {string} s
 * @returns {string}
 */
function normLabel(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`№]/g, ' ')
    .replace(/[.,;:!?()[\]{}/\\|]+/g, ' ')
    .replace(/[\s\u00a0\u2007\u2009\u202f\u200b\ufeff]+/g, ' ')
    .trim();
}

// Нормализованный справочник. Порядок по длине синонима — обратный: длинное
// совпадение точнее короткого («инн заказчика» раньше «инн»).
const NORM_MAP = new Map();
for (const [label, key] of Object.entries(FIELD_SYNONYMS)) {
  NORM_MAP.set(normLabel(label), key);
}
const NORM_LIST = Array.from(NORM_MAP.entries())
  .sort((a, b) => b[0].length - a[0].length);

/** Признаки того, что поле относится к ЗАКАЗЧИКУ (для разбора «ИНН»). */
const CUSTOMER_HINTS = ['заказчик', 'customer', 'покупател', 'контрагент'];

/** Признаки того, что поле относится к УЧАСТНИКУ (нам). */
const COMPANY_HINTS = ['участник', 'поставщик', 'исполнитель', 'подрядчик',
  'продавец', 'company', 'асгард'];

/** Самое позднее вхождение любой из подсказок; -1 — не найдено. */
function lastHintPos(normText, hints) {
  let best = -1;
  for (const h of hints) {
    const at = normText.lastIndexOf(normLabel(h));
    if (at > best) best = at;
  }
  return best;
}

/**
 * Разобрать неоднозначный «ИНН».
 *
 * В заявке на участие «ИНН» — это мы. В строке «Заказчик: ООО X, ИНН: …» —
 * заказчик. Решает КОНТЕКСТ (текст строки/абзаца), а не порядок в словаре.
 * Подсказок нет → участник: заявку подаём мы.
 *
 * @param {string} context — текст вокруг поля (строка таблицы, абзац)
 * @returns {'tender.customer_inn'|'company.inn'}
 */
function innByContext(context) {
  const c = normLabel(context);
  if (!c) return 'company.inn';
  const cust = lastHintPos(c, CUSTOMER_HINTS);
  const comp = lastHintPos(c, COMPANY_HINTS);
  if (cust < 0 && comp < 0) return 'company.inn';
  return cust > comp ? 'tender.customer_inn' : 'company.inn';
}

/** Подпись содержит синоним как отдельную фразу (не внутри слова). */
function containsPhrase(haystack, phrase) {
  if (!phrase) return false;
  if (haystack === phrase) return true;
  const at = haystack.indexOf(phrase);
  if (at < 0) return false;
  const before = at === 0 ? ' ' : haystack.charAt(at - 1);
  const afterAt = at + phrase.length;
  const after = afterAt >= haystack.length ? ' ' : haystack.charAt(afterAt);
  return before === ' ' && after === ' ';
}

/**
 * Признаки того, что подпись относится к ЗАКАЗЧИКУ.
 * Используется и в `guardCustomerMismatch`, и в контексте раздела xlsx.
 */
function isCustomerLabel(normText) {
  return /(^|\s)(заказчик|заказчика|покупател|покупателя|контрагент|контрагента|customer)/.test(normText);
}

/**
 * Принадлежность подписи к ЗАКАЗЧИКУ, когда словарь увёл к НАШИМ реквизитам.
 *
 * Дефект D-I аудита 23.11.2026: «КПП заказчика» → `company.kpp` (medium →
 * автоподстановка), и в форму ложились наши КПП/БИК/счёт в полях заказчика.
 *
 * ── Что делаем при несовпадении (ред. 7-го аудита) ───────────────────────
 * Раньше возвращали `null` — и «Заказчик (наименование организации)» вообще
 * не распознавался: форма с такой подписью отвергалась целиком (FAIL-1).
 * Теперь подпись «заказчика» перенаправляется в СООТВЕТСТВУЮЩЕЕ поле
 * заказчика (`company.inn` → `tender.customer_inn`, `company.address` →
 * `tender.customer_address` и т.д.). Нет парного поля — только тогда `null`.
 *
 * @param {string} key — путь, найденный словарём
 * @param {string} normText — нормализованная подпись
 * @returns {string|null}
 */
const COMPANY_TO_TENDER = {
  'company.name': 'tender.customer_name',
  'company.full_name': 'tender.customer_name',
  'company.inn': 'tender.customer_inn',
  'company.kpp': null,
  'company.ogrn': null,
  'company.address': 'tender.customer_address',
  'company.phone': 'tender.contact_phone',
  'company.email': null,
  'company.director_name': 'tender.contact_person',
  'company.director_title': null,
  'company.bank.name': null,
  'company.bank.bik': null,
  'company.bank.account': null,
  'company.bank.corr_account': null
};

function guardCustomerMismatch(key, normText) {
  if (!key) return key;
  if (!String(key).startsWith('company.')) return key;
  if (!isCustomerLabel(normText)) return key;
  // Подпись про заказчика, а словарь дал наше поле: переадресуем в поле
  // заказчика. Значение берётся из данных тендера — если там пусто, поле
  // честно останется незаполненным с причиной в warnings.
  return Object.prototype.hasOwnProperty.call(COMPANY_TO_TENDER, key)
    ? COMPANY_TO_TENDER[key]
    : null;
}

/**
 * Найти поле по подписи.
 *
 * @param {string} label — как названо поле в форме
 * @param {string} [context] — текст вокруг (для неоднозначных: «ИНН»)
 * @returns {{key:string,label:string,confidence:'high'|'medium'|'low',matched:string}|null}
 */
function findField(label, context) {
  const raw = String(label == null ? '' : label).trim();
  if (!raw) return null;

  // 1. Плейсхолдер уже содержит путь данных: {company.inn}, {tender.tender_title}.
  // Проверяем ДО нормализации: она превращает точку в пробел («company name»).
  const direct = raw.toLowerCase().replace(/^[{]+|[}]+$/g, '').trim();
  if (DIRECT_PATHS.has(direct)) {
    return { key: direct, label: raw, confidence: 'high', matched: direct };
  }

  const n = normLabel(raw);
  if (!n) return null;

  // 2. Точное совпадение с синонимом.
  const exact = NORM_MAP.get(n);
  if (exact) {
    // Голый «ИНН» — контекст важнее словаря: «Заказчик: … ИНН: …» — заказчика.
    if (n === 'инн') {
      return { key: innByContext(context || n), label: raw, confidence: 'high', matched: n };
    }
    const guarded = guardCustomerMismatch(exact, n);
    if (!guarded) return null;
    return { key: guarded, label: raw, confidence: 'high', matched: n };
  }

  // 3. Подпись содержит синоним: берём САМОЕ ДЛИННОЕ вхождение.
  for (const [syn, key] of NORM_LIST) {
    if (!containsPhrase(n, syn)) continue;
    // Хвост после синонима — пояснение вроде «(полное)» или пояснение в
    // скобках «(полное наименование)». Считаем длину хвоста БЕЗ подчёркиваний,
    // цифр и текста в скобках: раньше «Заказчик (полное наименование)»
    // получало `low` (17 > 14) и поле молча терялось, а линия из 14
    // подчёркиваний («Заказчик: ______________») глушила поле целиком
    // (дефекты FAIL-2 и FAIL-3 аудита).
    const tail = n.slice(0, n.indexOf(syn)) + ' ' + n.slice(n.indexOf(syn) + syn.length);
    const extra = tail
      .replace(/\([^)]*\)/g, ' ')      // пояснения в скобках — не «шум подписи»
      .replace(/[_\s]+/g, '')          // линия подчёркивания и пробелы
      .replace(/[^\p{L}]+/gu, '')      // цифры и знаки не удлиняют подпись
      .length;
    const conf = extra <= 14 ? 'medium' : 'low';
    let resolved = key;
    // Голое «инн» внутри подписи — тоже по контексту: в строке есть
    // «заказчик» — значит его ИНН, иначе наш (см. шапку модуля).
    if (syn === 'инн') {
      resolved = innByContext(context || n);
    }
    const guarded = guardCustomerMismatch(resolved, n);
    if (!guarded) return null;
    return { key: guarded, label: raw, confidence: conf, matched: syn };
  }

  return null;
}

/**
 * Значение по пути данных: `'company.bank.bik'` → data.company.bank.bik.
 * Нет ветки — null (пустая строка и null для заполнителя одно и то же, но
 * null честнее: видно, что данных нет).
 *
 * @param {string} key
 * @param {object} data
 * @returns {*}
 */
function valueFor(key, data) {
  const parts = String(key || '').split('.').filter(Boolean);
  if (!parts.length || !data || typeof data !== 'object') return null;
  let cur = data;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return null;
    cur = cur[p];
  }
  if (cur == null) return null;
  if (typeof cur === 'string') {
    const s = cur.trim();
    return s ? s : null;
  }
  return cur;
}

module.exports = {
  FIELD_SYNONYMS,
  DIRECT_PATHS,
  normLabel,
  findField,
  valueFor,
  innByContext,
  containsPhrase,
  // Для свода «сколько полей в метке»: контекст заказчика переадресует наши
  // пути в tender.*, и одно и то же поле не должно считаться дважды.
  guardCustomerMismatch,
  isCustomerLabel
};
