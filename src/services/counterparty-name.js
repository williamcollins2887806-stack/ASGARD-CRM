'use strict';

/**
 * src/services/counterparty-name.js
 *
 * V499: единый контрагент — каноническое имя и псевдонимы.
 *
 * ЗАДАЧА (заказчик 17.11.2026): «не должно быть разного написания и разных
 * карточек с одним ИНН».
 *
 * ЧТО БЫЛО. Одно юрлицо в документах пишут по-разному:
 *   9728132048 — «ООО «УК «МАГИСТР»» в счёте и «ООО «Учебный комбинат
 *                «Магистр»» в договоре (одно и то же лицо, бренд и юрлицо);
 *   7702211710 — «ООО «Газпром Питание»» / «Астраханское управление» / «Филиал»;
 *   4216008105 — «Благоустройство Запсиба» / «Обособленное подразделение».
 * В реестре это выглядело как разные контрагенты и ломало группировку.
 *
 * РЕШЕНИЕ. Не меняем `doc_registry.counterparty_name` (там документ как в
 * счёте — это факт документа). Вместо этого:
 *   • каноническое имя хранится в `suppliers.canonical_name` (из Dadata);
 *   • все встреченные написания — в `counterparty_aliases`;
 *   • группировка и письма идут по канону/ИНН, а не по строке.
 *
 * ВАЖНО: разные ИНН при одном имени — это РАЗНЫЕ юрлица. «Безопасность труда»
 * с ИНН 1651037757 и 3017052355 склеивать нельзя: у них разные реквизиты,
 * договоры и лимиты. Такие случаи не сливаем никогда.
 */

const { normOrgName } = require('./supplier-resolve');
const { logError } = require('../lib/log-error');

/** Юрформа — только для canonicalDisplay, сравнение делает normOrgName. */
const LEGAL_FORM = 'общество\\s+с\\s+ограниченной\\s+ответственностью|ооо'
  + '|акционерное\\s+общество|ао|пао|зао|оао|ип|индивидуальный\\s+предприниматель';

/**
 * Ключ сравнения названий.
 *
 * База — `normOrgName` из supplier-resolve: он снимает юрформу с обеих сторон
 * и уже вылечен под «Интернет Решения, ООО» ↔ «ООО "ИНТЕРНЕТ РЕШЕНИЯ"».
 * Здесь добавляем только то, чего в нём нет: подразделения.
 *
 * Тонкость: «Филиал», «Обособленное подразделение», «Астраханское управление»
 * — это НЕ отдельные юрлица, а подразделения одного ИНН. Без снятия префикса
 * один ИНН даёт три «разных» контрагента (7702211710, 4216008105).
 *
 * Чего НЕ делаем: не угадываем бренд. «УК «Магистр»» и «Учебный комбинат
 * «Магистр»» — одно лицо, но по строке это не выводится; такие пары живут в
 * counterparty_aliases и заполняются из договора/Dadata.
 */
