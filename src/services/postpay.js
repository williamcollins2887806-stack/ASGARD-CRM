'use strict';

/**
 * D-557 (01.12.2026, заказчик): «если срок для постоплаты прошёл — ждём
 * подтверждения бухгалтера. никак иначе».
 *
 * ПРОБЛЕМА. Для предоплатных счетов правило «срок прошёл = оплачен» работает:
 * деньги ушли до срока, счёт закрыт. Но у ПОСТОПЛАТЫ наоборот: сначала
 * получаем товар/услугу, потом платим. Прошедший срок там означает «должны
 * заплатить», а НЕ «уже заплатили». Автоматическая отметка оплаты по сроку
 * для постоплаты — прямая ложь в учёте: деньги ещё не ушли, а счёт закрыт.
 *
 * Поэтому правило различается:
 *   предоплата: срок прошёл  -> можно отметить оплаченным (деньги ушли)
 *   постоплата: срок прошёл  -> ЖДЁМ ПОДТВЕРЖДЕНИЯ БУХГАЛТЕРА, ничего не ставим
 *
 * Кто постоплатный — задаётся настройкой settings.postpay_contractors
 * (список ИНН и/или фрагментов названий). Если настройки нет — работаем по
 * встроенному списку заказчика (Альфа-Лаб, ВсеИнструменты, Экопром,
 * Якуттранс, Комус, Офисмаг).
 */

const SETTINGS_KEY = 'postpay_contractors';

/** Список из письма заказчика 01.12.2026. */
const DEFAULT_POSTPAY = [
  { match: 'альфа-лаб', label: 'Альфа-Лаб' },
  { match: 'альфа лаб', label: 'Альфа-Лаб' },
  { match: 'всеинструмент', label: 'ВсеИнструменты' },
  { match: 'экопром', label: 'Экопром' },
  { match: 'якуттранс', label: 'Якуттранс' },
  { match: 'якуттранскарго', label: 'Якуттранс' },
  { match: 'комус', label: 'Комус' },
  { match: 'офисмаг', label: 'Офисмаг' },
];

let _cache = { at: 0, list: null };
const TTL = 60 * 1000;

function norm(v) {
  return String(v || '').toLowerCase().replace(/[«»""'`]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * Прочитать настройку постоплатных контрагентов.
 * @returns {Promise<Array<{match:string,label:string,inn:string|null}>>}
 */
async function loadPostpay(db, opts = {}) {
  const now = Date.now();
  if (!opts.noCache && _cache.list && (now - _cache.at) < TTL) return _cache.list;
  let list = DEFAULT_POSTPAY.map((x) => ({ match: norm(x.match), label: x.label, inn: null }));
  try {
    const r = await db.query('SELECT value_json FROM settings WHERE key=$1', [SETTINGS_KEY]);
    if (r.rows[0]) {
      const raw = r.rows[0].value_json;
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed) && parsed.length) {
        list = parsed.map((x) => ({
          match: norm(x.match || x.name || ''),
          label: String(x.label || x.name || x.match || ''),
          inn: String(x.inn || '').replace(/\D/g, '') || null,
        })).filter((x) => x.match || x.inn);
      }
    }
  } catch (e) {
    // Битые настройки не должны ломать учёт: остаёмся на встроенном списке,
    // он безопаснее — больше контрагентов требуют подтверждения бухгалтера.
    console.warn('[postpay] настройка не прочитана, беру встроенный список: ' + (e && e.message));
  }
  _cache = { at: now, list };
  return list;
}

function clearCache() { _cache = { at: 0, list: null }; }

/**
 * Это постоплатный контрагент?
 * @param {object} db
 * @param {{name?:string, inn?:string}} doc
 * @returns {Promise<{isPostpay:boolean, matched:string|null}>}
 */
async function isPostpayContractor(db, doc = {}) {
  const list = await loadPostpay(db);
  const inn = String(doc.inn || '').replace(/\D/g, '');
  const name = norm(doc.name);
  for (const x of list) {
    if (x.inn && inn && x.inn === inn) return { isPostpay: true, matched: x.label };
    if (x.match && name && name.includes(x.match)) return { isPostpay: true, matched: x.label };
  }
  return { isPostpay: false, matched: null };
}

/**
 * Можно ли АВТОМАТИЧЕСКИ отметить этот счёт оплаченным по прошедшему сроку.
 *
 * Возвращает решение с причиной, чтобы вызывающий код мог не только не ставить
 * отметку, но и объяснить человеку, почему счёт остался висеть.
 *
 * @returns {Promise<{autoAllowed:boolean, reason:string, hint:string, matched?:string}>}
 */
async function checkAutoPayAllowed(db, doc = {}) {
  const { isPostpay, matched } = await isPostpayContractor(db, doc);
  if (isPostpay) {
    return {
      autoAllowed: false,
      reason: 'postpay_needs_buh',
      matched,
      hint: 'Постоплатному контрагенту (' + (matched || 'постоплата') + ') оплату подтверждает бухгалтер — '
        + 'прошедший срок значит «должны заплатить», а не «уже заплатили».',
    };
  }
  return {
    autoAllowed: true,
    reason: 'prepaid_due_passed',
    hint: 'Предоплатный расход: срок прошёл — деньги ушли, можно отметить оплаченным.',
  };
}

/** Записать список (для настроек). */
async function savePostpay(db, list, userId) {
  const clean = (Array.isArray(list) ? list : []).map((x) => ({
    match: norm(x.match || x.name || ''),
    label: String(x.label || x.name || x.match || '').slice(0, 120),
    inn: String(x.inn || '').replace(/\D/g, '') || null,
  })).filter((x) => x.match || x.inn);
  await db.query(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json=$2, updated_at=NOW()`,
    [SETTINGS_KEY, JSON.stringify(clean)]);
  clearCache();
  try {
    await db.query(
      `INSERT INTO settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value_json=$2::jsonb, updated_at=NOW()`,
      [SETTINGS_KEY + '_last', JSON.stringify({ at: new Date().toISOString(), userId: userId || null, count: clean.length })]);
  } catch (_) { /* аудит не критичен */ }
  return clean;
}

module.exports = {
  SETTINGS_KEY,
  DEFAULT_POSTPAY,
  loadPostpay,
  isPostpayContractor,
  checkAutoPayAllowed,
  savePostpay,
  clearCache,
};
