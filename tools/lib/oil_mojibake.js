/**
 * Общее ядро обнаружения и лечения mojibake для инструментов ASGARD OIL.
 *
 * Класс D-142b: файл остаётся валидным UTF-8 и без U+FFFD, но русский текст
 * превращён в псевдографику. Две модели порчи:
 *
 *   cp866   — UTF-8 байты прочитаны как cp866:  «╨Ч╨░╨║╨░╨╖»
 *   cp1251  — UTF-8 байты прочитаны как cp1251: «Р—Р°РєР°Р·»
 *
 * Регэксп по одному символу не работает: «Работа» тоже начинается с «Р»,
 * поэтому такой шаблон даёт ложные срабатывания на каждом втором слове.
 * Надёжнее статистика: при порче доля «Р»/«С» среди кириллицы подскакивает
 * с обычных 5-15% почти до 50%, потому что каждый символ кодируется парой
 * байтов, и первый из них почти всегда Р или С.
 *
 * Для лечения нужна ОБРАТНАЯ карта однобайтовой кодировки: Buffer.from
 * в Node не знает «win1251», а обрезка кодпойнта по & 0xff ломает символы
 * из диапазона 0x80-0xBF (кавычки, тире, многоточие). Карта строится
 * из TextDecoder один раз.
 */

const CYRILLIC = /[\u0400-\u04FF]/g;
const RS = /[РС]/g;
/** Явные артефакты cp866, которых в нормальном тексте не бывает. */
const CP866_ARTIFACT = /[╨╤╥╧╬][\u0400-\u04FF]/;
/** Артефакты вида «тАФ»/«тАУ» (UTF-8 прочитан как cp1251 дважды). */
const TRIPLE_ARTIFACT = /тАФ|тАУ|┬а/;

const LABELS = {
  'windows-1251': 'windows-1251',
  'ibm866': 'ibm866',
};

/** Обратная карта: Unicode-символ → байт для однобайтовой кодировки. */
function reverseMap(label) {
  const decoder = new TextDecoder(label);
  const map = new Map();
  for (let b = 0; b < 256; b += 1) {
    const ch = decoder.decode(Uint8Array.of(b));
    if (ch && !map.has(ch)) map.set(ch, b);
  }
  return map;
}

const MAPS = {
  'windows-1251': reverseMap('windows-1251'),
  ibm866: reverseMap('ibm866'),
};

function toBytes(text, label) {
  const map = MAPS[label];
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const b = map.get(text[i]);
    if (b === undefined) return null; // символ вне кодировки — это не наша порча
    bytes[i] = b;
  }
  return bytes;
}

function countMatches(text, re) {
  const m = text.match(re);
  return m ? m.length : 0;
}

/** Доля «Р»/«С» среди кириллицы. В живом русском тексте 0.05-0.15. */
function rsRatio(text) {
  const cyr = countMatches(text, CYRILLIC);
  if (cyr < 20) return 0;
  return countMatches(text, RS) / cyr;
}

/** Перекодировать «UTF-8, прочитанный как label» обратно в utf8. */
function tryRepair(text, label) {
  // BOM мог появиться при записи и мешает обратной карте: он не часть текста
  const src = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
  const bytes = toBytes(src, label);
  if (!bytes) return null;
  try {
    const fixed = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (fixed.includes('\uFFFD')) return null;
    return fixed;
  } catch {
    return null;
  }
}

/**
 * Доля НАСТОЯЩИХ mojibake-пар в тексте.
 *
 * Пара «Р»/«С» + кириллица — ещё не порча: «Рюрик», «Россия», «Роскошный»
 * дают такие же пары в живом тексте. Порча отличается тем, что её пара
 * разлагается обратной перекодировкой cp1251 в валидный старший байт UTF-8.
 */
function mojibakeShare(text) {
  const map = MAPS['windows-1251'];
  let real = 0;
  let cyr = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (/[\u0400-\u04FF]/.test(text[i])) cyr += 1;
    if ((text[i] === 'Р' || text[i] === 'С') && /[\u0400-\u04FF]/.test(text[i + 1] || '')) {
      const first = map.get(text[i]);
      const second = map.get(text[i + 1]);
      if (first >= 0xC0 && first <= 0xFF && second >= 0x80 && second <= 0xBF) real += 1;
      i += 1;
    }
  }
  if (cyr < 20) return 0;
  return real / cyr;
}

/**
 * Поиск порчи на уровне СЛОВА, а не строки и не файла.
 *
 * Замеры показали, почему оба прежних уровня не работают:
 *   - файл целиком: 9 побитых строк на 2000 символов дают долю 0.005 — мимо;
 *   - строка целиком: одно побитое слово в длинной фразе даёт < 15% — мимо.
 *
 * Плюс важная деталь: 29 из 66 русских букв при порче дают ВТОРЫМ символом
 * не кириллицу («Б»→«Р‘», «а»→«Р°», «т»→«С‚»), поэтому слова «Бур», «Бак»,
 * «Ярл», «Вахта» вообще не дают пар «Р/С + кириллица». Значит искать надо
 * не пары, а токены: если токен целиком раскладывается обратной
 * перекодировкой cp1251 в осмысленную кириллицу — он побит.
 *
 * @returns {Array<{line:number, token:string, decoded:string}>}
 */
