'use strict';
/**
 * Финализация карточек ОСВ-01 на ПРОДЕ:
 *  - name = короткое; attrs.full_name / osv01_name = полное из ОСВ
 *  - уникальный market_card_key на модель (не shared equip_pump)
 *  - AI-описание с характеристиками из полного названия
 *  - AI-фото на архетип модели
 *
 *   node tools/osv01_finalize_cards.js --dry-run
 *   node tools/osv01_finalize_cards.js --apply --limit=30
 *   node tools/osv01_finalize_cards.js --apply --names-only
 *   node tools/osv01_finalize_cards.js --apply --desc-only --limit=40
 *   node tools/osv01_finalize_cards.js --apply --photo-only --limit=20
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const crypto = require('crypto');
const { Pool } = require('pg');

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const NAMES_ONLY = args.includes('--names-only');
const DESC_ONLY = args.includes('--desc-only');
const PHOTO_ONLY = args.includes('--photo-only');
const SKIP_NAMES = args.includes('--skip-names') || DESC_ONLY || PHOTO_ONLY;
function argNum(name, def) {
  const i = args.indexOf(name);
  if (i < 0) return def;
  const n = Number(args[i + 1]);
  return Number.isFinite(n) ? n : def;
}
const LIMIT = argNum('--limit', 50);

// routerai: google/gemini-2.5-flash недоступен; lite/gpt-4o-mini — ок (проверено 10.12.2026)
const DESC_MODEL = 'google/gemini-2.5-flash-lite';
const DESC_SYSTEM = `Ты технический редактор каталога основных средств промышленной компании (насосы, АВД, компрессоры, теплообменники, генераторы, контейнеры, авто, инструмент).
По полному бухгалтерскому наименованию напиши описание карточки на русском.
Жёсткие требования:
- 4–9 предложений, не больше 1000 символов;
- первая фраза: что это за изделие своими словами (не копируй название целиком);
- извлеки из названия ВСЕ явные характеристики: модель, марка, мощность кВт, давление бар, производительность л/мин или м³/ч, напряжение, габариты, материал, взрывозащита Ex, инвентарный/серийный номер контейнера и т.п.;
- если цифры есть в названии — обязательно включи их; не выдумывай цифры, которых нет;
- типичное применение в 1 предложении;
- без цен, без рекламы, без markdown, без списков с маркерами — связный текст.`;

function parseAttrs(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && raw) return raw;
  try {
    return JSON.parse(raw);
  } catch (_) {
    return {};
  }
}

function normalizeBase(name) {
  let s = String(name || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/["'`«»]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/,?\s*бу\s*\([^)]*\)/gi, '');
  s = s.replace(/[\s_\-]*(?:\((\d+)\)|(\d+))\s*$/g, '');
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
    [/^Установка насосная дозирующая\s*/i, 'Дозатор'],
    [/^Частотный преобразователь\s+/i, 'ПЧ '],
    [/^Преобразователь частоты\s+/i, 'ПЧ '],
    [/^Смартфон\s+/i, ''],
    [/^Ноутбук\s+/i, ''],
    [/^Газоанализатор переносный\s+/i, 'Газоанализатор '],
    [/^Газоанализатор\s+/i, 'Газоанализатор '],
    [/^Мембранный насос\s+/i, 'Насос мембранный '],
    [/^Электорнасос\s+/i, 'Электронасос '],
    [/^Электродвиатель\s+/i, 'Электродвигатель '],
    [/^20-футовый контейнер\s*/i, 'Контейнер 20ft '],
    [/^40-футовый стандартный\s+морской ISO-Контейнер\s*/i, 'Контейнер 40ft '],
    [/^Контейнер 40фут\.\s*/i, 'Контейнер 40ft '],
    [/^Автомобиль\s+/i, ''],
  ];
  for (const [re, to] of reps) s = s.replace(re, to);
  s = s.replace(/\s+/g, ' ').trim();

  if (s.length <= 72) return s || String(full || '').slice(0, 72);
  const cut = s.slice(0, 72);
  const sp = cut.lastIndexOf(' ');
  return (sp > 40 ? cut.slice(0, sp) : cut).replace(/[ ,;.\-]+$/g, '');
}

function modelKey(fullName) {
  // только ASCII: FK/пути фото не любят кириллицу в ключе
  const base = normalizeBase(fullName);
  const digest = crypto.createHash('sha1').update(base).digest('hex').slice(0, 16);
  return `osv01_${digest}`;
}

async function resolveApiKey(db) {
  const photo = require('../src/services/market-card-photo');
  return photo.resolveApiKey(db);
}

