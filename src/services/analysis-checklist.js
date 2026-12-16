/**
 * analysis-checklist.js — чек-лист анализа тендера (D-203).
 *
 * Порядок работы, который закрепляет чек-лист (как в задаче):
 *   1) прочитать ТЗ (файлы тендера рядом во вкладке «Чек-лист»);
 *   2) изучить компанию-заказчика;
 *   3) выписать свои вопросы;
 *   4) позвонить клиенту и заполнить базовые вопросы;
 *   5) сохранить чек-лист — он остаётся в карточке анализа.
 *
 * Шаблон вопросов редактируется из настроек (ADMIN / HEAD_TO) и хранится в
 * `settings.key = 'analysis_checklist_template'`. Здесь — только дефолт и
 * нормализация; хардкода вопросов во фронте нет.
 */

/**
 * Подсказки-примеры к дефолтным вопросам.
 *
 * Требование РП (21.11.2026): в каждом поле — полупрозрачный пример, что
 * туда писать. Без него чек-лист заполняют формально («да», «нет»), и
 * анализ получается пустым.
 *
 * Ключ — начало текста вопроса. Если вопрос отредактировали в настройках,
 * подсказка просто не найдётся: лучше без примера, чем с чужим.
 */
const QUESTION_HINTS = {
  'Есть постоянные подрядчики': 'Например: «Работаем с двумя подрядчиками, оба местные. Мы для них третий — берут по цене».',
  'Как часто делаете такие работы': 'Например: «Чистим два раза в год, последний раз в мае 2026, делали сами».',
  'Были проблемы в прошлых работах': 'Например: «В 2025 подрядчик не уложился в остановку на 3 дня, больше не приглашали».',
  'Работа плановая или внеплановая': 'Например: «Плановая, встаёт в график капремонта на июль 2027».',
  'Бюджет уже есть': 'Например: «Бюджет 4,2 млн с НДС, но можем двигать в пределах 10%».',
  'Что важнее — цена или результат': 'Например: «Важнее уложиться в остановку, цена вторична».',
  'Есть уже желающие на этот тендер': 'Например: «Пригласили четырёх, двое уже смотрели объект».',
  'Переторжка будет': 'Например: «Да, по трём лучшим. Решает цена».',
  'Кто финально решает': 'Например: «Главный инженер, но согласует с нами техническую часть».',
  'Отклонения от ТЗ или ДВ возможны': 'Например: «По объёмам нет, по срокам можно сдвинуть на неделю».',
  'Сколько заездов на объект': 'Например: «Один заезд, 10 рабочих дней, с 05.07 по 20.07.2027».',
  'Режим работ: 1 смена': 'Например: «Две смены по 12 часов, объект работает круглосуточно».',
  'Какой состав бригады требуется': 'Например: «2 слесаря, 1 сварщик с НАКС, 1 мастер. Наблюдающий — от них».',
  'Кто предоставляет наблюдающего': 'Например: «Заказчик даёт своего, мы не включаем в смету».',
  'Какое оборудование и техника нужны': 'Например: «Нужен кран 25 т — берём в аренду. УВД КАМАТ есть свой».',
  'Нужны ли допуски и удостоверения': 'Например: «Нужна группа по газу и работа на высоте. У бригады всё есть».',
  'Есть ли ограничения по доступу': 'Например: «Пропуска за 3 дня, въезд с 8 до 18, ночная смена по согласованию».'
};

/** Подсказка по тексту вопроса: первое совпадение по началу. */
function hintForQuestion(text) {
  const t = String(text || '').trim();
  if (!t) return '';
  for (const key of Object.keys(QUESTION_HINTS)) {
    if (t.startsWith(key) || t.indexOf(key) === 0) return QUESTION_HINTS[key];
  }
  // Мягкий поиск: ключ встречается в тексте вопроса.
  for (const key of Object.keys(QUESTION_HINTS)) {
    if (t.toLowerCase().includes(key.toLowerCase())) return QUESTION_HINTS[key];
  }
  return '';
}

// 10 базовых вопросов «Звонок по тендеру» — формулировки из задачи, дословно.
const DEFAULT_QUESTIONS = [
  'Есть постоянные подрядчики? Мы для массы или ищете подешевле?',
  'Как часто делаете такие работы? Когда последний раз?',
  'Были проблемы в прошлых работах? Какие?',
  'Работа плановая или внеплановая?',
  'Бюджет уже есть? Если нет — можно назвать порядок цен и посмотреть на реакцию.',
  'Что важнее — цена или результат?',
  'Есть уже желающие на этот тендер?',
  'Переторжка будет? Победитель по низкой цене или цена не решающий фактор?',
  'Кто финально решает, кого брать?',
  'Отклонения от ТЗ или ДВ возможны?'
];

