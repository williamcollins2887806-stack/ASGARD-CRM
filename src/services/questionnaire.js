'use strict';
/**
 * Опросные листы: сервис чтения шаблонов и работы с заполнениями.
 *
 * КЛЮЧЕВОЕ ПРАВИЛО СЛИЯНИЯ (требование заказчика):
 *   пустое поле      -> заполняем значением ИИ
 *   совпадает        -> не трогаем, молчим
 *   расходится       -> НЕ перезаписываем, кладём в conflicts на решение
 *   ИИ не уверен     -> не трогаем вообще
 *
 * Молча ничего не перезаписывается: «уверен» у модели не равно «прав».
 * Причина — ошибки STT и оговорки клиента. Оператор видит цитату и решает.
 */

const fs = require('fs');
const path = require('path');

const SHEETS_PATH = path.join(__dirname, '..', '..', 'config', 'questionnaires', 'sheets.json');

/** Приоритетные статусы, при которых лист считается «в работе». */
const OPEN_STATUSES = ['draft', 'complete'];

let _cache = null;

/** Загружаем JSON один раз за процесс. */
function loadSheets() {
  if (_cache) return _cache;
  if (!fs.existsSync(SHEETS_PATH)) {
    throw new Error('Нет config/questionnaires/sheets.json — запустите node tools/build_questionnaires.js');
  }
  _cache = JSON.parse(fs.readFileSync(SHEETS_PATH, 'utf8'));
  return _cache;
}

function listTemplates() {
  const d = loadSheets();
  return d.sheets.map((s) => ({
    code: s.code,
    title: s.title,
    purpose: s.purpose,
    questions: s.blocks.reduce((n, b) => n + b.items.length, 0),
    blocks: s.blocks.length,
  }));
}

function getTemplate(code) {
  const d = loadSheets();
  return d.sheets.find((s) => String(s.code) === String(code)) || null;
}

/** Плоский список вопросов листа: удобно для подсказок и подсчёта. */
function flattenItems(template) {
  const out = [];
  for (const b of template.blocks || []) {
    for (const it of b.items || []) out.push({ ...it, blockIndex: b.index, blockTitle: b.title });
  }
  return out;
}

/** Валидация qid: только те, что есть в шаблоне. */
function knownQids(template) {
  return new Set(flattenItems(template).map((i) => i.qid));
}

/** Значение считается заполненным, если это не пустая строка и не null. */
function isFilled(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

/** Нормализация для сравнения: регистр, пробелы, ё/е, кавычки. */
function normValue(v) {
  return String(v == null ? '' : v)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Совпадают ли значения по смыслу.
 * Для choice сравниваем нормализованно; для чисел — как числа.
 * Расхождением считаем только уверенное различие: если строки похожи
 * (одна содержит другую), это скорее уточнение, чем противоречие.
 */
function valuesAgree(a, b) {
  const na = normValue(a);
  const nb = normValue(b);
  if (!na || !nb) return false;
  if (na === nb) return true;

  const fa = parseFloat(na.replace(',', '.'));
  const fb = parseFloat(nb.replace(',', '.'));
  if (Number.isFinite(fa) && Number.isFinite(fb) && fa === fb) return true;

  // Одна строка целиком содержит другую — считаем согласием.
  // «2014, чистили в 2023» vs «2023» — это не противоречие.
  if (na.includes(nb) || nb.includes(na)) return true;

  return false;
}

/**
 * Слияние ответов ИИ с тем, что уже введено.
 *
 * @param {object} fill — строка questionnaire_fills
 * @param {object} template — шаблон
 * @param {object} aiAnswers — {qid: {value, quote}} либо {qid: value}
 * @param {number|null} actorId — кто запустил (для аудита)
 * @returns {{answers, aiFilled, aiSuggested, conflicts, changed, conflictsAdded}}
 */
function mergeAiAnswers(fill, template, aiAnswers, actorId) {
  const valid = knownQids(template);
  const answers = { ...(fill.answers || {}) };
  const aiFilled = { ...(fill.ai_filled || {}) };
  // Новое слияние пересобирает предложения с нуля: старые «нерешённые»
  // расхождения не должны накапливаться между прогонами.
  const aiSuggested = {};
  const conflicts = [];
  let changed = 0;

  const now = new Date().toISOString();

  for (const [qid, raw] of Object.entries(aiAnswers || {})) {
    if (!valid.has(qid)) continue;                 // вопрос удалён из листа
    const value = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
    const quote = raw && typeof raw === 'object' ? (raw.quote || null) : null;
    const confident = raw && typeof raw === 'object' ? raw.confident !== false : true;

    if (!isFilled(value)) continue;                // ИИ не выдумывает
    if (!confident) continue;                      // не уверен — не трогаем

    const human = answers[qid];

    if (!isFilled(human)) {
      // Поле пустое — заполняем, помечаем авторством ИИ.
      answers[qid] = typeof value === 'string' ? value.trim() : value;
      aiFilled[qid] = { value: answers[qid], quote, at: now };
      changed++;
      continue;
    }

    if (valuesAgree(human, value)) continue;       // согласны — молчим

    // Расхождение: НЕ перезаписываем, показываем оператору.
    aiSuggested[qid] = { value: typeof value === 'string' ? value.trim() : value, quote, at: now };
    conflicts.push({
      qid,
      human,
      ai: aiSuggested[qid].value,
      quote,
      at: now,
    });
  }

  return { answers, aiFilled, aiSuggested, conflicts, changed, conflictsAdded: conflicts.length };
}

/** Процент заполнения по всем вопросам листа (пустые считаются незаполненными). */
function completionPct(template, answers) {
  const items = flattenItems(template);
  if (!items.length) return 0;
  const filled = items.filter((it) => isFilled((answers || {})[it.qid])).length;
  return Math.round((filled / items.length) * 100);
}

/** Детализация по блокам — для рельса в модалке. */
function blockProgress(template, answers) {
  return (template.blocks || []).map((b) => {
    const total = b.items.length;
    const done = b.items.filter((it) => isFilled((answers || {})[it.qid])).length;
    return { index: b.index, title: b.title, done, total, pct: total ? Math.round((done / total) * 100) : 0 };
  });
}

/** Статус по факту заполнения: черновик или готов. */
function computeStatus(template, answers) {
  return completionPct(template, answers) >= 100 ? 'complete' : 'draft';
}

module.exports = {
  SHEETS_PATH,
  OPEN_STATUSES,
  loadSheets,
  listTemplates,
  getTemplate,
  flattenItems,
  knownQids,
  isFilled,
  normValue,
  valuesAgree,
  mergeAiAnswers,
  completionPct,
  blockProgress,
  computeStatus,
};
