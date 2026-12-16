'use strict';
/**
 * Полный sync ОСВ-01 → equipment:
 *  - найти/создать карточку на каждую строку ОСВ
 *  - name=short, attrs.full_name/osv01_name, цена из ОСВ если пусто
 *  - уникальный market_card_key, очередь/генерация desc+photo
 *
 * На вход: tests/reports/OSV01-ALL-ROWS.json
 *
 *   node tools/osv01_full_sync.js --dry-run
 *   node tools/osv01_full_sync.js --apply
 *   node tools/osv01_full_sync.js --apply --fill-prices
 *   node tools/osv01_full_sync.js --apply --force-price
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const FILL_PRICES = args.includes('--fill-prices') || args.includes('--apply');
const FORCE_PRICE = args.includes('--force-price');

const ROWS_PATH = path.join(__dirname, '..', 'tests', 'reports', 'OSV01-ALL-ROWS.json');

function normalizeBase(name) {
  let s = String(name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/["'`«»]/g, '')
    .replace(/,/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/,?\s*бу\s*\([^)]*\)/gi, '');
  s = s.replace(/[\s_\-]*(?:\((\d+)\)|(\d+))\s*$/g, '');
  s = s
    .replace(/nacbook/g, 'macbook')
    .replace(/ipone/g, 'iphone')
    .replace(/электорнасос/g, 'электронасос')
    .replace(/электродвиатель/g, 'электродвигатель')
    .replace(/балонная/g, 'баллонная');
  return s.trim();
}

function makeShortName(full) {
  let s = String(full || '').trim();
  s = s.replace(/,?\s*БУ\s*\([^)]*\)/gi, '');
  s = s.replace(/,?\s*БУ\s+класса\s+[^,]*/gi, '');
  s = s.replace(/\s*БУ\b.*$/i, '');
  s = s.replace(/\s*\((\d+)\)\s*$/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  const reps = [
    [/^Аппарат высокого давления\s+/i, 'АВД '],
    [/^Аппарат Высокого давления\s+/i, 'АВД '],
    [/^Установка насосная гидроочистная\s+/i, 'УНГ '],
    [/^Установка насосная дозировочная\s+/i, 'Дозатор '],
    [/^Частотный преобразователь\s+/i, 'ПЧ '],
    [/^Преобразователь частоты\s+/i, 'ПЧ '],
    [/^Смартфон\s+/i, ''],
    [/^Ноутбук\s+/i, ''],
    [/^Газоанализатор переносный\s+/i, 'Газоанализатор '],
    [/^Мембранный насос\s+/i, 'Насос мембранный '],
    [/^Электорнасос\s+/i, 'Электронасос '],
    [/^Электродвиатель\s+/i, 'Электродвигатель '],
    [/^20-футовый контейнер\s*/i, 'Контейнер 20ft '],
    [/^40-футовый стандартный\s+морской ISO-Контейнер\s*/i, 'Контейнер 40ft '],
    [/^Контейнер 40фут\.\s*/i, 'Контейнер 40ft '],
    [/^Автомобиль\s+/i, ''],
    [/^Машина серии\s+"?Мангуст"?\s+/i, ''],
    [/^Мобильная баллонная система подачи сжатого воздуха\s+/i, 'Модуль ПТС '],
    [/^Мобильная балонная система подачи сжатого воздуха\s+/i, 'Модуль '],
  ];
  for (const [re, to] of reps) s = s.replace(re, to);
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length <= 72) return s || String(full || '').slice(0, 72);
  const cut = s.slice(0, 72);
  const sp = cut.lastIndexOf(' ');
  return (sp > 40 ? cut.slice(0, sp) : cut).replace(/[ ,;.\-]+$/g, '');
}

function modelKey(fullName) {
  const base = normalizeBase(fullName);
  const digest = crypto.createHash('sha1').update(base).digest('hex').slice(0, 16);
  return `osv01_${digest}`;
}

function tokens(name) {
  return new Set(
    String(name || '')
      .toLowerCase()
      .replace(/ё/g, 'е')
      .match(/[a-zа-я0-9]{3,}/g) || []
  );
}