/**
 * Технические вопросы — то, из чего собирается техплан (сроки, бригада, МТР).
 *
 * Без них Мимар писал «Рабочий (исполнитель)», а ТО не мог ответить заказчику
 * «сколько человек, кого именно, на сколько дней, что за оборудование».
 * Спрашиваем при анализе — до просчёта, а не после.
 */
const TECH_QUESTIONS = [
  'Сколько заездов на объект и какой период работ по каждому?',
  'Режим работ: 1 смена, 2 смены, 3 смены или 24/7? Сколько часов в смене?',
  'Какой состав бригады требуется: ИТР, мастер, слесари, сварщики (НАКС), изолировщики, наблюдающие?',
  'Кто предоставляет наблюдающего/спасателя — мы или заказчик?',
  'Какое оборудование и техника нужны? Что у нас есть на складе, что закупаем или берём в аренду?',
  'Нужны ли допуски и удостоверения (высота, НАКС, газ, ОТ)? Есть ли они у бригады?',
  'Есть ли ограничения по доступу на площадку (пропуска, время заезда, карантин)?'
];

const SETTINGS_KEY = 'analysis_checklist_template';
const FREE_SLOTS = 2;
const MAX_QUESTIONS = 40;
const MAX_TEXT_LEN = 500;

/** Дефолтный шаблон: 10 базовых вопросов + техническая секция + 2 свободные строки. */
function buildDefaultTemplate() {
  const items = DEFAULT_QUESTIONS.map((text, i) => ({
    id: 'q' + (i + 1),
    text,
    kind: 'question',
    required: true,
    hint: hintForQuestion(text)
  }));
  // Технические вопросы идут до свободных строк: это чек-лист «что нужно
  // посчитать», а не «что ещё спросить».
  items.push(...buildTechQuestions());
  for (let i = 0; i < FREE_SLOTS; i++) {
    items.push({
      id: 'free' + (i + 1),
      text: 'Свободный вопрос ' + (i + 1),
      kind: 'free',
      required: false
    });
  }
  return items;
}

/**
 * Техническая секция шаблона.
 *
 * Отдельной функцией, а не частью buildDefaultTemplate: сохранённые шаблоны
 * в settings остаются прежними (плюс блок дописывается при нормализации),
 * поэтому у существующих карточек ничего не «прыгает».
 */
function buildTechQuestions() {
  return TECH_QUESTIONS.map((text, i) => ({
    id: 'tech' + (i + 1),
    text,
    kind: 'tech',
    required: false,
    hint: hintForQuestion(text)
  }));
}

const DEFAULT_TEMPLATE = buildDefaultTemplate();

function cleanText(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LEN);
}

/**
 * Приводит произвольный вход к валидному шаблону.
 * Пустой/битый вход → дефолт. id уникальны, тексты непусты, свободные слоты
 * добавляются в конец, если их нет (иначе форма потеряет строки свободного ввода).
 */
function normalizeTemplate(raw) {
  let items = null;
  if (Array.isArray(raw)) items = raw;
  else if (raw && Array.isArray(raw.questions)) items = raw.questions;
  else if (raw && Array.isArray(raw.items)) items = raw.items;
  if (!items) return buildDefaultTemplate();

  const seen = new Set();
  const out = [];
  for (const it of items) {
    if (!it) continue;
    const text = cleanText(typeof it === 'string' ? it : it.text);
    if (!text) continue;
    let id = cleanText(typeof it === 'string' ? '' : it.id).replace(/[^A-Za-z0-9_-]/g, '');
    const rawKind = it && it.kind;
    const kind = (rawKind === 'free' || rawKind === 'tech') ? rawKind : 'question';
    if (!id || seen.has(id)) id = (kind === 'free' ? 'free' : (kind === 'tech' ? 'tech' : 'q')) + (out.length + 1);
    while (seen.has(id)) id = id + '_' + (out.length + 1);
    seen.add(id);
    out.push({
      id,
      text,
      kind,
      // ── Подсказка-пример (21.11.2026) ──────────────────────────────────
      // Раньше поле `hint` терялось при нормализации, и под вопросом было
      // пусто. РП не понимал, что писать в ответ. Если подсказки нет в
      // шаблоне — берём из словаря по тексту вопроса.
      hint: cleanText(it && it.hint) || hintForQuestion(text),
      // Технические вопросы по умолчанию необязательные: не блокируем закрытие
      // анализа, если ТО ещё не получил ответ по допуска.
      required: kind === 'free' || kind === 'tech' ? false : (it.required !== false)
    });
    if (out.length >= MAX_QUESTIONS) break;
  }
  if (!out.length) return buildDefaultTemplate();

  // Техническая секция: дописываем, если её нет. Существующие вопросы и их id
  // не трогаем — сохранённые чек-листы продолжают читаться.
  const hasTech = out.some((x) => x.kind === 'tech');
  if (!hasTech) {
    buildTechQuestions().forEach((tq) => {
      let id = tq.id;
      while (seen.has(id)) id = id + '_x';
      seen.add(id);
      out.push({ id, text: tq.text, kind: 'tech', required: false,
        hint: tq.hint || hintForQuestion(tq.text) });
    });
  }

  // Гарантируем наличие свободных строк — иначе ТО не сможет дописать свой вопрос.
  const freeCount = out.filter((x) => x.kind === 'free').length;
  for (let i = freeCount; i < FREE_SLOTS; i++) {
    let id = 'free' + (i + 1);
    while (seen.has(id)) id = id + '_x';
    seen.add(id);
    out.push({ id, text: 'Свободный вопрос ' + (i + 1), kind: 'free', required: false });
  }
  return out;
}

