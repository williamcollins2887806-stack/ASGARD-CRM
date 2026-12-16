'use strict';

/**
 * Обогащение каталога из строк счёта:
 * найти/создать supplier + product + INSERT price_records.
 */

// Очистка наименований (заказчик 19.10.2026): размеры/ГОСТ/фасовка уходят в
// артикул, в item_name остаётся читаемое имя. Работает для ВСЕХ путей записи
// в номенклатуру (почта, ручная загрузка, импорт) — не только для ИИ-парсера.
const { splitItemName, tidyOrgName } = require('../lib/item-name-clean');
const { resolveProductCategory } = require('./product-category-classify');
const { enrichProductMarketCard } = require('./product-market-enrich');
const marketAiJobs = require('./market-ai-jobs');

function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/** Дата из Postgres (Date) или строки → 'YYYY-MM-DD' | null. */
function toIsoDate(v) {
  if (!v) return null;
  if (v instanceof Date && !isNaN(v.getTime())) {
    // Локальные компоненты, а не UTC: date-колонка приходит как полночь локального пояса.
    const p = (x) => String(x).padStart(2, '0');
    return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
  }
  const s = String(v);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  const d = new Date(s);
  if (!isNaN(d.getTime())) {
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  return null;
}

async function ensureSupplier(db, { supplierId, supplierName }) {
  if (supplierId) {
    const { rows } = await db.query('SELECT id, name FROM suppliers WHERE id=$1', [supplierId]);
    if (rows[0]) return rows[0];
  }
  // Кавычки в названии из OCR приводим в порядок («ООО "ТД "БАШПРОМТОРГ» → закрытая пара).
  const name = tidyOrgName(String(supplierName || '').trim());
  if (!name) return null;

  // ДЕФЕКТ (найден 23.11.2026): здесь был поиск только по точному
  // `lower(name)=lower($1)`. Кавычки, ёлочки, «ООО» в начале/конце и разный
  // регистр давали промах → INSERT создавал ВТОРУЮ карточку без ИНН
  // (пустышку). Так появилась 536 «ООО "УК МАГИСТР"» рядом с 33
  // «ООО "УК "МАГИСТР"» (ИНН 9728132048).
  //
  // Теперь ищем тем же резолвером, что и почтовый контур: по ИНН, затем по
  // нормализованному имени (normOrgName снимает юрформу и все кавычки).
  // Это единая точка сопоставления — второй путь создания карточек убран.
  try {
    const { findSupplier } = require('./supplier-resolve');
    const existing = await findSupplier(db, { name });
    if (existing) {
      // Новое написание — в справочник псевдонимов, чтобы в следующий раз
      // находилось без перебора. Ошибка записи не ломает поток.
      try {
        await db.query(
          `UPDATE suppliers
              SET name_aliases = (
                CASE WHEN name_aliases IS NULL THEN '[]'::jsonb
                     WHEN jsonb_array_length(name_aliases) = 0 THEN '[]'::jsonb
                     ELSE name_aliases END
              ) || to_jsonb(ARRAY[$2]::text[])
            WHERE id = $1
              AND NOT (CASE WHEN name_aliases IS NULL THEN '[]'::jsonb ELSE name_aliases END ? $2)`,
          [existing.id, name]);
      } catch (_) { /* псевдоним не критичен */ }
      return { id: existing.id, name: existing.canonical_name || existing.name };
    }
  } catch (e) {
    // Резолвер недоступен — падать нельзя, но и дубль заводить не будем молча:
    // пишем в лог, чтобы дефект был виден.
    console.warn('[catalog] findSupplier не сработал: ' + (e && e.message));
  }

  const ins = await db.query(
    `INSERT INTO suppliers(name, created_at) VALUES($1, NOW()) RETURNING id, name`,
    [name]
  );
  return ins.rows[0];
}

async function findOrCreateProduct(db, { name, article, unit, userId, supplierName }) {
  const nm = String(name || '').trim();
  if (!nm) return null;
  const art = article ? String(article).trim() : null;
  const resolved = await resolveProductCategory(db, { name: nm, unit, supplierName });
  const catId = resolved.category_id || null;
  // Расходники (химия/метизы/СИЗ-мелочь) — количественный учёт по умолчанию.
  const isCons = ['consumable', 'ppe', 'materials'].includes(resolved.group);

  async function maybeFillCategory(row) {
    if (!row) return row;
    if (row.category_id || !catId) return row;
    try {
      const upd = await db.query(
        `UPDATE products SET category_id=$2,
           is_consumable = CASE WHEN $3 THEN true ELSE is_consumable END,
           updated_at=NOW()
         WHERE id=$1 AND category_id IS NULL
         RETURNING id, name, category_id`,
        [row.id, catId, isCons]
      );
      return upd.rows[0] || row;
    } catch (_) {
      return row;
    }
  }

  if (art) {
    const byArt = await db.query(
      `SELECT id, name, category_id FROM products WHERE lower(article)=lower($1) LIMIT 1`,
      [art]
    );
    if (byArt.rows[0]) return maybeFillCategory(byArt.rows[0]);
  }
  // Exact name first — иначе trgm склеивает серии E2E/тестовых позиций в один product
  const byExact = await db.query(
    `SELECT id, name, category_id FROM products
     WHERE deleted_at IS NULL AND lower(name)=lower($1)
     LIMIT 1`,
    [nm]
  );
  if (byExact.rows[0]) return maybeFillCategory(byExact.rows[0]);
  // Уникальный артикул без совпадения → всегда новая позиция (не схлопывать trgm)
  if (!art) {
    const byName = await db.query(
      `SELECT id, name, category_id, similarity(lower(name), lower($1)) AS s
       FROM products
       WHERE deleted_at IS NULL AND similarity(lower(name), lower($1)) >= 0.45
       ORDER BY s DESC LIMIT 1`,
      [nm]
    );
    if (byName.rows[0]) return maybeFillCategory(byName.rows[0]);
  }
  const ins = await db.query(
    `INSERT INTO products(name, article, unit, category_id, is_consumable, created_from, created_by, created_at, updated_at)
     VALUES($1,$2,COALESCE($3,'шт'),$4,$5,'procurement',$6,NOW(),NOW())
     RETURNING id, name, category_id`,
    [nm, art, unit || 'шт', catId, isCons, userId || null]
  );
  return ins.rows[0];
}

/**
 * @param {object} db - pool or client with .query
 * @param {object} opts
 * @param {Array} opts.lines - [{name, article, unit, unit_price, quantity}]
 * @param {string} [opts.supplierName]
 * @param {number} [opts.supplierId]
 * @param {number} [opts.userId]
 * @param {string} [opts.source] - quote|procurement|manual (CHECK constraint)
 * @param {number} [opts.procurementItemId]
 * @param {number} [opts.docRegistryId]    - источник: документ реестра
 * @param {string} [opts.invoiceDate]      - дата счёта (день закупки)
 * @param {string} [opts.invoiceNumber]    - номер счёта
 */
async function enrichCatalogFromLines(db, opts = {}) {
  const lines = Array.isArray(opts.lines) ? opts.lines : [];
  const allowed = new Set(['procurement', 'manual', 'ai_search', 'quote', 'market_monitoring']);
  const source = allowed.has(opts.source) ? opts.source : 'procurement';
  const supplier = await ensureSupplier(db, {
    supplierId: opts.supplierId,
    supplierName: opts.supplierName
  });
  // Дата счёта → день закупки (для временных рядов цен). Пусто → NULL (не выдумываем).
  // ВАЖНО: из Postgres дата приходит как Date-объект — String() даёт «Tue Jul 14 2026»,
  // и проверка на YYYY-MM-DD не срабатывает. Нормализуем оба вида.
  const invDate = toIsoDate(opts.invoiceDate);
  const invNo = opts.invoiceNumber ? String(opts.invoiceNumber).slice(0, 64) : null;
  let created = 0;
  let priced = 0;
  for (const line of lines) {
    // Очистка наименования: «Мат из минваты ... - 2000.1200.60 ГОСТ ... (5,184 м3)»
    // → имя «Мат из минваты ...», остаток в артикул. Чистые названия не трогает.
    const split = splitItemName(line.name || line.invoice_name || line.item_name);
    const name = split.name;
    const articleLine = line.article || split.tail || null;
    const price = num(line.unit_price);
    if (!name || !(price > 0)) continue;
    const qty = num(line.quantity != null ? line.quantity : (line.qty != null ? line.qty : line.need_qty)) || null;
    const product = await findOrCreateProduct(db, {
      name,
      article: articleLine,
      unit: line.unit,
      userId: opts.userId,
      supplierName: supplier?.name || opts.supplierName || null
    });
    if (!product) continue;
    created++;
    try {
      await enrichProductMarketCard(db, product.id, {
        name, article: articleLine, unit: line.unit, unit_price: price, pack_qty: line.pack_qty
      });
    } catch (_) { /* V449 / enrich optional */ }
    // V450: key + enqueue photo/description — AI down не блокирует create
    try {
      await marketAiJobs.afterProductCreated(db, product, {
        name,
        unit: line.unit,
        needCategoryRetry: !product.category_id,
      });
    } catch (_) { /* queue optional */ }
    const totalRow = qty ? Math.round(price * qty * 100) / 100 : null;
    // V410 (живой тест 18.10.2026): повторный intake того же счёта плодил ДУБЛИ
    // позиций (15 строк вместо 1 за 15 прогонов) — история цен искажалась.
    // Позиция опознаётся по (документ + наименование + артикул): при повторе
    // ОБНОВЛЯЕМ строку, а не вставляем новую.
    if (opts.docRegistryId) {
      const ex = await db.query(
        `SELECT id FROM price_records
          WHERE doc_registry_id=$1 AND lower(trim(item_name))=lower(trim($2))
            AND COALESCE(lower(article),'') = COALESCE(lower($3),'')
          LIMIT 1`,
        [opts.docRegistryId, name, articleLine]);
      if (ex.rows[0]) {
        await db.query(
          `UPDATE price_records SET unit_price=$2, quantity=$3, total=$4,
             invoice_date=$5::date, invoice_number=$6, supplier_id=$7, supplier_name=$8, recorded_at=NOW()
           WHERE id=$1`,
          [ex.rows[0].id, price, qty, totalRow, invDate, invNo,
            supplier?.id || null, supplier?.name || opts.supplierName || null]);
        priced++;
        continue;
      }
    }
    await db.query(
      `INSERT INTO price_records(
         product_id, product_category_id, item_name, article, unit,
         supplier_id, supplier_name, unit_price, quantity, total,
         invoice_date, invoice_number, doc_registry_id,
         source, procurement_item_id, recorded_by, recorded_at
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12,$13,$14,$15,$16,NOW())`,
      [
        product.id,
        product.category_id || null,
        name,
        articleLine,
        line.unit || 'шт',
        supplier?.id || null,
        supplier?.name || opts.supplierName || null,
        price,
        qty,
        totalRow,
        invDate,
        invNo,
        opts.docRegistryId || null,
        source,
        opts.procurementItemId || line.item_id || null,
        opts.userId || null
      ]
    );
    priced++;
  }
  // header-only fallback: one price row by supplier + amount label
  //
  // V544 (03.12.2026): для счетов из заявки этот путь ЗАПРЕЩЁН, если
  // `opts.invoiceSource === 'payment_invoice'`. Причина: вызов идёт до OCR,
  // позиций ещё нет — и в каталог попадал «товар» с названием «Счёт #495»
  // и ценой равной всей сумме. Это мусорная карточка на витрине.
  // Ждём распознавание и наполняем уже по реальным позициям.
  const headerAllowed = opts.headerAmount > 0
    && (opts.supplierName || opts.supplierId)
    && opts.invoiceSource !== 'payment_invoice';
  if (!lines.length && headerAllowed) {
    const label = opts.headerLabel || opts.supplierName || 'Счёт на оплату';
    const product = await findOrCreateProduct(db, {
      name: label,
      userId: opts.userId,
      supplierName: supplier?.name || opts.supplierName || null
    });
    if (product) {
      await db.query(
        `INSERT INTO price_records(
           product_id, item_name, supplier_id, supplier_name, unit_price, total,
           invoice_date, invoice_number, doc_registry_id, source, recorded_by, recorded_at
         ) VALUES($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,$11,NOW())`,
        [
          product.id,
          label,
          supplier?.id || null,
          supplier?.name || opts.supplierName || null,
          num(opts.headerAmount),
          num(opts.headerAmount),
          invDate,
          invNo,
          opts.docRegistryId || null,
          source,
          opts.userId || null
        ]
      );
      priced++;
    }
  }
  return { supplier, products_touched: created, price_records: priced };
}

module.exports = {
  enrichCatalogFromLines,
  ensureSupplier,
  findOrCreateProduct
};
