'use strict';

/**
 * Единое обращение к человеку: «Имя Отчество».
 *
 * В БД `users.name` исторически хранит полное ФИО («Андросов Никита Андреевич»),
 * отдельная колонка `patronymic` чаще пустая. Раньше каждый экран резал строку
 * по-своему: дашборд брал первое слово (фамилию), гейт присутствия — последнее
 * (отчество), field — второе (имя). Отсюда «Доброе утро, Андросов» и
 * «Привет, Андреевич!».
 *
 * Здесь один детерминированный разбор для всех слоёв (backend, vanilla, v2, /m/).
 * Зеркала: public/assets/js/person_name.js, public/desktop-v2-src/src/lib/personName.js,
 * public/mobile-app/src/lib/personName.js.
 */

const CYRILLIC_RE = /[А-ЯЁа-яё]/;
const INITIAL_CORE_RE = /^[А-ЯЁA-Z]{1,2}$/i;
const BRACKET_CHARS_RE = /[()[\]{}«»"'`]/g;

function clean(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

/** Оставляем только «словесные» токены: пометки в скобках «(Бригадир)» — не имя. */
function tokensOf(raw) {
  return clean(raw)
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .split(' ')
    .map((t) => t.replace(BRACKET_CHARS_RE, '').trim())
    .filter((t) => t && /[А-ЯЁа-яёA-Za-z]/.test(t));
}

/** «А.», «А.А», «А.А.» — инициал, а не полное имя/отчество. */
function isInitial(token) {
  const s = clean(token);
  if (!s) return false;
  const core = s.replace(/\./g, '');
  if (!INITIAL_CORE_RE.test(core)) return false;
  return s.indexOf('.') !== -1 || core.length === 1;
}

/** Похоже ли слово на отчество: «…ович», «…евич», «…овна», «…оглы», «…кызы». */
function looksPatronymic(token) {
  const s = clean(token);
  if (!s || !CYRILLIC_RE.test(s)) return false;
  if (/(оглы|кызы)$/i.test(s)) return s.length >= 4;
  return s.length >= 5 && /(ович|евич|ёвич|ич|овна|евна|ёвна|ична|инична)$/i.test(s);
}

/**
 * ФИО → { surname, name, patronymic, tokens }.
 * Поддерживает полное ФИО, «Фамилия Имя», «Имя Отчество», инициалы и
 * отдельно переданное отчество.
 */
function splitPersonName(raw, patronymicOverride) {
  const cleaned = clean(raw);
  const tokens = tokensOf(cleaned);
  const override = clean(patronymicOverride);
  const useOverride = !!override && !isInitial(override);

  let surname = '';
  let name = '';
  let patronymic = '';

  if (tokens.length >= 3) {
    surname = tokens[0];
    if (!isInitial(tokens[1])) {
      name = tokens[1];
      const rest = tokens.slice(2).join(' ');
      patronymic = useOverride ? override : (isInitial(rest) ? '' : rest);
    } else {
      patronymic = useOverride ? override : '';
    }
  } else if (tokens.length === 2) {
    const a = tokens[0];
    const b = tokens[1];
    if (looksPatronymic(b) && !looksPatronymic(a)) {
      // «Имя Отчество» (ФИО уже без фамилии)
      name = a;
      patronymic = useOverride ? override : b;
    } else if (isInitial(b)) {
      // «Фамилия И.О.» — полного имени нет, остаётся фамилия
      surname = a;
      patronymic = useOverride ? override : '';
    } else if (looksPatronymic(a) && !looksPatronymic(b)) {
      name = b;
      patronymic = useOverride ? override : a;
    } else {
      // «Фамилия Имя»
      surname = a;
      name = b;
      patronymic = useOverride ? override : '';
    }
  } else if (tokens.length === 1) {
    const t = tokens[0];
    if (!isInitial(t)) {
      if (useOverride) {
        name = t;
        patronymic = override;
      } else {
        surname = t;
      }
    }
  }

  return { surname, name, patronymic, tokens };
}

/** «Андросов Никита Андреевич» → «Никита Андреевич». */
function namePatronymic(raw, patronymicOverride) {
  const cleaned = clean(raw);
  if (!cleaned) return '';
  // Латиница (тестовые аккаунты, боты) не ФИО — не калечим.
  if (!CYRILLIC_RE.test(cleaned)) return cleaned;

  const p = splitPersonName(cleaned, patronymicOverride);
  if (p.name) return p.patronymic ? `${p.name} ${p.patronymic}` : p.name;
  if (p.surname) return p.surname;
  return cleaned;
}

/** Собирает полное ФИО для хранения в users.name: «Фамилия Имя Отчество». */
function composeFio({ surname, name, patronymic } = {}) {
  return [clean(surname), clean(name), clean(patronymic)].filter(Boolean).join(' ');
}

/**
 * Приводит `name` к полному ФИО, если отчество передано отдельно:
 * «Андросов Никита» + «Андреевич» → «Андросов Никита Андреевич»,
 * «Никита» + «Андреевич» → «Никита Андреевич».
 * Если в `name` уже есть отчество или переданное пустое — возвращает как есть.
 */
function normalizeFullName(raw, patronymic) {
  const base = clean(raw);
  const patr = clean(patronymic);
  if (!base || !patr || isInitial(patr)) return base;
  const baseParts = splitPersonName(base); // без override — есть ли отчество в самом ФИО
  if (baseParts.patronymic || !CYRILLIC_RE.test(base)) return base;
  if (baseParts.surname && baseParts.name) return `${baseParts.surname} ${baseParts.name} ${patr}`;
  if (baseParts.name) return `${baseParts.name} ${patr}`;
  if (baseParts.surname) return `${baseParts.surname} ${patr}`;
  return base;
}

module.exports = {
  clean,
  isInitial,
  looksPatronymic,
  splitPersonName,
  namePatronymic,
  composeFio,
  normalizeFullName,
};