async function genDescription(apiKey, fullName, shortName) {
  const user = [
    `Полное наименование (ОСВ / бухгалтерия): ${fullName}`,
    `Короткое имя для витрины: ${shortName}`,
    'Сделай техническое описание карточки с характеристиками, извлечёнными из полного наименования.',
  ].join('\n');

  const res = await fetch('https://routerai.ru/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: DESC_MODEL,
      messages: [
        { role: 'system', content: DESC_SYSTEM },
        { role: 'user', content: user },
      ],
      temperature: 0.3,
      max_tokens: 750,
    }),
  });
  const text = await res.text();
  let json = {};
  try {
    json = JSON.parse(text);
  } catch (_) {}
  if (res.status === 402 || /no[_ ]?credit/i.test(text)) {
    const err = new Error('NO_CREDIT');
    err.code = 'NO_CREDIT';
    throw err;
  }
  if (!res.ok) throw new Error(json.error?.message || `chat HTTP ${res.status}`);
  let desc = String(json.choices?.[0]?.message?.content || '')
    .trim()
    .replace(/^["«]|["»]$/g, '')
    .replace(/\s+/g, ' ');
  if (desc.length > 1000) {
    const cut = desc.slice(0, 1000);
    const last = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'));
    desc = last > 400 ? cut.slice(0, last + 1) : cut;
  }
  if (desc.length < 50) throw new Error('SHORT_DESC');
  return desc;
}