function modelCodes(name) {
  const base = normalizeBase(name).replace(/\s+/g, '');
  const out = new Set();
  const re = /[a-zа-я0-9]*[0-9][a-zа-я0-9\-/]{2,}[a-zа-я0-9]*/gi;
  let m;
  while ((m = re.exec(base))) {
    const c = m[0].toLowerCase();
    if (c.length >= 4) out.add(c);
    const flat = c.replace(/[\-/._]/g, '');
    if (flat.length >= 4) out.add(flat);
    const digits = c.replace(/\D/g, '');
    if (digits.length >= 5) out.add(digits);
  }
  return out;
}

function scorePair(osvName, eqName) {
  const a = normalizeBase(osvName);
  const b = normalizeBase(eqName);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const ta = tokens(osvName);
  const tb = tokens(eqName);
  const inter = [...ta].filter((t) => tb.has(t)).length;
  const jac = inter / new Set([...ta, ...tb]).size;
  const ma = modelCodes(osvName);
  const mb = modelCodes(eqName);
  let mol = 0;
  for (const x of ma) {
    if (mb.has(x)) mol = Math.max(mol, 1);
    for (const y of mb) {
      if (x.length >= 5 && y.length >= 5 && (x.includes(y) || y.includes(x))) mol = Math.max(mol, 0.9);
    }
  }
  if (mol >= 0.9 && jac >= 0.08) return 0.55 + 0.35 * mol + 0.15 * jac;
  if (a.length >= 16 && (a.includes(b) || b.includes(a))) return 0.85;
  return 0.5 * jac + 0.2 * mol;
}

