/**
 * Единое обращение к человеку: «Имя Отчество»
 * (зеркало src/lib/person-name.js и public/assets/js/person_name.js).
 */

const CYRILLIC_RE = /[А-ЯЁа-яё]/;
const INITIAL_CORE_RE = /^[А-ЯЁA-Z]{1,2}$/i;

const BRACKET_CHARS_RE = /[()[\]{}«»"'`]/g;

function clean(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function tokensOf(raw) {
  return clean(raw)
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .split(' ')
    .map((t) => t.replace(BRACKET_CHARS_RE, '').trim())
    .filter((t) => t && /[А-ЯЁа-яёA-Za-z]/.test(t));
}

export function isInitial(token) {
  const s = clean(token);
  if (!s) return false;
  const core = s.replace(/\./g, '');
  if (!INITIAL_CORE_RE.test(core)) return false;
  return s.indexOf('.') !== -1 || core.length === 1;
}

export function looksPatronymic(token) {
  const s = clean(token);
  if (!s || !CYRILLIC_RE.test(s)) return false;
  if (/(оглы|кызы)$/i.test(s)) return s.length >= 4;
  return s.length >= 5 && /(ович|евич|ёвич|ич|овна|евна|ёвна|ична|инична)$/i.test(s);
}

export function splitPersonName(raw, patronymicOverride) {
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
      name = a;
      patronymic = useOverride ? override : b;
    } else if (isInitial(b)) {
      surname = a;
      patronymic = useOverride ? override : '';
    } else if (looksPatronymic(a) && !looksPatronymic(b)) {
      name = b;
      patronymic = useOverride ? override : a;
    } else {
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

export function namePatronymic(raw, patronymicOverride) {
  const cleaned = clean(raw);
  if (!cleaned) return '';
  if (!CYRILLIC_RE.test(cleaned)) return cleaned;

  const p = splitPersonName(cleaned, patronymicOverride);
  if (p.name) return p.patronymic ? `${p.name} ${p.patronymic}` : p.name;
  if (p.surname) return p.surname;
  return cleaned;
}
