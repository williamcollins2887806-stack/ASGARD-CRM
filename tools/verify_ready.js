'use strict';
/**
 * Проверка «можно ли отправлять» по каждому просчёту, готовому к ТКП.
 * Смотрим: сходится ли цена, есть ли позиции, часы, бригада, МТР.
 */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');

const IDS = [2138, 2134, 2124, 2042, 1868, 2157, 2148, 2144];
const OUT = '/tmp/verify_ready.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const out = [];
  const aiDraft = require(APP + '/src/services/tkp-ai-draft');

  for (const id of IDS) {
    out.push('');
    out.push('════════ ТЕНДЕР ' + id + ' ════════');
    const t = (await db.query(
      'SELECT id, left(COALESCE(tender_title,\'—\'),60) ti, COALESCE(customer_name,\'—\') cn FROM tenders WHERE id=$1',
      [id]
    )).rows[0];
    out.push(t.ti);
    out.push('Заказчик: ' + t.cn);

    const rv = (await db.query(
      `SELECT id, work_price, work_price_ex_vat, report_json, tech_json, decision, is_final
         FROM tender_rp_reviews WHERE tender_id=$1
        ORDER BY (analysis_finalized_at IS NOT NULL) DESC, updated_at DESC NULLS LAST LIMIT 1`,
      [id]
    )).rows[0];
    if (!rv) { out.push('  ❌ ПРОСЧЁТА НЕТ'); continue; }

    const pricing = aiDraft.readPricing(rv, { id });
    const techPlan = aiDraft.readTechPlan(rv, pricing);
    const workNames = aiDraft.collectWorkNames(pricing, rv);

    out.push('  цена без НДС: ' + Math.round(pricing.priceNoVat || 0));
    out.push('  позиций работ: ' + workNames.length);
    out.push('  бригада: ' + (techPlan.crew || []).map((c) => c.role + '×' + c.count).join(', ')
      || '(нет)');
    out.push('  МТР: ' + (techPlan.mtr || []).length + ' позиций');
    out.push('  срок: ' + ((techPlan.schedule && techPlan.schedule.work_days) || '—') + ' дн, '
      + ((techPlan.schedule && techPlan.schedule.shift_mode) || '1') + ' смен/сут');

    // Позиции клиента
    const full = aiDraft.buildItemizedClientItems({ pricing, techPlan, workNames });
    const short = aiDraft.buildClientItems(pricing, { summaryName: workNames[0] || 'Выполнение работ' });
    const sumFull = full.reduce((s, i) => s + (Number(i.total) || 0), 0);
    const sumShort = short.reduce((s, i) => s + (Number(i.total) || 0), 0);

    out.push('  ПОЗИЦИИ (полное КП): ' + full.length + ' шт, Σ ' + Math.round(sumFull)
      + (Math.abs(sumFull - (pricing.priceNoVat || 0)) < 1 ? ' ✅ сходится' : ' ❌ РАСХОД'));
    out.push('  ПОЗИЦИИ (короткое): ' + short.length + ' шт, Σ ' + Math.round(sumShort)
      + (Math.abs(sumShort - (pricing.priceNoVat || 0)) < 1 ? ' ✅' : ' ❌'));

    // Утечки внутренних статей
    const INTERNAL = /ФОТ|накладн|непредвиден|пайков|проживан|командировоч|^ИТР|^Мастер|^Слесарь|^Наблюдающ|амортизац|Подготовка на складе|Дни дороги/i;
    const leaks = full.filter((i) => INTERNAL.test(String(i.name || '')));
    const zero = full.filter((i) => Number(i.total) === 0);
    out.push('  утечек внутренних: ' + leaks.length + (leaks.length ? ' ❌ ' + leaks.slice(0, 2).map((l) => l.name).join('; ') : ' ✅'));
    out.push('  нулевых строк: ' + zero.length + (zero.length ? ' ⚠' : ' ✅'));

    // Примеры позиций
    out.push('  первые 3 позиции:');
    full.slice(0, 3).forEach((i) => out.push('    • ' + String(i.name).slice(0, 52) + ' | ' + i.qty + ' ' + i.unit + ' × ' + Math.round(i.price)));
  }
  fs.writeFileSync(OUT, out.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