function findBrokenLines(text) {
  const lines = text.split(/\r?\n/);
  const bad = [];

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    if (!/[\u0400-\u04FF]/.test(line)) continue;

    // Делим по ПРОБЕЛАМ и кавычкам, а не по кириллице: побитое слово содержит
    // символы вне диапазона U+0400-U+04FF («Р‘Р°Рє»), и разбиение по
    // кириллице рвало бы токен на куски, которые уже не раскладываются.
    const tokens = line.split(/[\s'",;:()[\]{}=<>|!?]+/).filter(Boolean);

    for (const word of tokens) {
      if (isMojibakeToken(word)) {
        bad.push({ line: li + 1, token: word });
        break; // одной побитой строки достаточно
      }
    }
  }
  return bad;
}

/**
 * Пробует расшифровать один токен как «UTF-8, прочитанный как cp1251».
 * Возвращает читаемое кириллическое слово или null.
 *
 * Критерии: результат должен быть непустым, состоять в основном из
 * кириллицы и быть «похожим на слово» — иначе «РјРµСЂР°» начнёт совпадать
 * со случайными сочетаниями.
 */
/**
 * Признак «этот токен — порча».
 *
 * Моделей больше, чем кажется, и все встречаются:
 *   A) UTF-8 прочитан как cp1251: «РјРµСЂР°» → «мера».
 *   B) UTF-8 прочитан как cp1251, но байт попал в 0x80-0xBF, поэтому
 *      символ выглядит как «РЇ» (Я), «Р’» (В), «Рў» (Т).
 *   C) UTF-8 прочитан как cp866: «╨Ч╨░╨║╨░╨╖».
 *
 * Практический признак, не зависящий от модели: возьми кириллические токены
 * строки, попробуй перекодировать КАЖДЫЙ в байты по каждой паре кодировок
 * и посмотри, получается ли на выходе осмысленное русское слово, отличное
 * от исходного. Настоящий русский текст так не раскладывается.
 */
function isMojibakeToken(word) {
  if (word.length < 3) return false;
  // токен может содержать не только кириллицу: «Р‘Р°Рє» её и не содержит
  if (!/[\u0400-\u04FF]/.test(word)) return false;

  // Признак двойной кодировки: почти каждый ВТОРОЙ символ — «Р» или «С»,
  // потому что каждый исходный байт UTF-8 русской буквы начинается
  // с 0xD0/0xD1, а в cp1251 это ровно «Р» и «С».
  // Обычное русское слово так не выглядит.
  let pairs = 0;
  let odd = 0;
  for (let i = 0; i < word.length; i += 1) {
    if (word[i] === 'Р' || word[i] === 'С') {
      pairs += 1;
      if (i % 2 !== 0) odd += 1;
    }
  }
  const halves = Math.floor(word.length / 2);
  if (halves < 1) return false;
  if (pairs / halves < 0.7) return false;
  if (odd > halves * 0.35) return false;

  for (const label of ['windows-1251', 'ibm866']) {
    const map = MAPS[label];
    const bytes = [];
    let ok = true;
    for (const ch of word) {
      const b = map.get(ch);
      if (b === undefined) { ok = false; break; }
      bytes.push(b);
    }
    if (!ok) continue;

    let decoded;
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
    } catch {
      continue;
    }
    if (!decoded || decoded.includes('\uFFFD')) continue;
    if (decoded === word) continue;
    if (!/^[\u0400-\u04FF]+$/.test(decoded)) continue;
    return true;
  }
  return false;
}

/**
 * Диагноз файла.
 * @returns {{broken: boolean, kind?: string, fixed?: string, encoding?: string, share?: number}}
 */
function diagnose(text) {
  if (!text) return { broken: false };
  if (text.includes('\uFFFD')) return { broken: true, kind: 'ufffd' };

  if (TRIPLE_ARTIFACT.test(text)) {
    for (const label of ['windows-1251', 'ibm866']) {
      const fixed = tryRepair(text, label);
      if (fixed) return { broken: true, kind: 'triple', fixed, encoding: label };
    }
    return { broken: true, kind: 'triple' };
  }

  if (CP866_ARTIFACT.test(text)) {
    for (const label of ['ibm866', 'windows-1251']) {
      const fixed = tryRepair(text, label);
      if (fixed) return { broken: true, kind: 'cp866', fixed, encoding: label };
    }
    return { broken: true, kind: 'cp866' };
  }

  // точная сигнатура порчи — ПОСТРОЧНО. Считать по всему файлу нельзя:
  // девять побитых строк на две тысячи символов дают долю 0.005 и проходят
  // мимо любого глобального порога (так и был пропущен econ.js).
  const bad = findBrokenLines(text);
  if (bad.length) {
    // если файл побит целиком — его можно вылечить обратной перекодировкой
    for (const label of ['windows-1251', 'ibm866']) {
      const fixed = tryRepair(text, label);
      if (fixed && findBrokenLines(fixed).length === 0) {
        return { broken: true, kind: label, fixed, encoding: label, lines: bad };
      }
    }
    // частичная порча: обратная перекодировка целиком невозможна
    return { broken: true, kind: 'mixed', lines: bad };
  }

  return { broken: false };
}

module.exports = {
  diagnose, rsRatio, mojibakeShare, findBrokenLines, tryRepair, toBytes,
  CP866_ARTIFACT, TRIPLE_ARTIFACT,
};
