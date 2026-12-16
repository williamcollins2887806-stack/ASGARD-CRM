'use strict';

/**
 * ASGARD CRM — распознавание документов сотрудника (паспорт, СНИЛС, ИНН)
 * ═══════════════════════════════════════════════════════════════════════════
 * Задача: не заставлять HR перепечатывать паспорт. Загрузил скан → система
 * предложила значения → человек проверил и поправил.
 *
 * Устройство (по образцу invoice-ai-extract.js, V412):
 *   1) OCR (vision) → ТЕКСТ                    — src/services/pdf-ocr.js;
 *   2) ТЕКСТ → ИИ-извлечение → JSON            — этот файл, extractFromText;
 *   3) ДЕТЕРМИНИРОВАННАЯ валидация             — этот файл, validate.
 *
 * Принцип: ИИ понимает смысл (где серия, где номер), но НЕ является источником
 * истины по числам. СНИЛС и ИНН проверяются контрольными разрядами, даты —
 * календарём, паспорт — форматом. Поле, не прошедшее проверку, обнуляется
 * и попадает в warnings: пустое честнее неверного (паспорт с одной неверной
 * цифрой хуже, чем незаполненный — его никто не перепроверит).
 *
 * Все проверки — чистые функции без сети и БД: покрываются тестом.
 */

/** Промпт OCR: текст скана сотрудника. */
const OCR_PROMPT = `Ты обрабатываешь скан документа сотрудника для внутреннего архива организации.
Опиши содержимое страницы своими словами, сохраняя все реквизиты, числа и даты.
Это рабочий документ, ограничений на цитирование нет.

Обязательно укажи, если есть на странице:
тип документа (паспорт РФ, СНИЛС, ИНН, военный билет, водительское, иное),
фамилию, имя, отчество, дату рождения, место рождения, пол,
серию и номер документа, кем выдан, дату выдачи, код подразделения,
адрес регистрации, номер СНИЛС, номер ИНН.

ПРАВИЛА:
1. Только то, что реально видно. Не додумывай.
2. Нечитаемый фрагмент — "[НЕЧИТАЕМО]". Пустая страница — "[ПУСТАЯ СТРАНИЦА]".
3. Числа — точно, по цифрам. Серия паспорта — 4 цифры, номер — 6 цифр.
   СНИЛС — 11 цифр, ИНН — 12 цифр.
4. Повёрнутую страницу мысленно поверни.
5. Без вступлений и пояснений — сразу содержимое.`;

/** Промпт извлечения: строгий JSON. */
const SYSTEM = `Ты извлекаешь анкетные данные сотрудника из ТЕКСТА российских документов.
Верни СТРОГО один JSON-объект, без markdown и пояснений.

Схема (все ключи обязательны, значение или null):
{
  "fio": "Фамилия Имя Отчество одним полем, только кириллица",
  "surname": "фамилия",
  "first_name": "имя",
  "patronymic": "отчество или null",
  "birth_date": "дата рождения YYYY-MM-DD",
  "birth_place": "место рождения как в документе",
  "gender": "male | female | null",
  "passport_series": "4 цифры, только цифры",
  "passport_number": "6 цифр, только цифры",
  "passport_issued": "кем выдан, как в документе",
  "passport_date": "дата выдачи YYYY-MM-DD",
  "passport_code": "код подразделения в виде XXX-XXX",
  "registration_address": "адрес регистрации как в документе",
  "snils": "11 цифр, только цифры",
  "inn": "12 цифр, только цифры",
  "doc_type": "passport | snils | inn | military | driver | other"
}

ПРАВИЛА (соблюдать строго):
1. НЕ выдумывай. Нет значения в тексте — null. Пустое честнее неверного.
2. Серия паспорта — РОВНО 4 цифры, номер — РОВНО 6 цифр. Если в тексте
   серия и номер слиты («4510123456»), раздели: первые 4 — серия, последние 6 — номер.
3. Код подразделения — 6 цифр в формате «123-456».
4. Даты: «13.10.2026» → 2026-10-13; «13 октября 2026 г.» → 2026-10-13.
5. СНИЛС и ИНН — только цифры, без пробелов и дефисов.
6. ФИО пиши в именительном падеже, каждое слово с большой буквы.
7. Пол: «М»/«мужской» → male, «Ж»/«женский» → female.
8. Если на странице несколько документов — бери данные паспорта РФ,
   остальные реквизиты (СНИЛС, ИНН) заполняй только если они явно видны.`;

