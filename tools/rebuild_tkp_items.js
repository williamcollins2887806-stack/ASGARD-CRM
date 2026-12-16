'use strict';
/**
 * Пересобрать позиции ТКП из закрытого просчёта РП.
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * Старые ТКП (до 15.11.2026) создавались без цен в строках: в `items.items`
 * лежали работы с `price: 0`, а `total_sum` висел отдельно. Документ печатал
 * 75 строк «0.00 ₽» и итог 12,5 млн — заказчику такое отправлять нельзя.
 *
 * Здесь позиции собираются тем же кодом, что и «ТКП через ИИ»
 * (`tkp-ai-draft.buildItemizedClientItems`): суммы берутся из просчёта,
 * внутренние строки (ФОТ, оклады, пайковые, накладные) отфильтрованы.
 *
 * Запуск: node rebuild_tkp_items.js <tkpId> [--save]
 */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const ID = Number(process.argv[2]);
const SAVE = process.argv.includes('--save');
const OUT = '/tmp/rb_' + ID + '.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const log = [];
  const aiDraft = require(APP + '/src/services/tkp-ai-draft');

  const tkp = (await db.query('SELECT * FROM tkp WHERE id=$1', [ID])).rows[0];
  if (!tkp) { log.push('нет ТКП ' + ID); fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }
  log.push('ТКП ' + ID + ' | тендер ' + (tkp.tender_id || '—')
    + ' | статус ' + tkp.status + ' | total_sum ' + tkp.total_sum);

  const tenderId = tkp.tender_id;
  if (!tenderId) { log.push('нет tender_id — пересобрать не из чего'); fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }

  const review = (await db.query(
    `SELECT id, work_price, work_price_ex_vat, report_json, tech_json, is_final, analysis_finalized_at
       FROM tender_rp_reviews WHERE tender_id=$1
      ORDER BY (analysis_finalized_at IS NOT NULL) DESC, updated_at DESC NULLS LAST, id DESC LIMIT 1`,
    [tenderId]
  )).rows[0];
  if (!review) { log.push('нет просчёта РП по тендеру ' + tenderId); fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }

  const pricing = aiDraft.readPricing(review, { id: tenderId });
  log.push('просчёт ' + review.id + ' | цена без НДС: ' + Math.round(pricing.priceNoVat || 0));
  if (!(pricing.priceNoVat > 0)) {
    log.push('цена нулевая — не пересобираю');
    fs.writeFileSync(OUT, log.join('\n')); await db.end(); return;
  }

  const techPlan = aiDraft.readTechPlan(review, pricing);
  const workNames = aiDraft.collectWorkNames(pricing, review);

  // ── Часы из АКТУАЛЬНОЙ сессии, а не из старых позиций просчёта ──────────
  // `report_json.dv_positions` фиксируются в момент закрытия просчёта. Если
  // после этого ДВ переразобрали (например добором трубок: «4 труб» →
  // «1782 труб»), в просчёте остаются прежние объёмы, и цены в ТКП выходят
  // равными — при том что часы в сессии уже разные (85 / 75 / 21).
  //
  // Подменяем manHours у тех работ, которые нашлись в сессии по имени.
  try {
    const sess = (await db.query(
      `SELECT stage_state FROM tkp_quick_sessions WHERE tender_id=$1
        ORDER BY stage_version DESC LIMIT 1`, [tenderId]
    )).rows[0];
    const livePos = (sess && sess.stage_state && Array.isArray(sess.stage_state.positions))
      ? sess.stage_state.positions : [];
    const liveHours = new Map();
    for (const p of livePos) {
      const nm = String((p && p.name) || '').trim().toLowerCase();
      const h = Number(p && p.mh) || 0;
      if (nm && h > 0) liveHours.set(nm, h);
    }
    if (liveHours.size) {
      const normName = (s) => String(s || '').toLowerCase()
        .replace(/[^а-яёa-z0-9]+/g, ' ').trim();
      const byNorm = new Map();
      for (const [k, v] of liveHours.entries()) byNorm.set(normName(k), v);
      let patched = 0;
      for (let i = 0; i < workNames.length; i += 1) {
        const w = workNames[i];
        const nm = typeof w === 'object' && w ? w.name : w;
        const nk = normName(nm);
        let h = byNorm.get(nk) || 0;
        if (!(h > 0) && nk.length >= 16) {
          for (const k of byNorm.keys()) {
            if (k.slice(0, 24) === nk.slice(0, 24)) { h = byNorm.get(k); break; }
          }
        }
        if (h > 0) { workNames[i] = { name: nm, manHours: h }; patched += 1; }
      }
      log.push('часов из сессии подставлено: ' + patched);
    }
  } catch (e) {
    log.push('часы из сессии не взяты: ' + e.message);
  }
  const cur = (() => { try { return JSON.parse(tkp.items || '{}'); } catch (_) { return {}; } })();
  const isFull = (tkp.kp_variant === 'full')
    || (Array.isArray(cur.items) && cur.items.length > 1);

  const items = isFull
    ? aiDraft.buildItemizedClientItems({ pricing, techPlan, workNames })
    : aiDraft.buildClientItems(pricing, { summaryName: workNames[0] || 'Выполнение работ' });

  const subtotal = items.reduce((s, i) => s + (Number(i.total) || 0), 0);
  const { vatFromBase } = aiDraft;
  const vat = vatFromBase(subtotal, pricing.vatPct || 22);

  log.push('вариант: ' + (isFull ? 'полное КП' : 'короткое КП'));
  log.push('позиций: ' + items.length + ' | Σ без НДС: ' + Math.round(subtotal)
    + ' | НДС: ' + Math.round(vat.vat) + ' | с НДС: ' + Math.round(vat.total));
  items.slice(0, 6).forEach((i) => log.push('  • ' + String(i.name).slice(0, 52)
    + ' | ' + i.qty + ' ' + i.unit + ' × ' + Math.round(i.price) + ' = ' + Math.round(i.total)));

  const INTERNAL = /ФОТ|накладн|непредвиден|пайков|проживан|командировоч|^ИТР|^Мастер|^Слесарь|^Наблюдающ|амортизац|Подготовка на складе|Дни дороги|СИЗ/i;
  const leaks = items.filter((i) => INTERNAL.test(String(i.name || '')));
  const zero = items.filter((i) => Number(i.total) === 0);
  log.push('ГЕЙТ: утечек ' + leaks.length + ', нулевых ' + zero.length);

  if (SAVE && items.length && subtotal > 0 && leaks.length === 0) {
    const next = Object.assign({}, cur, {
      items,
      vat_pct: pricing.vatPct || 22,
      subtotal: vat.base,
      vat_sum: vat.vat,
      total_with_vat: vat.total
    });
    await db.query(
      'UPDATE tkp SET items=$1::jsonb, total_sum=$2, final_sum=$3, updated_at=NOW() WHERE id=$4',
      [JSON.stringify(next), vat.base, vat.total, ID]
    );
    log.push('СОХРАНЕНО: total_sum=' + vat.base + ', final_sum=' + vat.total);
  } else if (SAVE) {
    log.push('НЕ СОХРАНЕНО: гейт не пройден');
  }
  fs.writeFileSync(OUT, log.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
