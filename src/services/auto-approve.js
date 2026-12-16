'use strict';

/**
 * D-549 (01.12.2026, заказчик): «счета от этих контрагентов уходят бухгалтеру
 * без согласования директора». Виктория Тумаева просила для Манго, ППР, ОССП,
 * Яндекс Такси, Саммит Системс, Ликард.
 *
 * ЧТО ЗДЕСЬ. Правила автосогласования: список контрагентов (по ИНН) с лимитом
 * суммы или без ограничений. Правило решает, попадёт ли счёт в очередь
 * директора или уйдёт сразу бухгалтерии.
 *
 * ГДЕ ХРАНИМ. В существующей таблице `settings` (ключ-значение), как
 * `director_tender_threshold_rub`. Отдельная таблица не нужна: строк единицы,
 * читаются на каждом счёте, пишутся раз в месяц. Плюс `settings` уже отдаётся
 * через общий API и видна в аудите.
 *
 * ПОЧЕМУ ПО ИНН, А НЕ ПО ИМЕНИ. На проде у контрагентов есть дубли с разными
 * ИНН: «ООО ППР» существует как 7840117279 и как 7743036465 (счета шли на
 * второй — 3 шт на 401 000 ₽), «Яндекс Такси» — запись 7704340310 и запись
 * без ИНН вообще. Имя — это то, как поставщик себя назвал в счёте; ИНН —
 * единственный устойчивый ключ. Имя ищем только как fallback для записей
 * без ИНН.
 *
 * ОГРАНИЧЕНИЕ СРАВНЕНИЯ. Лимит сравниваем с СУММОЙ СЧЁТА С НДС (`amount`) —
 * это то, что реально уйдёт со счёта. Заказчик подтвердил 01.12.2026.
 */

/** Ключ в таблице settings. */
const SETTINGS_KEY = 'auto_approve_contractors';

/** Кэш правил: настройку правят редко, а счета читаются постоянно. */
let _cache = { at: 0, rules: null };
const CACHE_TTL_MS = 60 * 1000;

/** Только цифры: ИНН из счёта приходит с пробелами и «ИНН». */
function digitsInn(v) {
  return String(v == null ? '' : v).replace(/\D/g, '');
}

function isValidInn(inn) {
  const d = digitsInn(inn);
  return d.length === 10 || d.length === 12;
}