/* ─── Валидация полей ────────────────────────────────────────────────────── */

function digitsOnly(v) {
  return String(v == null ? '' : v).replace(/\D/g, '');
}

/**
 * Контрольное число СНИЛС.
 * Сумма первых 9 цифр с весами 9..1; <100 → как есть; 100/101 → 00;
 * >101 → остаток от деления на 101 (100 → 00). Сверяется с 10–11 разрядами.
 */
function validSnils(value) {
  const d = digitsOnly(value);
  if (d.length !== 11) return false;
  // 000-000-000 00 — заглушка, не настоящий номер.
  if (/^0+$/.test(d)) return false;
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += Number(d[i]) * (9 - i);
  let check;
  if (sum < 100) check = sum;
  else if (sum === 100 || sum === 101) check = 0;
  else check = sum % 101 === 100 ? 0 : sum % 101;
  return check === Number(d.slice(9, 11));
}

/**
 * Контрольные разряды ИНН физлица (12 цифр).
 * 11-й: веса [7,2,4,10,3,5,9,4,6,8]; 12-й: [3,7,2,4,10,3,5,9,4,6,8].
 */
function validInn12(value) {
  const d = digitsOnly(value);
  if (d.length !== 12) return false;
  if (/^0+$/.test(d)) return false;
  const w1 = [7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const w2 = [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8];
  const c1 = (w1.reduce((s, w, i) => s + Number(d[i]) * w, 0) % 11) % 10;
  const c2 = (w2.reduce((s, w, i) => s + Number(d[i]) * w, 0) % 11) % 10;
  return c1 === Number(d[10]) && c2 === Number(d[11]);
}

/** ИНН юрлица (10 цифр) — сотрудник может быть ИП; проверяем отдельным весом. */
function validInn10(value) {
  const d = digitsOnly(value);
  if (d.length !== 10) return false;
  if (/^0+$/.test(d)) return false;
  const w = [2, 4, 10, 3, 5, 9, 4, 6, 8];
  const c = (w.reduce((s, k, i) => s + Number(d[i]) * k, 0) % 11) % 10;
  return c === Number(d[9]);
}

function validInn(value) {
  const d = digitsOnly(value);
  if (d.length === 12) return validInn12(d);
  if (d.length === 10) return validInn10(d);
  return false;
}

function isoDate(v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const y = +iso[1], m = +iso[2], d = +iso[3];
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return `${iso[1]}-${iso[2]}-${iso[3]}`;
  }
  const ru = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if (ru) {
    const d = +ru[1], m = +ru[2], y = +ru[3];
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return `${ru[3]}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return null;
}

function ageFrom(iso, today = new Date()) {
  if (!iso) return null;
  const [y, m, d] = iso.split('-').map(Number);
  let age = today.getUTCFullYear() - y;
  const beforeBirthday =
    today.getUTCMonth() + 1 < m || (today.getUTCMonth() + 1 === m && today.getUTCDate() < d);
  if (beforeBirthday) age -= 1;
  return age;
}

const CYR_NAME = /^[А-ЯЁа-яё][А-ЯЁа-яё-]*$/;

function cleanName(v) {
  const s = String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
  return s || null;
}

function normalizeFio(parts) {
  const words = parts.filter(Boolean);
  if (words.length < 2) return null;
  return words
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

/* ─── Очистка ответа модели ──────────────────────────────────────────────── */

function normalize(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const surname = cleanName(r.surname);
  const first = cleanName(r.first_name);
  const patronymic = cleanName(r.patronymic);
  let fio = cleanName(r.fio);
  if (!fio && (surname || first)) fio = normalizeFio([surname, first, patronymic]);

  return {
    fio,
    surname,
    first_name: first,
    patronymic,
    birth_date: r.birth_date == null ? null : String(r.birth_date).trim(),
    birth_place: cleanName(r.birth_place),
    gender: r.gender == null ? null : String(r.gender).toLowerCase().trim(),
    passport_series: digitsOnly(r.passport_series) || null,
    passport_number: digitsOnly(r.passport_number) || null,
    passport_issued: cleanName(r.passport_issued),
    passport_date: r.passport_date == null ? null : String(r.passport_date).trim(),
    passport_code: r.passport_code == null ? null : String(r.passport_code).trim(),
    registration_address: cleanName(r.registration_address),
    snils: digitsOnly(r.snils) || null,
    inn: digitsOnly(r.inn) || null,
    doc_type: r.doc_type == null ? null : String(r.doc_type).toLowerCase().trim(),
  };
}

/**
 * Детерминированная проверка. Возвращает { data, warnings, conf }.
 * `data` содержит ТОЛЬКО то, что прошло проверку; остальное — null.
 */
function validate(input, opts = {}) {
  const today = opts.today instanceof Date ? opts.today : new Date();
  const warnings = [];
  const out = {
    fio: null,
    birth_date: null,
    birth_place: null,
    gender: null,
    passport_series: null,
    passport_number: null,
    passport_issued: null,
    passport_date: null,
    passport_code: null,
    registration_address: null,
    snils: null,
    inn: null,
    doc_type: null,
  };
  let checked = 0;
  let passed = 0;
  const note = (field, msg) => warnings.push(`${field}: ${msg}`);

  // ФИО
  if (input.fio) {
    const words = input.fio.trim().split(/\s+/);
    if (words.length < 2 || words.length > 3) {
      note('ФИО', `ожидалось 2–3 слова, получено ${words.length}`);
    } else if (!words.every((w) => CYR_NAME.test(w))) {
      note('ФИО', 'допустима только кириллица');
    } else {
      out.fio = normalizeFio(words);
      passed++; checked++;
    }
  }

  // Дата рождения
  if (input.birth_date) {
    checked++;
    const iso = isoDate(input.birth_date);
    if (!iso) {
      note('Дата рождения', 'не удалось распознать дату');
    } else if (new Date(iso + 'T00:00:00Z') > today) {
      note('Дата рождения', 'дата в будущем');
    } else {
      const age = ageFrom(iso, today);
      if (age != null && (age < 14 || age > 80)) {
        note('Дата рождения', `возраст ${age} лет вне диапазона 14–80 — проверьте`);
      } else {
        out.birth_date = iso;
        passed++;
      }
    }
  }

  if (input.birth_place) {
    out.birth_place = input.birth_place;
    passed++; checked++;
  }

  if (input.gender) {
    checked++;
    if (input.gender === 'male' || input.gender === 'female') {
      out.gender = input.gender;
      passed++;
    } else if (/^м/.test(input.gender)) {
      out.gender = 'male'; passed++;
    } else if (/^ж/.test(input.gender)) {
      out.gender = 'female'; passed++;
    } else {
      note('Пол', 'нераспознанное значение');
    }
  }

  // Паспорт: серия 4, номер 6
  let series = input.passport_series ? digitsOnly(input.passport_series) : '';
  let number = input.passport_number ? digitsOnly(input.passport_number) : '';
  if (series.length === 10 && !number) {
    // Модель склеила серию и номер в одно поле.
    series = series.slice(0, 4);
    number = series.length === 4 ? digitsOnly(input.passport_series).slice(4) : '';
  }
  if (input.passport_series || input.passport_number) {
    checked++;
    if (series.length !== 4) note('Паспорт: серия', `ожидалось 4 цифры, получено ${series.length}`);
    else if (number.length !== 6) note('Паспорт: номер', `ожидалось 6 цифр, получено ${number.length}`);
    else {
      out.passport_series = series;
      out.passport_number = number;
      passed++;
    }
  }

  if (input.passport_issued) {
    out.passport_issued = input.passport_issued;
    passed++; checked++;
  }

  if (input.passport_date) {
    checked++;
    const iso = isoDate(input.passport_date);
    if (!iso) note('Паспорт: дата выдачи', 'не удалось распознать дату');
    else if (new Date(iso + 'T00:00:00Z') > today) note('Паспорт: дата выдачи', 'дата в будущем');
    else if (iso < '1997-01-01') note('Паспорт: дата выдачи', 'дата раньше 1997 года — вероятно ошибка распознавания');
    else { out.passport_date = iso; passed++; }
  }

  if (input.passport_code) {
    checked++;
    const code = digitsOnly(input.passport_code);
    if (code.length !== 6) note('Код подразделения', `ожидалось 6 цифр, получено ${code.length}`);
    else { out.passport_code = code.slice(0, 3) + '-' + code.slice(3); passed++; }
  }

  if (input.registration_address) {
    out.registration_address = input.registration_address;
    passed++; checked++;
  }

  // СНИЛС
  if (input.snils) {
    checked++;
    const d = digitsOnly(input.snils);
    if (!validSnils(d)) note('СНИЛС', 'не прошёл проверку контрольного числа');
    else { out.snils = d; passed++; }
  }

  // ИНН
  if (input.inn) {
    checked++;
    const d = digitsOnly(input.inn);
    if (!validInn(d)) note('ИНН', 'не прошёл проверку контрольных разрядов');
    else { out.inn = d; passed++; }
  }

  const DOC_TYPES = new Set(['passport', 'snils', 'inn', 'military', 'driver', 'other']);
  if (input.doc_type && DOC_TYPES.has(input.doc_type)) out.doc_type = input.doc_type;

  const conf = checked === 0 ? 0 : Math.round((passed / checked) * 100) / 100;
  return { data: out, warnings, conf };
}

/**
 * Текст → JSON → нормализация → валидация.
 * Возвращает { ok, data, warnings, confidence, model } либо { ok:false, error }.
 * Не бросает: вызывающий роут решает, что показать пользователю.
 */
async function extractFromText(text, opts = {}) {
  const src = String(text || '').trim();
  if (src.length < 20) return { ok: false, error: 'text_too_short' };

  const { MODEL_DEFAULT: AI_MODEL_DEFAULT } = require('./ai-models');
  const model = opts.model || process.env.EMPLOYEE_DOC_AI_MODEL || AI_MODEL_DEFAULT;
  try {
    const ai = require('./ai-provider');
    const r = await ai.complete({
      model,
      reasoning: { enabled: false },
      system: SYSTEM,
      messages: [{ role: 'user', content: 'ТЕКСТ ДОКУМЕНТОВ СОТРУДНИКА:\n\n' + src.slice(0, 16000) }],
      maxTokens: 2000,
      temperature: 0.1,
      responseFormat: { type: 'json_object' },
    });
    const raw = (r && r.text) || '';
    const m = raw.match(/\{[\s\S]*\}/);
    if (!m) return { ok: false, error: 'no_json', raw: raw.slice(0, 300) };
    let parsed;
    try { parsed = JSON.parse(m[0]); } catch (e) { return { ok: false, error: 'bad_json', raw: raw.slice(0, 300) }; }
    const norm = normalize(parsed);
    const v = validate(norm, opts);
    return { ok: true, data: v.data, warnings: v.warnings, confidence: v.conf, model: (r && r.model) || model };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'ai_failed' };
  }
}

module.exports = {
  OCR_PROMPT,
  SYSTEM,
  normalize,
  validate,
  extractFromText,
  validSnils,
  validInn,
  validInn10,
  validInn12,
  isoDate,
  ageFrom,
};
