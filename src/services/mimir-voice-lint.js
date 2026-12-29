'use strict';
/**
 * mimir-voice-lint.js — голосовой канон Олава (D-580, WP3-3.3).
 *
 * Живые ответы недели: API/CRM/id вместо человеческих слов в 12–18 из 29
 * ответов; «Мимир — это я и есть»; выдуманное объяснение десинхрона.
 * Функция применена в двух местах: `mimir-brain.js` (текст мозга до
 * сохранения/возврата) и `mimir_live.js` (до commentary.append и субтитров).
 *
 * Два уровня:
 *   lintVoiceText(text, opts)    — машиночитаемый список нарушений (для тестов);
 *   sanitizeVoiceText(text, opts) — исправленный текст (замена/вычистка).
 */

const ALLOWED_LATIN = {
  'asgard': 'Асгард',
  'crm': 'система',
  'api': 'программа',
  'id': 'номер',
  'javascript': 'программа',
  'python': 'программа',
  'sql': 'база',
  'boss': 'руководитель',
  'online': 'на связи',
  'offline': 'не на связи',
};

/** Термины, которые нельзя произносить голосом (канон). */
const FORBIDDEN_TERMS = [
  /\bбэкенд\w*/giu,
  /\bAPI\b/g,
  /\bCRM\b/g,
  /\bсервер\w*/giu,
  /\bмодул\w*/giu,
  /\bделегир\w*/giu,
  /\bзапрос\w*\s+к\b/giu,
  /\bбэк\s*-?\s*офис\w*/giu,
  /\bJSON\b/gi,
  /\bHTTP\w*/gi,
  /\bURL\b/gi,
];

/** Ложные утверждения о личности/механике (из живых ответов). */
const FALSE_CLAIMS = [
  { re: /Мимир\s*[—–-]\s*это\s+я(?:\s+и\s+есть)?/giu, fix: 'Мимир — наш помощник, я Олав' },
  { re: /я\s+и\s+есть\s+Мимир/giu, fix: 'Мимир — наш помощник, я Олав' },
  { re: /я\s+не\s+слышу\s+тебя\s+из-за\s+(?:API|CRM|сервера|системы)[^.!?]*/giu, fix: 'Мне нужен короткий миг, чтобы услышать тебя целиком.' },
];

