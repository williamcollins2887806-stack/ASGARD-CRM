'use strict';
/**
 * Маркетплейс: фото/карточка на СЕРИЮ (market_card_key / archetype), не на единицу.
 *
 * 1) Переназначить ключи через taxonomy (assignEquipmentCardKey / assignProductCardKey)
 *    — сносит osv01_/eqold_/fallback_/пустые на серию (насосы, АВД и т.п.)
 * 2) Для архетипов без hero — AI-фото ОДИН раз на серию
 * 3) Для сущностей без description_ai — AI-описание
 *
 *   node tools/market_series_rekey_and_enrich.js --dry-run
 *   node tools/market_series_rekey_and_enrich.js --apply --rekey
 *   node tools/market_series_rekey_and_enrich.js --apply --photos --limit=40
 *   node tools/market_series_rekey_and_enrich.js --apply --descriptions --limit=40
 *   node tools/market_series_rekey_and_enrich.js --apply --all --limit=50
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Pool } = require('pg');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const DO_REKEY = args.includes('--rekey') || args.includes('--all');
const DO_PHOTOS = args.includes('--photos') || args.includes('--all');
const DO_DESC = args.includes('--descriptions') || args.includes('--all');
function argNum(name, def) {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const n = Number(args[i + 1]);
  return Number.isFinite(n) ? n : def;
}
const LIMIT = argNum('--limit', 40);

function badKey(k) {
  const s = String(k || '').trim();
  if (!s) return true;
  if (s.startsWith('osv01_')) return true;
  if (s.startsWith('eqold_')) return true;
  if (s.startsWith('fallback_')) return true;
  return false;
}

async function main() {
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm',
  });

  const archetype = require('../src/services/market-card-archetype');
  const photo = require('../src/services/market-card-photo');
  const descSvc = require('../src/services/market-card-description');
  const jobs = require('../src/services/market-ai-jobs');

  archetype.clearArchetypeCache();

  const report = {
    at: new Date().toISOString(),
    apply: APPLY,
    rekey_eq: 0,
    rekey_prod: 0,
    photo_ok: 0,
    photo_skip: 0,
    photo_fail: 0,
    desc_ok: 0,
    desc_fail: 0,
    series_after: {},
    errors: [],
  };

  try {
    // ── 1) REKEY equipment ──
    if (DO_REKEY) {
      const { rows: eqs } = await pool.query(
        `
        SELECT id, name, brand, model, market_card_key
        FROM equipment
        WHERE deleted_at IS NULL AND coalesce(is_active,true)
        ORDER BY id
        `
      );
      for (const e of eqs) {
        if (!badKey(e.market_card_key)) continue;
        report.rekey_eq++;
        if (!APPLY) continue;
        const m = await archetype.assignEquipmentCardKey(pool, e.id, {
          name: e.name,
          brand: e.brand,
          model: e.model,
          search_group: 'equipment',
        });
        // если серия уже с фото — сразу линкуем
        if (m?.key) {
          await archetype.linkMembersToHero(pool, m.key);
        }
      }
      console.log(`rekey equipment candidates=${report.rekey_eq}`);

      const { rows: prods } = await pool.query(
        `
        SELECT p.id, p.name, p.unit, p.market_card_key, c.search_group
        FROM products p
        LEFT JOIN product_categories c ON c.id = p.category_id
        WHERE p.deleted_at IS NULL
        ORDER BY p.id
        `
      );
      for (const p of prods) {
        if (!badKey(p.market_card_key)) continue;
        report.rekey_prod++;
        if (!APPLY) continue;
        try {
          await jobs.afterProductCreated(pool, p, {
            name: p.name,
            unit: p.unit,
            search_group: p.search_group,
          });
        } catch (e) {
          await archetype.assignProductCardKey(pool, p.id, {
            name: p.name,
            unit: p.unit,
            search_group: p.search_group || 'other',
          });
        }
      }
      console.log(`rekey products candidates=${report.rekey_prod}`);
    }

    // ── 2) PHOTOS per series (archetype) ──
    if (DO_PHOTOS) {
      // bump soft limits for series backfill (не 659 единиц — десятки серий)
      if (APPLY) {
        for (const [k, v] of [
          ['market_ai_max_photos', 800],
          ['market_ai_daily_budget_rub', 1500],
        ]) {
          const payload = JSON.stringify(v);
          const u = await pool.query('UPDATE settings SET value_json=$1, updated_at=NOW() WHERE key=$2', [
            payload,
            k,
          ]);
          if (!u.rowCount) await pool.query('INSERT INTO settings(key,value_json) VALUES ($1,$2)', [k, payload]);
        }
        await pool.query(
          `UPDATE settings SET value_json='null'::jsonb, updated_at=NOW() WHERE key='market_ai_blocked_until'`
        );
      }

      const { rows: need } = await pool.query(
        `
        SELECT a.key, a.title,
               coalesce(ec.cnt,0)::int AS eq_members,
               coalesce(pc.cnt,0)::int AS prod_members
        FROM market_card_archetypes a
        LEFT JOIN (
          SELECT market_card_key, count(*) cnt FROM equipment
          WHERE deleted_at IS NULL AND market_card_key IS NOT NULL GROUP BY 1
        ) ec ON ec.market_card_key = a.key
        LEFT JOIN (
          SELECT market_card_key, count(*) cnt FROM products
          WHERE deleted_at IS NULL AND market_card_key IS NOT NULL GROUP BY 1
        ) pc ON pc.market_card_key = a.key
        WHERE a.key NOT LIKE 'osv01_%'
          AND a.key NOT LIKE 'eqold_%'
          AND (
            a.hero_photo_url IS NULL OR btrim(a.hero_photo_url)=''
            OR a.photo_source IS NULL OR a.photo_source IN ('placeholder')
            OR a.status = 'pending_photo'
          )
          AND (coalesce(ec.cnt,0) + coalesce(pc.cnt,0)) > 0
        ORDER BY (coalesce(ec.cnt,0)+coalesce(pc.cnt,0)) DESC, a.key
        `
      );
      console.log(`series needing photo: ${need.length}`);
      let n = 0;
      for (const row of need) {
        if (n >= LIMIT) break;
        n++;
        if (!APPLY) {
          report.photo_ok++;
          continue;
        }
        try {
          const r = await photo.generateArchetypePhoto(pool, row.key);
          if (r.ok || r.skipped) {
            report.photo_ok++;
            await archetype.linkMembersToHero(pool, row.key);
            console.log(`photo ok ${row.key} members=${row.eq_members + row.prod_members} cost=${r.cost_rub || 0}`);
          } else {
            report.photo_fail++;
            report.errors.push({ key: row.key, stage: 'photo', error: r.reason });
            console.warn(`photo fail ${row.key}`, r.reason);
            if (r.reason === 'blocked' || r.reason === 'max_photos' || r.reason === 'NO_CREDIT') break;
          }
        } catch (e) {
          report.photo_fail++;
          report.errors.push({ key: row.key, stage: 'photo', error: e.message });
          if (e.code === 'NO_CREDIT') break;
        }
      }
    }

    // ── 3) DESCRIPTIONS (entities without) ──
    if (DO_DESC) {
      // products first
      const { rows: prods } = await pool.query(
        `
        SELECT id FROM products
        WHERE deleted_at IS NULL
          AND (attrs->>'description_ai' IS NULL OR btrim(coalesce(attrs->>'description_ai',''))='')
        ORDER BY id
        LIMIT $1
        `,
        [LIMIT]
      );
      for (const p of prods) {
        if (!APPLY) {
          report.desc_ok++;
          continue;
        }
        try {
          const r = await descSvc.generateEntityDescription(pool, 'product', p.id);
          if (r.ok || r.skipped) {
            report.desc_ok++;
            console.log(`desc product #${p.id}`);
          } else {
            report.desc_fail++;
          }
          await new Promise((r) => setTimeout(r, 350));
        } catch (e) {
          report.desc_fail++;
          report.errors.push({ id: p.id, stage: 'desc_product', error: e.message });
          if (e.code === 'NO_CREDIT') break;
          if (/too many requests/i.test(e.message)) await new Promise((r) => setTimeout(r, 2000));
        }
      }

      // equipment without desc (обычно 0, но на всякий)
      const { rows: eqs } = await pool.query(
        `
        SELECT id FROM equipment
        WHERE deleted_at IS NULL AND coalesce(is_active,true)
          AND (attrs->>'description_ai' IS NULL OR btrim(coalesce(attrs->>'description_ai',''))='')
        ORDER BY id
        LIMIT $1
        `,
        [Math.min(LIMIT, 20)]
      );
      for (const e of eqs) {
        if (!APPLY) {
          report.desc_ok++;
          continue;
        }
        try {
          await descSvc.generateEntityDescription(pool, 'equipment', e.id);
          report.desc_ok++;
          await new Promise((r) => setTimeout(r, 350));
        } catch (e2) {
          report.desc_fail++;
          report.errors.push({ id: e.id, stage: 'desc_eq', error: e2.message });
        }
      }
    }

    // stats
    const { rows: st } = await pool.query(
      `
      SELECT
        (SELECT count(DISTINCT market_card_key) FROM equipment
           WHERE deleted_at IS NULL AND market_card_key IS NOT NULL AND btrim(market_card_key)<>''
             AND market_card_key NOT LIKE 'osv01_%' AND market_card_key NOT LIKE 'eqold_%') AS eq_series,
        (SELECT count(*) FROM equipment WHERE deleted_at IS NULL AND coalesce(is_active,true)
           AND (market_card_key LIKE 'osv01_%' OR market_card_key LIKE 'eqold_%')) AS still_unique_keys,
        (SELECT count(*) FROM equipment WHERE deleted_at IS NULL AND coalesce(is_active,true)
           AND (market_card_key IS NULL OR btrim(market_card_key)='' OR market_card_key LIKE 'fallback_%')) AS still_fallback_or_empty,
        (SELECT count(*) FROM market_card_archetypes a
           WHERE a.key NOT LIKE 'osv01_%' AND a.key NOT LIKE 'eqold_%'
             AND (a.hero_photo_url IS NULL OR btrim(a.hero_photo_url)='' OR coalesce(a.photo_source,'') IN ('','placeholder'))
             AND EXISTS (
               SELECT 1 FROM equipment e WHERE e.market_card_key=a.key AND e.deleted_at IS NULL
               UNION ALL
               SELECT 1 FROM products p WHERE p.market_card_key=a.key AND p.deleted_at IS NULL
             )) AS series_need_photo,
        (SELECT count(*) FROM products WHERE deleted_at IS NULL
           AND (attrs->>'description_ai' IS NULL OR btrim(coalesce(attrs->>'description_ai',''))='')) AS prod_no_desc
      `
    );
    report.series_after = st[0];

    // top series sample
    const { rows: top } = await pool.query(
      `
      SELECT market_card_key, count(*)::int AS n
      FROM equipment
      WHERE deleted_at IS NULL AND market_card_key IS NOT NULL AND btrim(market_card_key)<>''
        AND market_card_key NOT LIKE 'osv01_%' AND market_card_key NOT LIKE 'eqold_%'
      GROUP BY 1 ORDER BY n DESC LIMIT 15
      `
    );
    report.top_series = top;

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