/** Нормализовать имя для сравнения: регистр, кавычки, лишние пробелы. */
function normName(v) {
  return String(v == null ? '' : v)
    .toLowerCase()
    .replace(/[«»""'`]/g, '')
    .replace(/\b(ооо|оао|зао|пао|ао|ип)\b/g, '')
    .replace(/[^a-zа-я0-9]+/gi, ' ')
    .trim();
}

/**
 * Прочитать правила из settings.
 * @returns {Promise<Array<{inn:string,name:string,limit:number|null,unlimited:boolean,note:string}>>}
 */
async function loadRules(db, opts = {}) {
  const now = Date.now();
  if (!opts.noCache && _cache.rules && (now - _cache.at) < CACHE_TTL_MS) {
    return _cache.rules;
  }
  let rules = [];
  try {
    const r = await db.query('SELECT value_json FROM settings WHERE key=$1', [SETTINGS_KEY]);
    if (r.rows[0]) {
      const raw = r.rows[0].value_json;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) rules = parsed;
    }
  } catch (e) {
    // Битые настройки не должны ронять отправку счёта: работаем как без правил,
    // то есть всё идёт директору — безопасное поведение по умолчанию.
    console.warn('[auto-approve] не удалось прочитать правила: ' + (e && e.message));
    rules = [];
  }
  _cache = { at: now, rules };
  return rules;
}

function clearCache() {
  _cache = { at: 0, rules: null };
}

/**
 * Найти правило для счёта.
 *
 * @param {object} db
 * @param {{inn?:string, amount?:number|string, supplierName?:string}} doc
 * @returns {Promise<{matched:boolean, mode:'unlimited'|'within_limit'|'over_limit'|null,
 *                    limit:number|null, rule:object|null, by:'inn'|'name'|null}>}
 */
async function matchRule(db, doc = {}) {
  const rules = await loadRules(db);
  const none = { matched: false, mode: null, limit: null, rule: null, by: null };
  if (!rules.length) return none;

  const inn = digitsInn(doc.inn);
  const amount = Number(doc.amount) || 0;
  const name = normName(doc.supplierName);

  // 1. По ИНН — основной путь.
  let rule = null;
  let by = null;
  if (inn) {
    rule = rules.find((r) => digitsInn(r.inn) === inn) || null;
    if (rule) by = 'inn';
  }
  // 2. Fallback по имени — для поставщиков без ИНН (напр. «Яндекс Такси» #5).
  if (!rule && name) {
    rule = rules.find((r) => {
      const rn = normName(r.name);
      return rn && (rn === name || (rn.length >= 5 && name.includes(rn)));
    }) || null;
    if (rule) by = 'name';
  }
  if (!rule) return none;

  // 3. Решение по сумме. «Без ограничений» — всегда пропускаем.
  if (rule.unlimited || rule.limit == null) {
    return { matched: true, mode: 'unlimited', limit: null, rule, by };
  }
  const limit = Number(rule.limit) || 0;
  // Сравнение «до копейки»: лимит 150 000 и счёт 150 000,00 — проходят.
  if (amount <= limit + 0.005) {
    return { matched: true, mode: 'within_limit', limit, rule, by };
  }
  return { matched: true, mode: 'over_limit', limit, rule, by };
}

/**
 * Проверить и нормализовать список правил перед записью.
 * @returns {{ok:boolean, rules?:Array, error?:string}}
 */
function normalizeRules(input) {
  if (!Array.isArray(input)) return { ok: false, error: 'Ожидался список контрагентов' };
  const out = [];
  const seen = new Set();
  for (let i = 0; i < input.length; i++) {
    const r = input[i] || {};
    const inn = digitsInn(r.inn);
    const name = String(r.name || '').trim().slice(0, 200);

    // ИНН обязателен: без него правило не привязать к счёту. Запись без ИНН
    // в справочнике — повод завести карточку поставщика, а не ослаблять правило.
    if (!inn) return { ok: false, error: `Строка ${i + 1}: укажите ИНН` };
    if (!isValidInn(inn)) {
      return { ok: false, error: `Строка ${i + 1}: ИНН должен быть 10 или 12 цифр (сейчас ${inn.length})` };
    }
    if (seen.has(inn)) return { ok: false, error: `Строка ${i + 1}: ИНН ${inn} уже есть в списке` };
    seen.add(inn);

    const unlimited = r.unlimited === true;
    let limit = null;
    if (!unlimited) {
      const raw = r.limit;
      // Пустой лимит при снятом флаге — это ошибка ввода, а не «без лимита»:
      // иначе правило незаметно превратится в безлимитное.
      if (raw == null || raw === '') {
        return { ok: false, error: `Строка ${i + 1}: укажите лимит или отметьте «без ограничений»` };
      }
      limit = Number(String(raw).replace(/\s/g, '').replace(',', '.'));
      if (!Number.isFinite(limit) || limit < 0) {
        return { ok: false, error: `Строка ${i + 1}: лимит должен быть числом не меньше нуля` };
      }
      limit = Math.round(limit * 100) / 100;
    }
    out.push({
      inn,
      name: name || ('ИНН ' + inn),
      limit,
      unlimited,
      note: String(r.note || '').slice(0, 500),
    });
  }
  return { ok: true, rules: out };
}

/** Записать правила. Аудит — отдельной записью в settings, это деньги. */
async function saveRules(db, rules, userId) {
  const payload = JSON.stringify(rules);
  await db.query(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = $2, updated_at = NOW()`,
    [SETTINGS_KEY, payload]);
  clearCache();
  // След правки: кто и когда менял правила. Отдельным ключом, потому что
  // doc_registry_audit требует doc_id NOT NULL и привязан к карточке реестра —
  // подставлять туда произвольный id значило бы соврать в истории документа.
  try {
    await db.query(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json = $2::jsonb, updated_at = NOW()`,
      [`${SETTINGS_KEY}_last`, JSON.stringify({
        at: new Date().toISOString(),
        userId: userId || null,
        count: rules.length,
        rules,
      })]);
  } catch (_) { /* аудит не должен ломать сохранение */ }
  return rules;
}

module.exports = {
  SETTINGS_KEY,
  loadRules,
  matchRule,
  normalizeRules,
  saveRules,
  clearCache,
  isValidInn,
  digitsInn,
  normName,
};