/** Числа прописью — Silero-синтез вырезает цифры (только на входе в озвучку). */
const UNITS_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const UNITS_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать',
  'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function intToWords(n, fem) {
  const num = Math.abs(Math.trunc(Number(n) || 0));
  if (num === 0) return 'ноль';
  if (!Number.isFinite(num) || num > 999999999) return String(n);
  const u = fem ? UNITS_F : UNITS_M;
  const out = [];
  // Тысячи/миллионы — всегда женский род («одна тысяча», «две тысячи»).
  const groups = [
    [Math.floor(num / 1000000), 'миллион', 'миллиона', 'миллионов', false],
    [Math.floor(num / 1000) % 1000, 'тысяча', 'тысячи', 'тысяч', true],
    [num % 1000, '', '', '', !!fem],
  ];
  for (const [g, one, few, many, gFem] of groups) {
    if (!g) continue;
    const h = Math.floor(g / 100);
    const rem = g % 100;
    const parts = [];
    if (h) parts.push(HUNDS[h]);
    if (rem >= 10 && rem < 20) parts.push(TEENS[rem - 10]);
    else {
      const t = Math.floor(rem / 10);
      const o = rem % 10;
      if (t) parts.push(TENS[t]);
      if (o) parts.push(gFem && (o === 1 || o === 2) ? UNITS_F[o] : u[o]);
    }
    if (one) parts.push(plural(g, one, few, many));
    out.push(parts.join(' '));
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/** 12500.5 → «двенадцать тысяч пятьсот рублей пятьдесят копеек». */
function moneyToWords(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return String(num);
  const rub = Math.floor(Math.abs(n));
  const kop = Math.round((Math.abs(n) - rub) * 100);
  let s = intToWords(rub) + ' ' + plural(rub, 'рубль', 'рубля', 'рублей');
  if (kop) s += ' ' + intToWords(kop, true) + ' ' + plural(kop, 'копейка', 'копейки', 'копеек');
  return (n < 0 ? 'минус ' : '') + s;
}

/** Заменить числа/суммы/проценты/даты словами (для озвучки). */
function numbersToWords(text) {
  let s = String(text || '');
  // Суммы: 12 500 ₽ / 12500 руб / 12500.50 ₽
  s = s.replace(/(-?\d[\d\s\u00a0]*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?|рублей|р\.)/giu, (m, num) => {
    const v = Number(String(num).replace(/[\s\u00a0]/g, '').replace(',', '.'));
    return Number.isFinite(v) ? moneyToWords(v) : m;
  });
  // Проценты: 15% → «пятнадцать процентов»
  s = s.replace(/(-?\d+(?:[.,]\d+)?)\s*%/g, (m, num) => {
    const v = Math.abs(Number(String(num).replace(',', '.')));
    const w = intToWords(v, false);
    return w + ' ' + plural(Math.round(v), 'процент', 'процента', 'процентов');
  });
  // Даты ДД.ММ.ГГГГ
  const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  s = s.replace(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/g, (m, d, mo, y) => {
    const mi = Number(mo) - 1;
    if (mi < 0 || mi > 11) return m;
    return intToWords(Number(d), true) + ' ' + MONTHS[mi] + ' ' + intToWords(Number(y)) + ' года';
  });
  // Обычные целые числа (не внутри слов/идентификаторов)
  s = s.replace(/(^|[^\w\d\-])(-?\d{1,9})(?=$|[^\w\d])/g, (m, pre, num) => {
    return pre + intToWords(Number(num), false);
  });
  return s;
}

/**
 * Машиночитаемый список нарушений голосового канона.
 * @param {string} text
 * @param {{numbers?:boolean}} [opts] — numbers=true: цифры считаются нарушением
 * @returns {{ok:boolean, violations:Array<{rule:string, match:string}>}}
 */
function lintVoiceText(text, opts) {
  const s = String(text || '');
  const violations = [];
  for (const re of FORBIDDEN_TERMS) {
    re.lastIndex = 0;
    const m = s.match(re);
    if (m) violations.push({ rule: 'forbidden_term', match: m[0] });
  }
  for (const fc of FALSE_CLAIMS) {
    fc.re.lastIndex = 0;
    const m = s.match(fc.re);
    if (m) violations.push({ rule: 'false_claim', match: m[0] });
  }
  // Латиница без кириллицы рядом (имена/термины) — подсказка говорить по-русски.
  const lat = s.match(/[A-Za-z]{3,}/g);
  if (lat) {
    const bad = lat.filter((w) => !ALLOWED_LATIN[String(w).toLowerCase()]);
    // Разрешаем латиницу только в названиях, похожих на имена/бренды — но
    // для lint считаем нарушением, если это один из известных терминов.
    const known = lat.filter((w) => ALLOWED_LATIN[String(w).toLowerCase()]);
    if (known.length) violations.push({ rule: 'latin_term', match: known[0] });
    void bad;
  }
  if (opts && opts.numbers) {
    const num = s.match(/\d[\d\s]*(?:[.,]\d+)?\s*(?:₽|руб|%|процент)?/i);
    if (num) violations.push({ rule: 'digit', match: num[0] });
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Исправить текст под голосовой канон.
 * @param {string} text
 * @param {{numbers?:boolean}} [opts] — numbers=true (по умолчанию для озвучки):
 *   суммы/проценты/даты/целые числа → прописью.
 */
function sanitizeVoiceText(text, opts) {
  let s = String(text || '');
  for (const fc of FALSE_CLAIMS) s = s.replace(fc.re, fc.fix);
  // Термины → человеческие слова (не удаляем, а переводим в речь).
  s = s
    .replace(/\bбэкенд\w*/giu, 'система')
    .replace(/\bAPI\b/g, 'программа')
    .replace(/\bCRM\b/g, 'система')
    .replace(/\bсервер\w*/giu, 'система')
    .replace(/\bмодул\w*/giu, 'раздел')
    .replace(/\bделегир\w*/giu, 'уточню')
    .replace(/\bбэк\s*-?\s*офис\w*/giu, 'офис')
    .replace(/\bJSON\b/gi, 'данные')
    .replace(/\bHTTP\w*/gi, '') 
    .replace(/\bURL\b/gi, 'ссылка');
  // Запрещённые слова-«칸целярит», оставшиеся после замен, вычищаем.
  for (const re of FORBIDDEN_TERMS) s = s.replace(re, '');
  // Латиница: словарь + общее правило (Asgard → Асгард).
  s = s.replace(/[A-Za-z]{2,}/g, (w) => {
    const k = ALLOWED_LATIN[w.toLowerCase()];
    return k || w;
  });
  // Markdown → чистый текст.
  s = s.replace(/```[\s\S]*?```/g, ' ').replace(/[#*>_`|]/g, ' ').replace(/\s+/g, ' ').trim();
  const doNumbers = !opts || opts.numbers !== false;
  if (doNumbers) s = numbersToWords(s);
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

module.exports = {
  FORBIDDEN_TERMS,
  FALSE_CLAIMS,
  ALLOWED_LATIN,
  intToWords,
  moneyToWords,
  numbersToWords,
  lintVoiceText,
  sanitizeVoiceText,
};
