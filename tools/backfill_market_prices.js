'use strict';
/**
 * Бэкфилл цен: всем equipment/products без цены — оценка ИИ «новое, не БУ», ₽.
 *
 *   node tools/backfill_market_prices.js --dry-run --db=asgard_crm_test
 *   node tools/backfill_market_prices.js --apply --db=asgard_crm_test --limit=50
 */
require('dotenv').config();
const path = require('path');
const { Client } = require('pg');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const DRY = args.includes('--dry-run') || !APPLY;
const DB = (args.find((a) => a.startsWith('--db=')) || '--db=asgard_crm_test').split('=')[1];
const LIMIT = Number((args.find((a) => a.startsWith('--limit=')) || '--limit=200').split('=')[1]) || 200;
const FORCE = args.includes('--force-ai-price');

function cardKey(name, brand, model) {
  return [
    String(name || '').trim().toLowerCase(),
    String(brand || '').trim().toLowerCase(),
    String(model || '').trim().toLowerCase(),
  ].join('|');
}

async function estimatePrice(ai, item) {
  const system = [
    'Ты оцениваешь закупочную/розничную стоимость НОВОГО оборудования или товара в России.',
    'Не БУ, не аренда, не утиль. Ответ строго JSON: {"price_rub": number, "confidence": 0..1, "note": "кратко"}.',
    'price_rub — целое или с копейками, в рублях. Без текста вокруг JSON.',
  ].join(' ');
  const user = [
    `Наименование: ${item.name}`,
    item.brand ? `Бренд: ${item.brand}` : null,
    item.model ? `Модель: ${item.model}` : null,
    item.category ? `Категория: ${item.category}` : null,
    item.kind ? `Тип: ${item.kind}` : null,
  ].filter(Boolean).join('\n');

  const res = await ai.complete({
    system,
    messages: [{ role: 'user', content: user }],
    maxTokens: 800,
    temperature: 0.1,
    responseFormat: { type: 'json_object' },
    reasoning: { enabled: false },
  });
  let text = (res && (res.content || res.text)) || '';
  const reasoning = res && res.reasoning ? String(res.reasoning) : '';
  const blob = `${text}\n${reasoning}`;
  let parsed = null;
  try {
    parsed = JSON.parse(String(text).replace(/^```json\s*|\s*```$/g, '').trim());
  } catch (_) {
    const m = blob.match(/\{[^{}]*"price_rub"[^{}]*\}/);
    if (m) {
      try { parsed = JSON.parse(m[0]); } catch (_) {}
    }
  }
  let price = parsed && Number(parsed.price_rub);
  if (!(Number.isFinite(price) && price > 0)) {
    const m2 = blob.match(/"price_rub"\s*:\s*([0-9]+(?:\.[0-9]+)?)/);
    if (m2) price = Number(m2[1]);
  }
  if (!(Number.isFinite(price) && price > 0)) {
    // из reasoning: «350000», «350 000 руб», «~6,000-10,000»
    const m3 = blob.match(/(?:answer|price|цена|около|~)\s*[:=]?\s*([0-9][0-9\s.,]{2,})\s*(?:RUB|руб|₽)/i)
      || blob.match(/([0-9]{4,7})\s*(?:RUB|руб|₽)/i)
      || blob.match(/([0-9]{1,3}(?:[\s,][0-9]{3})+)\s*-\s*([0-9]{1,3}(?:[\s,][0-9]{3})+)/);
    if (m3) {
      if (m3[2]) {
        const a = Number(String(m3[1]).replace(/[\s,]/g, ''));
        const b = Number(String(m3[2]).replace(/[\s,]/g, ''));
        if (Number.isFinite(a) && Number.isFinite(b) && a > 0 && b > 0) price = Math.round((a + b) / 2);
      } else {
        price = Number(String(m3[1]).replace(/[\s,]/g, ''));
      }
    }
  }
  if (!Number.isFinite(price) || price <= 0) throw new Error('bad price: ' + String(blob).slice(0, 180));
  return {
    price: Math.round(price * 100) / 100,
    confidence: parsed ? Number(parsed.confidence) || null : null,
    note: parsed && parsed.note ? parsed.note : 'parsed_from_ai',
    model: (res && res.model) || process.env.OPENAI_MODEL || 'ai',
  };
}