/** Шаблон из настроек; при отсутствии/поломке — дефолт (никогда не бросает). */
async function getTemplate(db) {
  try {
    const r = await db.query('SELECT value_json FROM settings WHERE key = $1', [SETTINGS_KEY]);
    if (!r.rows[0]) return buildDefaultTemplate();
    let v = r.rows[0].value_json;
    if (typeof v === 'string') {
      try { v = JSON.parse(v); } catch (_) { v = null; }
    }
    return normalizeTemplate(v);
  } catch (_) {
    return buildDefaultTemplate();
  }
}

/**
 * Достаёт значение из ответа. Формат может быть строкой (старые снимки,
 * ручной ввод РП) или объектом `{value, source, reason}` после автозаполнения
 * Мимира и ручных отметок с причиной.
 *
 * ── Почему это отдельная функция (22.11.2026) ─────────────────────────────
 * `cleanText(a[q.id])` на объекте давал «[object Object]» — непустую строку.
 * Чек-лист считался заполненным, хотя в поле лежал мусор. Теперь объект
 * читаем по полю `value`, а если его нет — ответа не существует.
 */
function answerValue(raw) {
  if (raw == null) return '';
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw.value != null ? String(raw.value) : '';
  }
  return String(raw);
}

/** Причина ручной отметки (для обязательных вопросов). */
function answerReason(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw.reason != null ? String(raw.reason).trim() : '';
  }
  return '';
}

function answerSource(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw.source != null ? String(raw.source) : '';
  }
  return '';
}

/**
 * Проверка заполненности: все `required` из шаблона должны быть закрыты.
 *
 * ── Что значит «закрыт» (30.11.2026) ──────────────────────────────────────
 *  1. есть ответ (строкой или `{value}`) — это норма, обосновывать нечего;
 *  2. пункт снят явно — `{source:'rp_manual', reason:'…'}` без ответа.
 *     Так закрывают «не наше», «уточняется у заказчика», «в документах нет
 *     данных». Причина тут обязательна, иначе руководство не поймёт, почему
 *     обязательный пункт закрыт без ответа.
 *
 * ── Что было сломано ─────────────────────────────────────────────────────
 * Раньше `rp_manual` требовал И ответа, И причины, а фронт ставил
 * `rp_manual` на любой набранный текст — из-за этого обычный ответ РП,
 * полученный звонком, нельзя было сохранить без «обоснования». Теперь
 * `rp_manual` приходит только от действия «Закрыть без ответа».
 *
 * Возвращает { ok, missing: [{id, text, need_reason?}] }.
 */
function validateAnswers(template, answers) {
  const tpl = Array.isArray(template) && template.length ? template : buildDefaultTemplate();
  const a = (answers && typeof answers === 'object') ? answers : {};
  const missing = [];
  for (const q of tpl) {
    if (!q.required) continue;
    const raw = a[q.id];
    const val = cleanText(answerValue(raw));
    const src = answerSource(raw);
    const reason = answerReason(raw);
    // Снято без ответа: достаточно причины.
    if (!val) {
      if (src === 'rp_manual' && reason) continue;
      missing.push({ id: q.id, text: q.text, need_reason: src === 'rp_manual' });
    }
  }
  return { ok: missing.length === 0, missing };
}

module.exports = {
  DEFAULT_TEMPLATE,
  DEFAULT_QUESTIONS,
  TECH_QUESTIONS,
  SETTINGS_KEY,
  FREE_SLOTS,
  buildDefaultTemplate,
  buildTechQuestions,
  normalizeTemplate,
  getTemplate,
  validateAnswers
};
