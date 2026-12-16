'use strict';
/**
 * Фото для старых складских карточек без photo_url.
 * Группировка по normalize(name) → один archetype → AI photo → раздача членам.
 *
 *   node tools/osv01_backfill_old_photos.js --dry-run
 *   node tools/osv01_backfill_old_photos.js --apply --limit=40
 *   node tools/osv01_backfill_old_photos.js --apply --bump-limits --limit=80
 */
const path = require('path');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Pool } = require('pg');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const BUMP = args.includes('--bump-limits');
function argNum(name, def) {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const n = Number(args[i + 1]);
  return Number.isFinite(n) ? n : def;
}
const LIMIT = argNum('--limit', 40);

function norm(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/["'`«»]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s_\-]*(?:\((\d+)\)|(\d+))\s*$/g, '')
    .trim();
}

function keyFor(name) {
  const digest = crypto.createHash('sha1').update(norm(name)).digest('hex').slice(0, 16);
  return `eqold_${digest}`;
}

async function upsertSetting(db, key, value) {
  const payload = JSON.stringify(value);
  const u = await db.query('UPDATE settings SET value_json=$1, updated_at=NOW() WHERE key=$2', [
    payload,
    key,
  ]);
  if (u.rowCount === 0) {
    await db.query('INSERT INTO settings(key, value_json) VALUES ($1,$2)', [key, payload]);
  }
}

async function main() {
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm',
  });

  const report = { at: new Date().toISOString(), apply: APPLY, groups: 0, photo_ok: 0, photo_fail: 0, linked: 0, errors: [] };

  try {
    if (APPLY && BUMP) {
      await upsertSetting(pool, 'market_ai_max_photos', 3000);
      await upsertSetting(pool, 'market_ai_daily_budget_rub', 3000);
      // снять блок если был
      await upsertSetting(pool, 'market_ai_blocked_until', null);
      console.log('bumped max_photos=3000 daily_budget=3000');
    }

    const { rows } = await pool.query(
      `
      SELECT id, name, market_card_key, photo_url, photo_source
      FROM equipment
      WHERE deleted_at IS NULL AND coalesce(is_active,true)
        AND (attrs->>'osv01_import' IS NULL OR attrs->>'osv01_import' <> 'true')
        AND (photo_url IS NULL OR btrim(photo_url)='')
      ORDER BY id
      `
    );

    const groups = new Map(); // key -> {title, ids[]}
    for (const r of rows) {
      const k = keyFor(r.name);
      if (!groups.has(k)) groups.set(k, { title: String(r.name).slice(0, 120), ids: [] });
      groups.get(k).ids.push(r.id);
    }
    report.groups = groups.size;
    console.log(`no_photo units=${rows.length}, unique groups=${groups.size}`);

    const photo = require('../src/services/market-card-photo');
    let n = 0;
    for (const [key, g] of groups.entries()) {
      if (n >= LIMIT) break;
      n++;
      if (!APPLY) {
        report.photo_ok++;
        continue;
      }
      try {
        await pool.query(
          `INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
           VALUES ($1,$2,$3,'pending_photo',NOW())
           ON CONFLICT (key) DO UPDATE SET title=EXCLUDED.title, prompt_hint=EXCLUDED.prompt_hint, updated_at=NOW()`,
          [key, g.title, g.title]
        );
        await pool.query(
          `UPDATE equipment SET market_card_key=$2, updated_at=NOW()
           WHERE id = ANY($1::int[])
             AND (market_card_key IS NULL OR btrim(market_card_key)='' OR market_card_key LIKE 'fallback_%')`,
          [g.ids, key]
        );

        const { rows: arch } = await pool.query(
          `SELECT hero_photo_url, photo_source FROM market_card_archetypes WHERE key=$1`,
          [key]
        );
        const a = arch[0];
        if (a?.hero_photo_url && a.photo_source && a.photo_source !== 'placeholder') {
          const u = await pool.query(
            `UPDATE equipment SET photo_url=$2, photo_source=COALESCE($3,'ai'), updated_at=NOW()
             WHERE id = ANY($1::int[]) AND (photo_url IS NULL OR btrim(photo_url)='')`,
            [g.ids, a.hero_photo_url, a.photo_source]
          );
          report.linked += u.rowCount || 0;
          report.photo_ok++;
          continue;
        }

        const r = await photo.generateArchetypePhoto(pool, key);
        if (r.ok || r.skipped) {
          report.photo_ok++;
          console.log(`photo ok ${key} members=${g.ids.length} cost=${r.cost_rub || 0}`);
        } else {
          report.photo_fail++;
          report.errors.push({ key, error: r.reason || 'fail' });
          console.warn(`photo fail ${key}`, r.reason);
          if (r.reason === 'blocked' || r.reason === 'max_photos' || r.reason === 'NO_CREDIT') break;
        }
      } catch (e) {
        report.photo_fail++;
        report.errors.push({ key, error: e.message });
        console.warn(`photo err ${key}`, e.message);
        if (e.code === 'NO_CREDIT') break;
      }
    }

    const { rows: st } = await pool.query(
      `
      SELECT
        count(*) FILTER (WHERE photo_url IS NULL OR btrim(photo_url)='')::int AS old_no_photo,
        count(DISTINCT lower(trim(name))) FILTER (WHERE photo_url IS NULL OR btrim(photo_url)='')::int AS old_no_photo_names
      FROM equipment
      WHERE deleted_at IS NULL AND coalesce(is_active,true)
        AND (attrs->>'osv01_import' IS NULL OR attrs->>'osv01_import'<>'true')
      `
    );
    report.stats = st[0];
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
