'use strict';

/**
 * src/services/site-rates.js — категория объекта и ставки из тарифной сетки.
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * Смета брала `rate_worker` / `rate_master` из дефолтов в коде (5500/7000)
 * независимо от объекта: `globalsToCalcSettings` их вообще не переносил.
 * Но в CRM есть `field_tariff_grid` — фактическая оплата смены по категории
 * объекта (земля 5500, тяжёлая земля 6500, МЛСП 8000–9000, склад 5000).
 * Отсюда два следствия, которые чинит этот модуль:
 *
 *   1. Категорию объекта надо хранить в карточке (`report_json.site_category`),
 *      потому что от неё зависит ставка, а значит ФОТ и цена.
 *   2. Ставки брать из тарифа по категории, а не из дефолта.
 *
 * ── Два словаря ───────────────────────────────────────────────────────────
 * Мимир отдаёт MLSP|LAND|LAND_HEAVY|WAREHOUSE (промпт mimir-auto-estimate),
 * а `field_tariff_grid.category` — mlsp|ground|ground_hard|warehouse|special.
 * `normalizeSiteCategory` сводит их к одному нижнему регистру.
 */

/** Канон категорий. Порядок — от тяжёлых условий к простым. */
const SITE_CATEGORIES = [
  { id: 'mlsp', label: 'МЛСП — морская платформа', hint: 'приразломная, ледостойкая, морской объект' },
  { id: 'ground_hard', label: 'Земля, тяжёлые условия', hint: 'газ, шахта, высота, зимовка, работа в цеху с вредностью' },
  { id: 'ground', label: 'Земля, обычные условия', hint: 'стандартная площадка заказчика' },
  { id: 'warehouse', label: 'Склад / цех', hint: 'работы на нашей территории, без выезда' }
];

const SITE_IDS = SITE_CATEGORIES.map((c) => c.id);

/** Синонимы Мимира и свободного текста → канон. */
const ALIASES = {
  mlsp: 'mlsp',
  'млсп': 'mlsp',
  platform: 'mlsp',
  offshore: 'mlsp',
  sea: 'mlsp',

  land_heavy: 'ground_hard',
  landheavy: 'ground_hard',
  ground_hard: 'ground_hard',
  hard: 'ground_hard',
  'тяжёлая': 'ground_hard',
  'тяжелая': 'ground_hard',

  land: 'ground',
  ground: 'ground',
  'земля': 'ground',

  warehouse: 'warehouse',
  'склад': 'warehouse',
  shop: 'warehouse',
  'цех': 'warehouse'
};

/**
 * Приводит значение из Мимира / карточки / свободного текста к канону.
 * Возвращает null, если распознать не удалось — вызывающий решает, что делать
 * (в UI это «не определена», а НЕ молчаливый `ground`).
 */
function normalizeSiteCategory(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return null;
  if (SITE_IDS.includes(s)) return s;
  if (ALIASES[s]) return ALIASES[s];
  // Свободный текст: ищем признаки в подстроке.
  if (/млсп|платформ|приразломн|морск/.test(s)) return 'mlsp';
  if (/тяжёл|вредн|шахт|зимов|арктик|газоопасн/.test(s)) return 'ground_hard';
  if (/склад|цех/.test(s)) return 'warehouse';
  if (/земл|площадк|объект/.test(s)) return 'ground';
  return null;
}

function categoryLabel(id) {
  const row = SITE_CATEGORIES.find((c) => c.id === id);
  return row ? row.label : 'не определена';
}

/**
 * Ставки из `field_tariff_grid` по категории объекта.
 *
 * Берём самую ходовую строку категории для роли: «Слесарь (полный функционал)»
 * и «Мастер ответственный (основной, первый)». Лестницу баллов (V407) не
 * трогаем — это персональные надбавки, их ставит табель, а не просчёт.
 *
 * @param {object} db
 * @param {string} category — канон (mlsp|ground|ground_hard|warehouse)
 * @returns {Promise<{ok:boolean, category:string|null, rate_worker:number|null,
 *   rate_master:number|null, rows:Array, source:string}>}
 */
async function loadSiteRates(db, category) {
  const cat = normalizeSiteCategory(category);
  if (!cat) {
    return { ok: false, category: null, rate_worker: null, rate_master: null, rows: [], source: 'none' };
  }
  let rows = [];
  try {
    const r = await db.query(
      `SELECT id, category, position_name, points, rate_per_shift
         FROM field_tariff_grid
        WHERE is_active = true AND category = $1
        ORDER BY points, position_name`,
      [cat]
    );
    rows = r.rows;
  } catch (_) {
    // Таблицы может не быть на старом контуре — не роняем форму.
    return { ok: false, category: cat, rate_worker: null, rate_master: null, rows: [], source: 'table_missing' };
  }

  const pick = (re) => {
    const hit = rows.find((x) => re.test(String(x.position_name || '')));
    const v = hit ? Number(hit.rate_per_shift) : 0;
    return Number.isFinite(v) && v > 0 ? v : null;
  };

  // Приоритет — «полный функционал» / «основной», иначе первая подходящая роль.
  const rateWorker = pick(/Слесарь.*полный функционал/i)
    || pick(/^Слесарь/i)
    || pick(/Рабочий/i);
  const rateMaster = pick(/Мастер ответственный/i)
    || pick(/^Мастер/i);

  return {
    ok: !!(rateWorker || rateMaster),
    category: cat,
    rate_worker: rateWorker,
    rate_master: rateMaster,
    rows: rows.map((x) => ({
      position_name: x.position_name,
      points: x.points,
      rate: Number(x.rate_per_shift) || 0
    })),
    source: 'field_tariff_grid'
  };
}

/**
 * Ставка ИТР. В `field_tariff_grid` роли ИТР нет — она живёт в globals
 * (`itr_rate`, дефолт 10 000) или в `field_project_settings.role_base_rates`
 * проекта. Возвращаем то, что реально нашли, и честно помечаем источник.
 */
async function loadItrRate(db, workId) {
  if (workId) {
    try {
      const r = await db.query(
        `SELECT role_base_rates FROM field_project_settings
          WHERE work_id = $1 AND is_active = true LIMIT 1`,
        [workId]
      );
      const j = r.rows[0] && r.rows[0].role_base_rates;
      if (j && typeof j === 'object') {
        const v = Number(j.itr || j['ИТР'] || j.rate_itr || 0);
        if (Number.isFinite(v) && v > 0) return { rate_itr: v, source: 'role_base_rates' };
      }
    } catch (_) { /* нет таблицы/строки — идём в globals */ }
  }
  try {
    const r = await db.query(
      `SELECT itr_rate FROM work_norm_globals ORDER BY id LIMIT 1`
    );
    const v = Number(r.rows[0] && r.rows[0].itr_rate);
    if (Number.isFinite(v) && v > 0) return { rate_itr: v, source: 'work_norm_globals' };
  } catch (_) { /* остаётся дефолт ниже */ }
  return { rate_itr: 10000, source: 'default' };
}

module.exports = {
  SITE_CATEGORIES,
  SITE_IDS,
  normalizeSiteCategory,
  categoryLabel,
  loadSiteRates,
  loadItrRate
};
