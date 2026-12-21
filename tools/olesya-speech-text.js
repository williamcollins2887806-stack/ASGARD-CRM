'use strict';
/**
 * Нормализация текста перед Silero-синтезом:
 *   - числа/суммы/даты/проценты -> прописью (Silero v5 вырезает цифры);
 *   - латиница/аббревиатуры -> русское произношение;
 *   - словарь ударений для имён, фамилий, терминов (+ перед ударной гласной).
 */

// Ударения и произношение терминов (ровно то, что Silero читает неверно).
const STRESS = {
  'асгард': 'Асг+ард',
  'асгарда': 'Асг+арда',
  'асгарду': 'Асг+арду',
  'сервис': 'С+ервис',
  'сервиса': 'С+ервиса',
  'сервису': 'С+ервису',
  'сервисом': 'С+ервисом',
  'олеся': 'Ол+еся',
  'олеси': 'Ол+еси',
  'олесей': 'Ол+есей',
  'олесе': 'Ол+есе',
  'никита': 'Ник+ита',
  'никите': 'Ник+ите',
  'никиту': 'Ник+иту',
  'андреевич': 'Андр+евич',
  'андреевича': 'Андр+евича',
  'андреевичу': 'Андр+евичу',
  'приразломная': 'Приразл+омная',
  'приразломной': 'Приразл+омной',
  'теплообменник': 'теплообм+енник',
  'теплообменники': 'теплообм+енники',
  'теплообменников': 'теплообм+енников',
  'теплообменное': 'теплообм+енное',
  'теплообменного': 'теплообм+енного',
  'канализация': 'канализ+ация',
  'канализации': 'канализ+ации',
  'канализацию': 'канализ+ацию',
  'котельная': 'кот+ельная',
  'котельной': 'кот+ельной',
  'котельную': 'кот+ельную',
  'котельные': 'кот+ельные',
  // Контрагенты и имена в звонке ОВ.
  'интер': 'И+нтер',
  'днс': 'д+э-эн-эс',
  'ритейл': 'Рит+ейл',
  'тумаева': 'Тум+аева',
  'тумаевой': 'Тум+аевой',
  'анатольевна': 'Анат+ольевна',
  'андросов': 'Андр+осов',
  'андросова': 'Андр+осова',
  'смартфон': 'смартф+он',
  'трубопровод': 'трубопров+од',
  'трубопроводы': 'трубопров+оды',
  'трубопроводов': 'трубопров+одов',
  'теплосеть': 'теплос+еть',
  'теплосети': 'теплос+ети',
  'теплосетей': 'теплосет+ей',
  'гидродинамическая': 'гидродинам+ическая',
  'гидродинамический': 'гидродинам+ический',
  'антикоррозионная': 'антикоррози+онная',
  'смета': 'см+ета',
  'смету': 'см+ету',
  'сметы': 'см+еты',
  'диагностика': 'диагн+остика',
  'диагностики': 'диагн+остики',
  'реагенты': 'реаг+енты',
  'реагентов': 'реаг+ентов',
  // аббревиатуры — по буквам/как говорят
  'авд': 'а-вэ-дэ',
  'то': 'тэ-о',
  'hvac': 'эйч-вэ-эй-си',
  'млсп': 'эм-эл-эс-пэ',
  'кп': 'ка-пэ',
  'лпр': 'эл-пэ-эр',
  'dnc': 'ди-эн-си',
  'asgard': 'Асг+ард',
};