async function main() {
  if (!fs.existsSync(ROWS_PATH)) {
    console.error('Missing', ROWS_PATH);
    process.exit(1);
  }
  const osvRows = JSON.parse(fs.readFileSync(ROWS_PATH, 'utf8'));
  const pool = new Pool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm',
  });

  const report = {
    at: new Date().toISOString(),
    apply: APPLY,
    osv: osvRows.length,
    matched: 0,
    created: 0,
    price_filled: 0,
    price_mismatch: 0,
    linked_attrs: 0,
    missing_after: [],
  };

  try {
    const actor = (
      await pool.query(
        `SELECT id FROM users WHERE role='ADMIN' AND coalesce(is_active,true) ORDER BY id LIMIT 1`
      )
    ).rows[0];
    const wh = (await pool.query(`SELECT id FROM warehouses WHERE is_main IS TRUE LIMIT 1`)).rows[0];
    const actorId = actor?.id || 1;
    const whId = wh?.id || null;

    const { rows: eqAll } = await pool.query(
      `
      SELECT id, name, purchase_price, market_card_key, attrs, deleted_at
      FROM equipment
      WHERE deleted_at IS NULL AND coalesce(is_active,true)
      ORDER BY id
      `
    );

    const used = new Set();
    const byBase = new Map();
    for (const e of eqAll) {
      const b = normalizeBase(e.name);
      if (!byBase.has(b)) byBase.set(b, []);
      byBase.get(b).push(e);
      const full = e.attrs?.full_name || e.attrs?.osv01_name;
      if (full) {
        const fb = normalizeBase(full);
        if (!byBase.has(fb)) byBase.set(fb, []);
        byBase.get(fb).push(e);
      }
    }

    function findMatch(osv) {
      const base = normalizeBase(osv.name);
      const poolExact = (byBase.get(base) || []).filter((e) => !used.has(e.id));
      if (poolExact.length) return { eq: poolExact[0], score: 1 };

      let best = null;
      let bestScore = 0;
      for (const e of eqAll) {
        if (used.has(e.id)) continue;
        const s = scorePair(osv.name, e.name);
        const s2 = e.attrs?.full_name ? scorePair(osv.name, e.attrs.full_name) : 0;
        const sc = Math.max(s, s2);
        if (sc > bestScore) {
          bestScore = sc;
          best = e;
        }
      }
      if (best && bestScore >= 0.72) return { eq: best, score: bestScore };
      return null;
    }

    for (const osv of osvRows) {
      const full = String(osv.name).trim();
      const short = makeShortName(full);
      const key = modelKey(full);
      const price = Number(osv.price);
      const found = findMatch(osv);

      if (APPLY) {
        await pool.query(
          `INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
           VALUES ($1,$2,$3,'pending_photo',NOW())
           ON CONFLICT (key) DO UPDATE SET
             title=EXCLUDED.title, prompt_hint=EXCLUDED.prompt_hint, updated_at=NOW()`,
          [key, short, full.slice(0, 240)]
        );
      }

      if (found) {
        used.add(found.eq.id);
        report.matched++;
        const attrs = typeof found.eq.attrs === 'object' && found.eq.attrs ? { ...found.eq.attrs } : {};
        attrs.osv01_name = full;
        attrs.full_name = full;
        attrs.short_name = short;
        attrs.osv01_price = price;
        attrs.osv01_linked_at = new Date().toISOString();
        // не затираем osv01_import если уже true; если нет — помечаем link
        if (attrs.osv01_import !== true) attrs.osv01_linked = true;

        let setPrice = null;
        if (FILL_PRICES) {
          const cur = found.eq.purchase_price != null ? Number(found.eq.purchase_price) : null;
          if (!cur || cur <= 0) {
            setPrice = price;
            report.price_filled++;
          } else if (Math.abs(cur - price) > 1) {
            report.price_mismatch++;
            attrs.osv01_price_mismatch = { crm: cur, osv: price };
            if (FORCE_PRICE) {
              setPrice = price;
              report.price_filled++;
            }
          }
        }

        if (APPLY) {
          await pool.query(
            `UPDATE equipment SET
               name = CASE
                 WHEN attrs->>'osv01_import' = 'true' OR $5::bool THEN $2
                 ELSE name
               END,
               market_card_key = COALESCE(NULLIF(btrim(market_card_key),''), $3),
               purchase_price = COALESCE($4::numeric, purchase_price),
               book_value = CASE WHEN $4::numeric IS NOT NULL AND (book_value IS NULL OR book_value<=0) THEN $4::numeric ELSE book_value END,
               attrs = $6::jsonb,
               updated_at = NOW()
             WHERE id=$1`,
            [
              found.eq.id,
              short,
              key,
              setPrice,
              attrs.osv01_import === true || attrs.osv01_linked === true,
              JSON.stringify(attrs),
            ]
          );
          // если ключ был пустой/fallback — ставим наш
          await pool.query(
            `UPDATE equipment SET market_card_key=$2, updated_at=NOW()
             WHERE id=$1 AND (market_card_key IS NULL OR btrim(market_card_key)='' OR market_card_key LIKE 'fallback_%')`,
            [found.eq.id, key]
          );
        }
        report.linked_attrs++;
        continue;
      }

      // create
      report.created++;
      if (!APPLY) {
        report.missing_after.push(full);
        continue;
      }
      const qr = uuidv4();
      const inv = 'OSV01-' + crypto.randomBytes(5).toString('hex').toUpperCase();
      const attrs = {
        osv01_import: true,
        osv01_name: full,
        full_name: full,
        short_name: short,
        osv01_price: price,
      };
      const ins = await pool.query(
        `INSERT INTO equipment (
           name, inventory_number, qr_uuid, qr_code,
           purchase_price, book_value, quantity, unit,
           status, warehouse_id, condition, notes, attrs,
           market_card_key, created_by, created_at, updated_at
         ) VALUES (
           $1,$2,$3::uuid,$3,$4,$4,1,'шт',
           'on_warehouse',$5,'good',$6,$7::jsonb,
           $8,$9,NOW(),NOW()
         ) RETURNING id`,
        [
          short,
          inv,
          qr,
          price,
          whId,
          `Импорт из ОСВ 01; book=${price}`,
          JSON.stringify(attrs),
          key,
          actorId,
        ]
      );
      const id = ins.rows[0].id;
      used.add(id);
      await pool.query(
        `INSERT INTO market_ai_jobs(entity_type, entity_id, archetype_key, job_type, status, payload, next_run_at)
         VALUES ('equipment',$1,$2,'description','pending','{"source":"osv01_full_sync"}'::jsonb,NOW())`,
        [id, key]
      );
      await pool.query(
        `INSERT INTO market_ai_jobs(entity_type, archetype_key, job_type, status, payload, next_run_at)
         VALUES ('archetype',$1,'photo','pending','{"source":"osv01_full_sync"}'::jsonb,NOW())`,
        [key]
      );
    }

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