async function main() {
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
    names: 0,
    desc_ok: 0,
    desc_fail: 0,
    photo_ok: 0,
    photo_skip: 0,
    photo_fail: 0,
    errors: [],
  };

  try {
    const { rows } = await pool.query(
      `
      SELECT id, name, market_card_key, photo_url, photo_source, attrs
      FROM equipment
      WHERE deleted_at IS NULL
        AND attrs->>'osv01_import' = 'true'
      ORDER BY id
      `
    );

    // 1) names + unique keys
    if (!SKIP_NAMES) {
      const byKey = new Map(); // key -> {title, ids[]}
      for (const row of rows) {
        const attrs = parseAttrs(row.attrs);
        const full = String(attrs.osv01_name || attrs.full_name || row.name || '').trim();
        const short = makeShortName(full);
        const key = modelKey(full);
        if (!byKey.has(key)) byKey.set(key, { title: short, full, ids: [] });
        byKey.get(key).ids.push(row.id);

        report.names++;
      }

      if (APPLY) {
        // 1) сначала архетипы (FK), 2) потом equipment
        for (const [key, g] of byKey.entries()) {
          await pool.query(
            `INSERT INTO market_card_archetypes(key, title, prompt_hint, status, updated_at)
             VALUES ($1,$2,$3,'pending_photo',NOW())
             ON CONFLICT (key) DO UPDATE SET
               title = EXCLUDED.title,
               prompt_hint = EXCLUDED.prompt_hint,
               updated_at = NOW()`,
            [key, g.title, g.full.slice(0, 240)]
          );
        }
        for (const row of rows) {
          const attrs = parseAttrs(row.attrs);
          const full = String(attrs.osv01_name || attrs.full_name || row.name || '').trim();
          const short = makeShortName(full);
          const key = modelKey(full);
          const nextAttrs = {
            ...attrs,
            osv01_import: true,
            osv01_name: full,
            full_name: full,
            short_name: short,
            names_finalized_at: new Date().toISOString(),
          };
          await pool.query(
            `UPDATE equipment SET
               name = $2,
               market_card_key = $3,
               attrs = $4::jsonb,
               updated_at = NOW()
             WHERE id = $1`,
            [row.id, short, key, JSON.stringify(nextAttrs)]
          );
        }
      }
      console.log(`names prepared: ${report.names}, unique models: ${byKey.size}`);
    }

    if (NAMES_ONLY) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }

    // reload after name updates
    const { rows: fresh } = await pool.query(
      `
      SELECT e.id, e.name, e.market_card_key, e.photo_url, e.photo_source, e.attrs,
             a.hero_photo_url, a.photo_source AS arch_photo_source, a.status AS arch_status
      FROM equipment e
      LEFT JOIN market_card_archetypes a ON a.key = e.market_card_key
      WHERE e.deleted_at IS NULL AND e.attrs->>'osv01_import'='true'
      ORDER BY e.id
      `
    );

    const apiKey = (!PHOTO_ONLY || !DESC_ONLY) ? await resolveApiKey(pool) : await resolveApiKey(pool);
    if (!apiKey) throw new Error('NO_API_KEY');

    // 2) descriptions
    if (!PHOTO_ONLY) {
      let n = 0;
      for (const row of fresh) {
        const attrs = parseAttrs(row.attrs);
        if (attrs.description_ai && String(attrs.description_ai).trim().length > 60 && !args.includes('--force-desc')) {
          continue;
        }
        if (n >= LIMIT) break;
        n++;
        const full = String(attrs.full_name || attrs.osv01_name || row.name);
        const short = String(attrs.short_name || row.name);
        try {
          if (!APPLY) {
            report.desc_ok++;
            continue;
          }
          const desc = await genDescription(apiKey, full, short);
          const next = {
            ...attrs,
            description_ai: desc,
            description_ai_at: new Date().toISOString(),
            description_ai_model: DESC_MODEL,
            description_source: 'osv01_finalize',
          };
          await pool.query(
            `UPDATE equipment SET attrs=$2::jsonb, updated_at=NOW() WHERE id=$1`,
            [row.id, JSON.stringify(next)]
          );
          // mark related pending description jobs done
          await pool.query(
            `UPDATE market_ai_jobs SET status='done', updated_at=NOW()
             WHERE entity_type='equipment' AND entity_id=$1 AND job_type='description'
               AND status IN ('pending','running','failed')`,
            [row.id]
          );
          report.desc_ok++;
          console.log(`desc ok #${row.id} ${short.slice(0, 50)}`);
          await new Promise((r) => setTimeout(r, 400));
        } catch (e) {
          report.desc_fail++;
          report.errors.push({ id: row.id, stage: 'desc', error: e.message });
          console.warn(`desc fail #${row.id}`, e.message);
          if (e.code === 'NO_CREDIT') break;
          if (/too many requests/i.test(e.message)) {
            await new Promise((r) => setTimeout(r, 2500));
          }
        }
      }
    }

    // 3) photos — unique archetype per model
    if (!DESC_ONLY) {
      const photo = require('../src/services/market-card-photo');
      const seenKeys = new Set();
      let n = 0;
      for (const row of fresh) {
        const key = row.market_card_key;
        if (!key || !String(key).startsWith('osv01_')) continue;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const hasHero =
          row.hero_photo_url &&
          String(row.hero_photo_url).trim() &&
          row.arch_photo_source &&
          row.arch_photo_source !== 'placeholder';
        if (hasHero && !args.includes('--force-photo')) {
          // sync to members
          if (APPLY) {
            await pool.query(
              `UPDATE equipment SET photo_url=$2, photo_source=COALESCE($3,'ai'), updated_at=NOW()
               WHERE market_card_key=$1
                 AND (photo_url IS NULL OR btrim(photo_url)='' OR photo_source IS NULL OR photo_source IN ('ai','placeholder'))`,
              [key, row.hero_photo_url, row.arch_photo_source]
            );
          }
          report.photo_skip++;
          continue;
        }
        if (n >= LIMIT) break;
        n++;
        try {
          if (!APPLY) {
            report.photo_ok++;
            continue;
          }
          const r = await photo.generateArchetypePhoto(pool, key);
          if (r.ok || r.skipped) {
            report.photo_ok++;
            console.log(`photo ok ${key} url=${r.url || 'skip'} cost=${r.cost_rub || 0}`);
            await pool.query(
              `UPDATE market_ai_jobs SET status='done', updated_at=NOW()
               WHERE entity_type='archetype' AND archetype_key=$1 AND job_type='photo'
                 AND status IN ('pending','running','failed','blocked')`,
              [key]
            );
          } else {
            report.photo_fail++;
            report.errors.push({ key, stage: 'photo', error: r.reason || 'fail' });
            if (r.reason === 'blocked' || r.reason === 'NO_CREDIT') break;
          }
        } catch (e) {
          report.photo_fail++;
          report.errors.push({ key, stage: 'photo', error: e.message });
          console.warn(`photo fail ${key}`, e.message);
          if (e.code === 'NO_CREDIT') break;
        }
      }
    }

    // final stats
    const { rows: st } = await pool.query(
      `
      SELECT
        count(*)::int AS total,
        count(*) FILTER (WHERE photo_url IS NOT NULL AND btrim(photo_url)<>'')::int AS with_photo,
        count(*) FILTER (WHERE attrs->>'description_ai' IS NOT NULL AND btrim(attrs->>'description_ai')<>'')::int AS with_desc,
        count(*) FILTER (WHERE market_card_key LIKE 'osv01_%')::int AS unique_key,
        count(*) FILTER (WHERE attrs->>'short_name' IS NOT NULL)::int AS with_short
      FROM equipment
      WHERE deleted_at IS NULL AND attrs->>'osv01_import'='true'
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