const ONES = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const ONES_F = ['ноль', 'одна', 'две', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
const TEENS = ['десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать', 'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать'];
const TENS = ['', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто'];
const HUNDS = ['', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот'];

function plural(n, forms) {
  const n10 = n % 10, n100 = n % 100;
  if (n10 === 1 && n100 !== 11) return forms[0];
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return forms[1];
  return forms[2];
}

function triad(n, feminine) {
  const out = [];
  const h = Math.floor(n / 100), t = Math.floor((n % 100) / 10), o = n % 10;
  if (h) out.push(HUNDS[h]);
  if (t === 1) out.push(TEENS[o]);
  else {
    if (t) out.push(TENS[t]);
    if (o) out.push((feminine ? ONES_F : ONES)[o]);
  }
  return out.join(' ');
}

/**
 * Число -> русские слова. gender: 'm'|'f'. Падеж: упрощённо именительный.
 */
function numberToWords(num, gender) {
  const n = Math.floor(Math.abs(Number(num)));
  if (!isFinite(n)) return String(num);
  if (n === 0) return 'ноль';
  const billions = Math.floor(n / 1e9);
  const millions = Math.floor((n % 1e9) / 1e6);
  const thousands = Math.floor((n % 1e6) / 1e3);
  const rest = n % 1e3;
  const parts = [];
  if (billions) parts.push(triad(billions, false), plural(billions, ['миллиард', 'миллиарда', 'миллиардов']));
  if (millions) parts.push(triad(millions, false), plural(millions, ['миллион', 'миллиона', 'миллионов']));
  if (thousands) parts.push(triad(thousands, true), plural(thousands, ['тысяча', 'тысячи', 'тысяч']));
  if (rest) parts.push(triad(rest, gender === 'f'));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** Дробное/денежное: 1 500,50 -> «одна тысяча пятьсот рублей пятьдесят копеек» и т.п. */
function moneyToWords(str) {
  const clean = String(str).replace(/\s|\u00a0/g, '').replace(',', '.');
  const [intPart, fracPart] = clean.split('.');
  const intN = Number(intPart);
  const kop = fracPart ? Number((fracPart + '00').slice(0, 2)) : 0;
  const rub = plural(intN, ['рубль', 'рубля', 'рублей']);
  let s = numberToWords(intN, 'm') + ' ' + rub;
  if (kop) s += ' ' + numberToWords(kop, 'f') + ' ' + plural(kop, ['копейка', 'копейки', 'копеек']);
  return s;
}

/**
 * Заменить числа/проценты/даты на слова. Осторожно: не трогаем числа внутри слов
 * и не ломаем аббревиатуры. Явные суммы (руб/₽) — с валютой.
 */
function normalizeNumbers(text) {
  let s = String(text || '');
  // суммы: 12 500 руб / 12000₽ / 1500 р. (не используем \b — с кириллицей в JS он не работает)
  s = s.replace(/(\d{1,3}(?:[ \u00a0]\d{3})+|\d+)(?:[.,](\d{1,2}))?\s*(?:руб\.?|рублей|рубля|₽|р\.)(?![а-яёa-z])/gi, (m, intP, fr) => {
    const full = intP.replace(/[ \u00a0]/g, '') + (fr ? ',' + fr : '');
    return moneyToWords(full);
  });
  // проценты
  s = s.replace(/(\d+(?:[.,]\d+)?)\s*%/g, (m, num) => {
    const n = Number(String(num).replace(',', '.'));
    const isInt = Number.isInteger(n);
    const words = isInt ? numberToWords(n, 'm') : numberToWords(Math.floor(n), 'm');
    return words + (isInt ? ' ' + plural(n, ['процент', 'процента', 'процентов']) : ', ' + num + ' процента');
  });
  // даты 18.12.2026 или 18.12
  s = s.replace(/\b(\d{1,2})\.(\d{1,2})(?:\.(\d{4}))?\b/g, (m, d, mo, y) => {
    const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
    const month = months[Number(mo) - 1];
    if (!month) return m;
    let out = numberToWords(Number(d), 'm') + ' ' + month;
    if (y) out += ' ' + numberToWords(Number(y), 'm') + ' года';
    return out;
  });
  // числа с единицами измерения (граница — lookahead, а не \b)
  s = s.replace(/(\d+)\s*(мм|см|м|км|кг|т|л|гр|шт|сек|мин|ч|дн|день|дня|дней|час(?:а|ов)?)(?![а-яёa-z])/gi, (m, n, unit) => {
    const u = unit.toLowerCase();
    const forms = {
      'мм': ['миллиметр', 'миллиметра', 'миллиметров'],
      'см': ['сантиметр', 'сантиметра', 'сантиметров'],
      'м': ['метр', 'метра', 'метров'],
      'км': ['километр', 'километра', 'километров'],
      'кг': ['килограмм', 'килограмма', 'килограммов'],
      'т': ['тонна', 'тонны', 'тонн'],
      'л': ['литр', 'литра', 'литров'],
      'шт': ['штука', 'штуки', 'штук'],
      'сек': ['секунда', 'секунды', 'секунд'],
      'мин': ['минута', 'минуты', 'минут'],
      'ч': ['час', 'часа', 'часов'],
      'час': ['час', 'часа', 'часов'],
      'часа': ['час', 'часа', 'часов'],
      'часов': ['час', 'часа', 'часов'],
      'дн': ['день', 'дня', 'дней'],
      'день': ['день', 'дня', 'дней'],
      'дня': ['день', 'дня', 'дней'],
      'дней': ['день', 'дня', 'дней'],
    };
    const f = forms[u] || ['', '', ''];
    if (!f[0]) return m;
    const fem = ['т', 'минута', 'минуты', 'минут', 'секунда'].includes(u);
    return numberToWords(Number(n), fem ? 'f' : 'm') + ' ' + plural(Number(n), f);
  });
  // голые числа (до 9 цифр), не внутри слов и не в уже размеченных ударением
  s = s.replace(/(?<![A-Za-zА-Яа-яЁё0-9+])(\d{1,9})(?![A-Za-zА-Яа-яЁё0-9])/g, (m, n) => numberToWords(Number(n), 'm'));
  return s;
}

/** Применить словарь ударений (целые слова, с учётом падежных форм из словаря). */
function applyStressDict(text) {
  let s = String(text || '');
  for (const [word, stressed] of Object.entries(STRESS)) {
    const re = new RegExp(`(^|[^\\p{L}])(${word})(?=$|[^\\p{L}])`, 'giu');
    s = s.replace(re, (m, pre, w) => pre + matchCase(w, stressed));
  }
  return s;
}

function matchCase(src, dst) {
  if (src === src.toUpperCase()) return dst.toUpperCase();
  if (src[0] === src[0].toUpperCase()) return dst[0].toUpperCase() + dst.slice(1);
  return dst;
}

/** Латинские слова, которые Silero пропустит: на всякий случай — кириллица. */
const LATIN_MAP = {
  'asgard': 'Асгард',
  'service': 'Сервис',
  'hvac': 'эйч-вэ-эй-си',
  'dnc': 'ди-эн-си',
};

function replaceLatin(text) {
  return String(text || '').replace(/\b[a-z][a-z0-9-]*\b/gi, (w) => {
    const k = w.toLowerCase();
    return LATIN_MAP[k] || w;
  });
}

/** Сумма -> округлённая речь: 145999 -> «сто сорок шесть тысяч рублей», 725247 -> «семьсот двадцать пять тысяч рублей». */
function moneyRoundedToWords(value) {
  const n = Math.round(Number(value));
  if (!isFinite(n)) return '';
  let rounded;
  if (n >= 1000000) rounded = Math.round(n / 100000) * 100000;
  else if (n >= 1000) rounded = Math.round(n / 1000) * 1000;
  else if (n >= 100) rounded = Math.round(n / 100) * 100;
  else rounded = n;
  return numberToWords(rounded, 'm') + ' ' + plural(rounded, ['рубль', 'рубля', 'рублей']);
}

/** Полная нормализация перед отправкой в Silero. */
function normalizeForSpeech(text, opts) {
  let s = String(text || '');
  s = normalizeNumbers(s);
  s = applyStressDict(s);
  if (opts && opts.latin) s = replaceLatin(s);
  return s.replace(/\s+/g, ' ').trim();
}

module.exports = {
  STRESS,
  numberToWords,
  moneyToWords,
  moneyRoundedToWords,
  normalizeNumbers,
  applyStressDict,
  normalizeForSpeech,
};
