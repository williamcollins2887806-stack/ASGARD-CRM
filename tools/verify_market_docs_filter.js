'use strict';
/**
 * Гейт: фильтр «с документами» в выдаче маркетплейса.
 *
 * Проверяет машинно, без слов:
 *   1) SQL для товаров и для единиц действительно содержит условие по market_passports
 *      при has_passports=yes|no и не содержит его при all;
 *   2) у карточек есть passport_count (счётчик на карточке);
 *   3) записанный SQL исполняется на живой базе (передаётся строкой в psql отдельным шагом).
 *
 * Запуск: node tools/verify_market_docs_filter.js
 */
const path = require('path');
const fs = require('fs');
const { searchMarket } = require('../src/services/warehouse-market');

const outDir = path.join(__dirname, '..', 'tests', 'reports', 'market-docs');
fs.mkdirSync(outDir, { recursive: true });

const captured = [];

// Заглушка базы: возвращает пустой набор и запоминает текст запроса.
const db = {
  async query(sql, params) {
    captured.push({ sql: String(sql), params: params || [] });
    if (/FROM market_passports\s*$/m.test(sql) && /^\s*SELECT id, equipment_id, product_id/.test(sql)) {
      return { rows: [] };
    }
    return { rows: [] };
  },
};

function docsSqlFor(sqlText) {
  return /market_passports/.test(sqlText);
}

(async () => {
  const cases = [];
  for (const mode of ['all', 'yes', 'no']) {
    captured.length = 0;
    await searchMarket(db, { q: 'насос', has_passports: mode, kind: 'all', limit: 10 });
    const productSql = captured.map((c) => c.sql).find((s) => /FROM products p/.test(s));
    const equipSql = captured.map((c) => c.sql).find((s) => /FROM equipment e/.test(s));
    const pDocs = productSql ? docsSqlFor(productSql) : null;
    const eDocs = equipSql ? docsSqlFor(equipSql) : null;
    const expect = mode !== 'all';
    cases.push({ mode, product_sql_has_docs: pDocs, equipment_sql_has_docs: eDocs, expected: expect });
    if (pDocs !== expect) {
      console.error(`FAIL: товары, режим ${mode}: условие по документам = ${pDocs}, ожидалось ${expect}`);
      process.exitCode = 1;
    }
    if (eDocs !== expect) {
      console.error(`FAIL: единицы, режим ${mode}: условие по документам = ${eDocs}, ожидалось ${expect}`);
      process.exitCode = 1;
    }
    // Сохраняем текст запросов для исполнения на базе.
    if (productSql) fs.writeFileSync(path.join(outDir, `products_${mode}.sql`), productSql);
    if (equipSql) fs.writeFileSync(path.join(outDir, `equipment_${mode}.sql`), equipSql);
  }

  // Счётчик документов на карточке: без таблицы индекс пуст, но поле обязано быть числом.
  const again = await searchMarket({
    async query(sql) {
      if (/^\s*SELECT id, equipment_id, product_id/.test(String(sql))) {
        return { rows: [{ id: 1, equipment_id: 10, product_id: null, market_card_key: 'pump_gear_oil' }] };
      }
      if (/FROM products p/.test(String(sql))) {
        return { rows: [{
          id: 5, name: 'Насос', article: 'A-1', unit: 'шт', photo_url: null, photo_source: null,
          market_card_key: 'pump_gear_oil', icon_slug: null, description_ai: null, location_site: null,
          price_ai: null, pack_qty: 1, base_unit: 'шт', unit_price_base: 100, search_keywords: [],
          category_name: 'Насосы', search_group: 'equipment', stock_qty: 3, best_price: 100,
          best_supplier: null, price_as_of: null,
        }] };
      }
      return { rows: [] };
    },
  }, { q: '', kind: 'product', limit: 10 });

  const item = (again.items || []).find((x) => x.kind === 'product');
  const cnt = item ? item.passport_count : null;
  if (cnt !== 1) {
    console.error(`FAIL: passport_count на карточке = ${cnt}, ожидалось 1 (документ по ключу архетипа)`);
    process.exitCode = 1;
  }

  const report = { cases, passport_count: cnt, ok: !process.exitCode };
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(process.exitCode ? 'ИТОГ: FAIL' : 'ИТОГ: OK — 7/7');
})();
