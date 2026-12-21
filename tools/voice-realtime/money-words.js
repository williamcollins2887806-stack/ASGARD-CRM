'use strict';
/**
 * Деньги прописью (русский) и нормализация НДС для голосового сценария.
 * Округление до тысяч для сумм >= 10 000, до сотен для сумм < 10 000.
 */

const ONES_M = ['', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
  'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать',
  'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const ONES_F = ['', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
  'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать',
  'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDREDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

function plural(n, forms) {
  const n100 = Math.abs(n) % 100;
  const n10 = n100 % 10;
  if (n100 > 10 && n100 < 20) return forms[2];
  if (n10 === 1) return forms[0];
  if (n10 >= 2 && n10 <= 4) return forms[1];
  return forms[2];
}

/** Число 0..999 прописью. feminine=true для тысяч (одна тысяча, две тысячи). */
function triadWords(n, feminine) {
  const out = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h) out.push(HUNDREDS[h]);
  const ones = feminine ? ONES_F : ONES_M;
  if (rest < 20) {
    if (rest) out.push(ones[rest]);
  } else {
    out.push(TENS[Math.floor(rest / 10)]);
    const o = rest % 10;
    if (o) out.push(ones[o]);
  }
  return out.join(' ');
}

/** Число (целое >= 0) прописью без единиц измерения. */
function numberToWords(n) {
  let v = Math.max(0, Math.floor(Number(n) || 0));
  if (v === 0) return 'ноль';
  const parts = [];
  const millions = Math.floor(v / 1000000);
  v %= 1000000;
  const thousands = Math.floor(v / 1000);
  v %= 1000;
  if (millions) {
    parts.push(triadWords(millions, false), plural(millions, ['миллион', 'миллиона', 'миллионов']));
  }
  if (thousands) {
    parts.push(triadWords(thousands, true), plural(thousands, ['тысяча', 'тысячи', 'тысяч']));
  }
  if (v) parts.push(triadWords(v, false));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Округление суммы до разговорной точности. */
function roundAmount(amount) {
  const a = Math.max(0, Number(amount) || 0);
  if (a >= 10000) return Math.round(a / 1000) * 1000;
  if (a >= 1000) return Math.round(a / 100) * 100;
  return Math.round(a);
}

/**
 * Сумма прописью: 145999 -> "сто сорок шесть тысяч рублей",
 * 2744 -> "две тысячи семьсот рублей", 725247 -> "семьсот двадцать пять тысяч рублей".
 */
function amountToWords(amount) {
  const rounded = roundAmount(amount);
  if (rounded <= 0) return 'ноль рублей';
  const words = numberToWords(rounded);
  return words + ' ' + plural(rounded, ['рубль', 'рубля', 'рублей']);
}

/** НДС: null/0 -> "без НДС"; 0.22/22 -> "с НДС 22%". */
function vatLabel(v) {
  let r = Number(v);
  if (!isFinite(r) || r <= 0) return 'без НДС';
  if (r <= 1) r = r * 100;
  return 'с НДС ' + Math.round(r) + '%';
}

/** Полная фраза суммы: "сто сорок шесть тысяч рублей с НДС 22%". */
function amountWithVat(amount, vatRate) {
  const v = vatLabel(vatRate);
  return amountToWords(amount) + (v === 'без НДС' ? ' без НДС' : ' ' + v);
}

module.exports = { numberToWords, roundAmount, amountToWords, vatLabel, amountWithVat, plural };
