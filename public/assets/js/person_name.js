/**
 * Единое обращение к человеку: «Имя Отчество» (зеркало src/lib/person-name.js).
 * Подключать до auth.js / экранов приветствия.
 */
(function (global) {
  'use strict';

  var CYRILLIC_RE = /[А-ЯЁа-яё]/;
  var INITIAL_CORE_RE = /^[А-ЯЁA-Z]{1,2}$/i;

function clean(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

var BRACKET_CHARS_RE = /[()[\]{}«»"'`]/g;

function tokensOf(raw) {
  return clean(raw)
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, ' ')
    .split(' ')
    .map(function (t) { return t.replace(BRACKET_CHARS_RE, '').trim(); })
    .filter(function (t) { return t && /[А-ЯЁа-яёA-Za-z]/.test(t); });
}

  function isInitial(token) {
    var s = clean(token);
    if (!s) return false;
    var core = s.replace(/\./g, '');
    if (!INITIAL_CORE_RE.test(core)) return false;
    return s.indexOf('.') !== -1 || core.length === 1;
  }

  function looksPatronymic(token) {
    var s = clean(token);
    if (!s || !CYRILLIC_RE.test(s)) return false;
    if (/(оглы|кызы)$/i.test(s)) return s.length >= 4;
    return s.length >= 5 && /(ович|евич|ёвич|ич|овна|евна|ёвна|ична|инична)$/i.test(s);
  }

  function splitPersonName(raw, patronymicOverride) {
    var cleaned = clean(raw);
    var tokens = tokensOf(cleaned);
    var override = clean(patronymicOverride);
    var useOverride = !!override && !isInitial(override);

    var surname = '';
    var name = '';
    var patronymic = '';

    if (tokens.length >= 3) {
      surname = tokens[0];
      if (!isInitial(tokens[1])) {
        name = tokens[1];
        var rest = tokens.slice(2).join(' ');
        patronymic = useOverride ? override : (isInitial(rest) ? '' : rest);
      } else {
        patronymic = useOverride ? override : '';
      }
    } else if (tokens.length === 2) {
      var a = tokens[0];
      var b = tokens[1];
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
      var t = tokens[0];
      if (!isInitial(t)) {
        if (useOverride) {
          name = t;
          patronymic = override;
        } else {
          surname = t;
        }
      }
    }

    return { surname: surname, name: name, patronymic: patronymic, tokens: tokens };
  }

  function namePatronymic(raw, patronymicOverride) {
    var cleaned = clean(raw);
    if (!cleaned) return '';
    if (!CYRILLIC_RE.test(cleaned)) return cleaned;

    var p = splitPersonName(cleaned, patronymicOverride);
    if (p.name) return p.patronymic ? (p.name + ' ' + p.patronymic) : p.name;
    if (p.surname) return p.surname;
    return cleaned;
  }

  global.AsgardPersonName = {
    clean: clean,
    isInitial: isInitial,
    looksPatronymic: looksPatronymic,
    splitPersonName: splitPersonName,
    namePatronymic: namePatronymic
  };
})(typeof window !== 'undefined' ? window : globalThis);