async function main() {
  const client = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: DB,
  });
  await client.connect();

  let ai = null;
  if (APPLY) {
    ai = require('../src/services/ai-provider');
    if (typeof ai._loadKeysFromDB === 'function') await ai._loadKeysFromDB(client);
  }

  const report = {
    mode: DRY ? 'dry-run' : 'apply',
    db: DB,
    cards: 0,
    units_priced: 0,
    products_priced: 0,
    skipped_has_price: 0,
    errors: [],
  };

  try {
    // Equipment groups without price (or force)
    const eq = await client.query(`
      SELECT
        lower(trim(e.name)) AS nkey,
        MIN(e.name) AS name,
        NULLIF(MIN(e.brand), '') AS brand,
        NULLIF(MIN(e.model), '') AS model,
        MAX(c.name) AS category,
        ARRAY_AGG(e.id) FILTER (
          WHERE ${FORCE ? 'TRUE' : '(e.purchase_price IS NULL OR e.purchase_price <= 0)'}
        ) AS need_ids,
        MAX(e.purchase_price) FILTER (WHERE e.purchase_price IS NOT NULL AND e.purchase_price > 0) AS existing_price
      FROM equipment e
      LEFT JOIN equipment_categories c ON c.id = e.category_id
      WHERE e.deleted_at IS NULL
        AND e.name !~* '(bulk item|e2e |biz_equip_|warehouse button test|test equipment)'
      GROUP BY lower(trim(e.name)), lower(trim(COALESCE(e.brand,''))), lower(trim(COALESCE(e.model,'')))
      HAVING COUNT(*) FILTER (
        WHERE ${FORCE ? 'TRUE' : '(e.purchase_price IS NULL OR e.purchase_price <= 0)'}
      ) > 0
      ORDER BY MIN(e.name)
      LIMIT $1
    `, [LIMIT]);

    for (const g of eq.rows) {
      const needIds = (g.need_ids || []).filter((x) => x != null);
      if (!needIds.length) continue;
      report.cards++;
      let price = g.existing_price != null ? Number(g.existing_price) : null;
      let source = 'group_existing';
      let meta = {};
      if (!(Number.isFinite(price) && price > 0)) {
        if (DRY) {
          report.units_priced += needIds.length;
          continue;
        }
        try {
          const est = await estimatePrice(ai, {
            name: g.name, brand: g.brand, model: g.model, category: g.category, kind: 'equipment',
          });
          price = est.price;
          source = 'ai';
          meta = { price_ai_at: new Date().toISOString(), price_ai_model: est.model, price_ai_note: est.note };
        } catch (e) {
          report.errors.push({ name: g.name, error: e.message });
          continue;
        }
      } else {
        report.skipped_has_price++;
      }
      if (DRY) {
        report.units_priced += needIds.length;
        continue;
      }
      await client.query(
        `UPDATE equipment SET
           purchase_price=$2,
           book_value=COALESCE(book_value, $2),
           attrs = COALESCE(attrs,'{}'::jsonb) || $3::jsonb,
           updated_at=NOW()
         WHERE id = ANY($1::int[])
           AND (${FORCE ? 'TRUE' : '(purchase_price IS NULL OR purchase_price <= 0)'})`,
        [
          needIds,
          price,
          JSON.stringify(Object.assign({ price_source: source, price_ai: String(price) }, meta)),
        ]
      );
      report.units_priced += needIds.length;
    }

    // Products without usable price
    const pr = await client.query(`
      SELECT p.id, p.name, p.unit,
             NULLIF(btrim(p.attrs->>'price_ai'),'') AS price_ai,
             lp.unit_price AS best_price
      FROM products p
      LEFT JOIN LATERAL (
        SELECT unit_price FROM price_records pr
        WHERE pr.product_id = p.id AND pr.unit_price > 0
        ORDER BY recorded_at DESC NULLS LAST LIMIT 1
      ) lp ON true
      WHERE p.deleted_at IS NULL
        AND (
          ${FORCE ? 'TRUE' : `(lp.unit_price IS NULL AND (p.unit_price_base IS NULL OR p.unit_price_base <= 0)
            AND (p.attrs->>'price_ai' IS NULL OR btrim(p.attrs->>'price_ai') = ''))`}
        )
      ORDER BY p.id
      LIMIT $1
    `, [LIMIT]);

    const productGroups = new Map();
    for (const row of pr.rows) {
      const k = cardKey(row.name, '', '');
      if (!productGroups.has(k)) productGroups.set(k, []);
      productGroups.get(k).push(row);
    }
    for (const [, rows] of productGroups) {
      report.cards++;
      const sample = rows[0];
      if (DRY) {
        report.products_priced += rows.length;
        continue;
      }
      let est;
      try {
        est = await estimatePrice(ai, { name: sample.name, kind: 'product' });
      } catch (e) {
        report.errors.push({ name: sample.name, error: e.message });
        continue;
      }
      for (const row of rows) {
        await client.query(
          `UPDATE products SET
             attrs = COALESCE(attrs,'{}'::jsonb) || $2::jsonb,
             unit_price_base = COALESCE(NULLIF(unit_price_base,0), $3),
             updated_at=NOW()
           WHERE id=$1`,
          [
            row.id,
            JSON.stringify({
              price_source: 'ai',
              price_ai: String(est.price),
              price_ai_at: new Date().toISOString(),
              price_ai_model: est.model,
            }),
            est.price,
          ]
        );
        await client.query(
          `INSERT INTO price_records (product_id, item_name, unit, unit_price, source, notes, recorded_at)
           VALUES ($1,$2,COALESCE($3,'шт'),$4,'ai_search','AI new-item estimate',NOW())`,
          [row.id, sample.name, sample.unit, est.price]
        );
        report.products_priced++;
      }
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
