/**
 * own-contacts.js — «свои» контакты компании (D-448).
 *
 * ЗАЧЕМ. Заявка из письма склеивалась с чужой карточкой из-за того, что
 * телефон из подписи Асгарда принимался за телефон заказчика. Лог прода
 * 26.11.2026: письмо #5877 (клиент GT-Engineering) → «привязано к
 * существующей заявке #1025» (СВЕЗА-ЛЕС) по номеру +7 916 061-48-09 —
 * это мобильный Андросова из нашей же подписи. Хуже: письмо #5550
 * создало карточку #1021 с `customer_name = ООО «Асгард-Сервис»` и нашим
 * ИНН 7736244785, и в неё потом вклеились шесть писем ЛУКОЙЛа и СГ+.
 *
 * ПРАВИЛО. Свой контакт — не идентификатор клиента. Телефон, почта, ИНН
 * и название «мы» отбрасываются из ключей дедупликации. Письмо при этом
 * не выбрасывается: убираем только ложную идентичность, заявка создаётся.
 *
 * Список телефонов пополняется из БД (users/employees/наша карточка
 * customers) с кэшем на 10 минут. Если БД недоступна — работают seed-значения,
 * и модуль не падает: фильтр не должен валить приём почты.
 */
'use strict';

/** Резерв на случай недоступной БД: наши номера из подписи и с сайта (10 последних цифр). */
const OWN_PHONES_SEED = ['4993223062', '9160614809'];
/** ИНН ООО «Асгард-Сервис» — наша карточка в customers. */
const OWN_INN = '7736244785';
/** Наши домены: почта с них — внутренняя, не клиентская. */
const OWN_DOMAINS = ['asgard-service.com', 'asgard-crm.ru', 'asgard-service.ru'];

/**
 * Бесплатные почтовые домены: на них НЕЛЬЗЯ искать клиента по домену.
 * По данным прода: mail.ru — 49 клиентов, yandex.ru — 19, gmail — 7.
 * Один список на весь проект (D-448): раньше в `customer-enrich.js` был
 * свой, неполный — без icloud/outlook/hotmail/ya.ru, из-за чего письмо
 * с icloud подставляло карточку чужой фирмы (на проде их две).
 */
const PUBLIC_MAIL_DOMAINS = new Set([
  'mail.ru', 'yandex.ru', 'ya.ru', 'gmail.com', 'googlemail.com',
  'bk.ru', 'list.ru', 'inbox.ru', 'internet.ru', 'rambler.ru',
  'icloud.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'me.com',
  'protonmail.com', 'proton.me', 'tut.by', 'mail.by', 'ukr.net',
  'mail.com', 'gmx.com', 'zoho.com'
]);

/** Домен публичной почты (искать клиента по нему нельзя). */
function isPublicMailDomain(emailOrDomain) {
  const s = String(emailOrDomain == null ? '' : emailOrDomain).toLowerCase().trim();
  const at = s.split('@')[1] || s;
  if (!at) return false;
  return PUBLIC_MAIL_DOMAINS.has(at) || PUBLIC_MAIL_DOMAINS.has(at.split('.').slice(-2).join('.'));
}

const CACHE_TTL_MS = 10 * 60 * 1000;

const state = {
  loadedAt: 0,
  phones: new Set(OWN_PHONES_SEED),
  loading: null
};

/** Последние 10 цифр — тот же ключ, по которому идёт дедупликация. */
function tail10(v) {
  return String(v == null ? '' : v).replace(/\D/g, '').slice(-10);
}

function isOwnPhone(v) {
  const t = tail10(v);
  return t.length === 10 && state.phones.has(t);
}

function isOwnEmail(v) {
  const s = String(v == null ? '' : v).toLowerCase().trim();
  const at = s.split('@')[1] || '';
  if (!at) return false;
  return OWN_DOMAINS.some((d) => at === d || at.endsWith('.' + d));
}

/** «Асгард-Сервис», «ООО АСГАРД СЕРВИС», «Asgard CRM» — это мы. */
function isOwnName(v) {
  return /а[зс]гард|asgard/i.test(String(v == null ? '' : v));
}

function isOwnInn(v) {
  return String(v == null ? '' : v).replace(/\D/g, '') === OWN_INN;
}

/**
 * Пополнить список из БД. Дешёвая операция (три SELECT + кэш), но если БД
 * недоступна — молча остаёмся на seed-значениях.
 * @param {Object} db — pg pool/клиент
 * @param {{force?: boolean, ttlMs?: number, log?: Function}} [opts]
 */
async function loadOwnContacts(db, opts = {}) {
  const ttl = Number(opts.ttlMs) || CACHE_TTL_MS;
  const fresh = state.loadedAt && (Date.now() - state.loadedAt < ttl);
  if (fresh && !opts.force) return snapshot();
  if (state.loading) return state.loading;

  const log = typeof opts.log === 'function' ? opts.log : () => {};
  state.loading = (async () => {
    const phones = new Set(OWN_PHONES_SEED);
    const add = (v) => { const t = tail10(v); if (t.length === 10) phones.add(t); };
    try {
      const r = await db.query(
        `SELECT phone FROM users WHERE phone IS NOT NULL AND COALESCE(phone,'') <> ''
         UNION ALL
         SELECT phone FROM employees WHERE phone IS NOT NULL AND COALESCE(phone,'') <> ''
         UNION ALL
         SELECT phone FROM customers WHERE inn = $1 AND phone IS NOT NULL AND COALESCE(phone,'') <> ''`,
        [OWN_INN]
      );
      for (const row of r.rows || []) add(row.phone);
      state.phones = phones;
      state.loadedAt = Date.now();
    } catch (e) {
      // Не валим приём почты: фильтр продолжает работать на seed-номерах.
      log('[own-contacts] load failed: ' + (e && e.message));
    }
    return snapshot();
  })();

  try {
    return await state.loading;
  } finally {
    state.loading = null;
  }
}

function snapshot() {
  return { phones: Array.from(state.phones), loadedAt: state.loadedAt };
}

/** Только для тестов: вернуть состояние к seed-значениям. */
function __resetForTests() {
  state.phones = new Set(OWN_PHONES_SEED);
  state.loadedAt = 0;
  state.loading = null;
}

module.exports = {
  OWN_INN,
  OWN_DOMAINS,
  OWN_PHONES_SEED,
  PUBLIC_MAIL_DOMAINS,
  isPublicMailDomain,
  tail10,
  isOwnPhone,
  isOwnEmail,
  isOwnName,
  isOwnInn,
  loadOwnContacts,
  snapshot,
  __resetForTests
};
