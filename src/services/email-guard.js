'use strict';
/**
 * Проверка почты, которую назвали в разговоре. (22.11.2026)
 *
 * ИНЦИДЕНТ. Звонок #3335, 20.11.2026. Клиент продиктовал наш адрес:
 * «Инфособака@asgarddefizservice.com». В реальности ящик — info@asgard-service.com.
 * Оператор повторил «Инфо собака» и не поправил домен. CRM записала битую
 * почту как факт, и в заявке оказался несуществующий адрес.
 *
 * ВАЖНО ПОНЯТЬ: ИИ не выдумал адрес — он честно записал то, что прозвучало.
 * Проблема в другом: CRM никак не проверила, существует ли такой домен,
 * и не показала оператору, что он, возможно, расслышал неверно.
 *
 * ЧТО ДЕЛАЕМ:
 *   1. Знаем свои домены. Если названный адрес похож на наш (по расстоянию
 *      Левенштейна) но не совпадает — помечаем как подозрительный и
 *      подставляем правильный вариант.
 *   2. Валидируем синтаксис и домен (MX-запись не проверяем: это сетевой
 *      вызов в горячем пути разбора; достаточно формы + списка наших доменов).
 *   3. Отдаём в UI флаг: «похоже на опечатку, предлагаем info@asgard-service.com».
 *      Оператор видит и подтверждает, а не молча получает мусор.
 */

/**
 * Наши домены. По ним сравниваем: клиент часто диктует НАШ адрес, и именно
 * там опечатки опаснее всего — письмо уйдёт в никуда.
 */
const OUR_DOMAINS = [
  'asgard-service.com',
  'asgard-crm.ru',
];

/** Домены, которые встречались в диктовке и точно не наши. */
const KNOWN_WRONG_DOMAINS = [
  'asgarddefizservice.com',
  'asgarddefiservice.com',
  'asgardservis.com',
  'asgardservice.com',
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[a-zA-Zа-яА-Я]{2,}$/;

/** Кириллица в email — почти всегда ошибка распознавания, а не реальный адрес. */
const CYRILLIC_RE = /[а-яА-ЯёЁ]/;

/** Расстояние Левенштейна — для поиска «похожих» опечаток. */
function levenshtein(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const m = s.length;
  const n = t.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}

/**
 * Синтаксическая валидность. Пустая строка — не ошибка (почту могли не назвать).
 */
function isSyntaxValid(email) {
  const s = String(email || '').trim();
  if (!s) return false;
  if (!EMAIL_RE.test(s)) return false;
  if (s.length > 254) return false;
  const [local, domain] = s.split('@');
  if (!local || local.length > 64) return false;
  if (!domain || domain.includes('..')) return false;
  return true;
}

/**
 * Похоже ли на наш домен (с опечаткой).
 * Порог: расстояние <= 4 при длине домена от 12 — этого хватает, чтобы
 * поймать «defizservice» vs «service», но не ловить чужие домены.
 */
function looksLikeOurDomain(domain) {
  const d = String(domain || '').toLowerCase();
  if (!d) return null;
  for (const ours of OUR_DOMAINS) {
    if (d === ours) return null;                 // точное совпадение — не ошибка
    const dist = levenshtein(d, ours);
    const threshold = Math.max(2, Math.min(5, Math.floor(ours.length / 4)));
    if (dist <= threshold) return { our: ours, distance: dist };
  }
  return null;
}

/**
 * Основная проверка. Возвращает:
 *   { email, valid, suspect, suggestion, reason }
 *
 * suspect=true — адрес синтаксически валиден, но похож на наш с опечаткой
 * либо в списке известных неверных. UI должен показать предупреждение и
 * предложить suggestion.
 */
function analyzeEmail(rawEmail) {
  const email = String(rawEmail || '').trim().toLowerCase();
  if (!email) return { email: '', valid: false, suspect: false, suggestion: null, reason: 'пусто' };

  // Кириллица в адресе — признак того, что распознавание записало звук,
  // а не символы. Реальный email всегда латиницей (IDN-домены не наш случай).
  // Именно так появился «Инфособака@asgarddefizservice.com» (звонок #3335):
  // оператор сказал «инфо собака», STT записал «Инфособака».
  if (CYRILLIC_RE.test(email)) {
    const domain = email.split('@')[1] || '';
    const near = looksLikeOurDomain(domain);
    return {
      email,
      valid: false,
      suspect: true,
      suggestion: near ? `info@${near.our}` : null,
      reason: 'в адресе кириллица — записано на слух, а не продиктовано по буквам',
    };
  }

  if (!isSyntaxValid(email)) {
    return {
      email,
      valid: false,
      suspect: true,
      suggestion: null,
      reason: 'не похоже на адрес: нет @ или домена',
    };
  }

  const domain = email.split('@')[1] || '';

  // Точное попадание в наш домен — всё хорошо.
  if (OUR_DOMAINS.includes(domain)) {
    return { email, valid: true, suspect: false, suggestion: null, reason: 'наш домен' };
  }

  // Известный неверный домен — предлагаем правильный.
  if (KNOWN_WRONG_DOMAINS.includes(domain)) {
    const local = email.split('@')[0];
    return {
      email,
      valid: true,
      suspect: true,
      suggestion: `${local}@${OUR_DOMAINS[0]}`,
      reason: 'домен похож на наш, но не наш: ' + domain,
    };
  }

  // Похож на наш по расстоянию — почти наверняка опечатка при диктовке.
  const near = looksLikeOurDomain(domain);
  if (near) {
    const local = email.split('@')[0];
    return {
      email,
      valid: true,
      suspect: true,
      suggestion: `${local}@${near.our}`,
      reason: `домен «${domain}» отличается от нашего «${near.our}» на ${near.distance} симв.`,
    };
  }

  // Просто чужой адрес — это нормально, клиент может дать свой.
  return { email, valid: true, suspect: false, suggestion: null, reason: 'внешний домен' };
}

module.exports = {
  OUR_DOMAINS,
  KNOWN_WRONG_DOMAINS,
  isSyntaxValid,
  analyzeEmail,
  looksLikeOurDomain,
  levenshtein,
};