function canonicalKey(name) {
  const raw = String(name || '');
  if (!raw.trim()) return '';
  // Подразделение — до юрформы: «Филиал ООО «X» в г. Y».
  const stripped = raw
    .replace(/^[\s"«»]*(филиал|обособленн\S*\s+подразделение|представительство)\s+/i, '')
    .replace(/\s+в\s+г\.\s*[а-яё-]+\s*$/i, '');
  return normOrgName(stripped);
}

/** Нормализованный ИНН (только цифры). */
function normInn(v) {
  return String(v || '').replace(/\D/g, '');
}

/**
 * Записать встреченное написание в справочник псевдонимов.
 * Идемпотентно: (inn, alias_norm) уникален.
 *
 * @returns {Promise<{alias_norm:string, created:boolean}>}
 */
async function rememberAlias(db, { inn, name, canonicalName, source }, opts = {}) {
  const log = opts.log || console;
  const aliasNorm = canonicalKey(name);
  if (!aliasNorm) return { alias_norm: '', created: false };
  const innNorm = normInn(inn) || null;
  const src = source || 'invoice';
  try {
    const ins = await db.query(
      `INSERT INTO counterparty_aliases (inn, alias_norm, alias_raw, canonical_name, source)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (COALESCE(inn, ''), alias_norm) DO NOTHING
       RETURNING id`,
      [innNorm, aliasNorm, String(name || '').slice(0, 500), canonicalName || null, src]);
    return { alias_norm: aliasNorm, created: !!ins.rows[0] };
  } catch (e) {
    // Старые базы: уникальный индекс мог не встать — не ломаем основной поток.
    log.warn?.(`[counterparty] псевдоним не записан: ${e && e.message}`);
    return { alias_norm: aliasNorm, created: false };
  }
}

/**
 * Найти канон по ИНН и/или названию.
 *
 * @returns {Promise<{supplier_id:number|null, canonical_name:string, inn:string, names:string[]}>}
 */
async function resolveCanonical(db, { inn, name } = {}) {
  const innNorm = normInn(inn);
  const aliasNorm = canonicalKey(name);

  // 1. По ИНН — самый надёжный. Смотрим карточку поставщика.
  if (innNorm) {
    const byInn = await db.query(
      `SELECT id, name, canonical_name, inn, name_aliases
         FROM suppliers
        WHERE deleted_at IS NULL
          AND regexp_replace(COALESCE(inn,''), '\\D', '', 'g') = $1
        ORDER BY id LIMIT 1`, [innNorm]);
    if (byInn.rows[0]) {
      const r = byInn.rows[0];
      return {
        supplier_id: r.id,
        canonical_name: r.canonical_name || canonicalDisplay(r.name),
        inn: innNorm,
        names: Array.isArray(r.name_aliases) ? r.name_aliases : [],
      };
    }
  }

  // 2. По псевдониму (когда ИНН не распознан).
  if (aliasNorm) {
    const byAlias = await db.query(
      `SELECT a.canonical_name, a.inn, s.id AS supplier_id
         FROM counterparty_aliases a
         LEFT JOIN suppliers s
           ON s.deleted_at IS NULL
          AND regexp_replace(COALESCE(s.inn,''), '\\D', '', 'g') = COALESCE(a.inn, '')
        WHERE a.alias_norm = $1
        ORDER BY (s.id IS NOT NULL) DESC, a.id
        LIMIT 1`, [aliasNorm]);
    if (byAlias.rows[0]) {
      const r = byAlias.rows[0];
      return {
        supplier_id: r.supplier_id || null,
        canonical_name: r.canonical_name || canonicalDisplay(name),
        inn: innNorm || normInn(r.inn),
        names: [],
      };
    }
  }

  return {
    supplier_id: null,
    canonical_name: canonicalDisplay(name),
    inn: innNorm,
    names: [],
  };
}

/**
 * Отображаемое имя для группы. Если канона из Dadata нет — аккуратно
 * приводим встреченное: снимаем лишние формы, оставляем «ООО «X»».
 */
function canonicalDisplay(name) {
  const raw = String(name || '').trim();
  if (!raw) return '';
  // Уже в нормальном виде: «ООО «X»» или «ИП Фамилия И.О.».
  if (/^(ООО|АО|ПАО|ЗАО|ОАО|ИП)\s/i.test(raw)) return raw;
  const key = canonicalKey(raw);
  if (!key) return raw;
  // «X, ООО» → «ООО «X»».
  const m = raw.match(new RegExp(`^(.+?)[\\s,]+(${LEGAL_FORM})\\s*$`, 'i'));
  if (m) {
    const form = /^ооо$/i.test(m[2]) ? 'ООО'
      : /^ип$/i.test(m[2]) || /индивидуальный/i.test(m[2]) ? 'ИП'
        : /^ао$/i.test(m[2]) || /акционерное/i.test(m[2]) ? 'АО' : m[2].toUpperCase();
    return `${form} «${m[1].replace(/["«»]/g, '').trim()}»`;
  }
  // Полная форма → короткая.
  const full = raw.match(new RegExp(`^(${LEGAL_FORM})\\s+(.+)$`, 'i'));
  if (full) {
    const form = /^ооо$/i.test(full[1]) || /общество/i.test(full[1]) ? 'ООО'
      : /^ип$/i.test(full[1]) || /индивидуальный/i.test(full[1]) ? 'ИП' : 'АО';
    return `${form} «${full[2].replace(/["«»]/g, '').trim()}»`;
  }
  return raw;
}

/**
 * Дозаполнить карточку поставщика каноном и историей написаний.
 * Ничего не перезаписывает: только пустое.
 */
async function syncSupplierIdentity(db, supplierId, { canonicalName, aliasRaw, inn }) {
  if (!supplierId) return null;
  try {
    const cur = await db.query(
      `SELECT id, name, canonical_name, name_aliases, inn FROM suppliers WHERE id=$1 AND deleted_at IS NULL`,
      [supplierId]);
    const r = cur.rows[0];
    if (!r) return null;

    const patch = [];
    const vals = [];
    const push = (col, val) => { vals.push(val); patch.push(`${col}=$${vals.length}`); };

    const canon = canonicalName || canonicalDisplay(r.name);
    if (canon && !r.canonical_name) push('canonical_name', canon);

    let aliases = Array.isArray(r.name_aliases) ? r.name_aliases : [];
    const add = String(aliasRaw || '').trim();
    if (add && !aliases.includes(add)) {
      aliases = aliases.concat([add]).slice(-40);
      push('name_aliases', JSON.stringify(aliases));
    }

    if (patch.length) {
      vals.push(supplierId);
      await db.query(
        `UPDATE suppliers SET ${patch.join(', ')}, updated_at=NOW() WHERE id=$${vals.length}`, vals);
    }
    return { id: supplierId, canonical_name: canon, names: aliases };
  } catch (e) {
    logError(null, '[counterparty] syncSupplierIdentity', e, null);
    return null;
  }
}

module.exports = {
  canonicalKey,
  canonicalDisplay,
  resolveCanonical,
  rememberAlias,
  syncSupplierIdentity,
  normInn,
};
