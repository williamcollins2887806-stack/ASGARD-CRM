'use strict';
/**
 * ДОБОР КАРТОЧЕК ПО СТАРЫМ ЗВОНКАМ (14.11.2026).
 *
 * Прогоняет резолв клиента по звонкам, у которых есть транскрипт и нет
 * client_inn. Каждый звонок:
 *   1. номер известен → связать;
 *   2. client_card ИНН/компания → DaData / web → связать или создать;
 *   3. не вышло → очередь (call_client_review).
 *
 * --apply  — писать в БД (по умолчанию dry-run)
 * --limit=N — сколько звонков (по умолчанию 200)
 * --only-ai — не звать веб-поиск (экономия), только номер+ИНН
 */

const db = require('../src/services/db');
const ai = require('../src/services/ai-provider');
const link = require('../src/services/call-client-link');

function arg(name, def = null) {
  const p = process.argv.find((a) => a.startsWith('--' + name));
  if (!p) return def;
  const v = p.split('=')[1];
  return v === undefined ? true : v;
}

async function main() {
  const apply = arg('apply') === true;
  const limit = parseInt(arg('limit', '200'), 10) || 200;

  await ai._loadKeysFromDB();

  const r = await db.query(
    `SELECT id, client_number, from_number, ai_lead_data
       FROM call_history
      WHERE client_inn IS NULL
        AND transcript_status = 'done'
        AND COALESCE(client_number, from_number) IS NOT NULL
      ORDER BY id DESC
      LIMIT $1`,
    [limit]
  );

  console.log(`Режим: ${apply ? 'APPLY' : 'DRY-RUN'}. Звонков: ${r.rows.length}\n`);

  const stats = { known: 0, ai_inn: 0, web: 0, queued: 0, errors: 0 };
  const created = [];

  for (const call of r.rows) {
    let ld = {};
    try { ld = typeof call.ai_lead_data === 'string' ? JSON.parse(call.ai_lead_data) : (call.ai_lead_data || {}); } catch (_) {}
    // client_card — новый блок (14.11). Если его нет, берём СТАРОЕ плоское
    // поле company_name: у 24 звонков компания уже распознана, пересчитывать
    // ИИ ради неё незачем.
    const card = (ld && ld.client_card) || {
      company_name: ld.company_name || null,
      inn: ld.customer_inn || null,
      city: ld.location || null,
      contact_person: ld.contact_person || null,
      position: null,
      phone: ld.contact_phone || null,
      confidence: ld.company_name ? 'medium' : 'low',
      said_explicitly: !!ld.company_name,
    };
    const phone = call.client_number || call.from_number || '';

    try {
      const res = await link.linkCallToCustomer(db, call, { client_card: card }, { dryRun: !apply, skipWeb: arg('only-ai') === true });
      const step = res && res.step;
      if (step === 'known_phone' || step === 'known_inn') stats.known += 1;
      else if (step === 'created_from_ai_inn') stats.ai_inn += 1;
      else if (step === 'web_created' || step === 'web_found_existing') stats.web += 1;
      else stats.queued += 1;

      if (res && res.inn) created.push({ call: call.id, inn: res.inn, step, name: res.customer && res.customer.name });
      console.log(`#${call.id} ${phone} → ${step}${res && res.inn ? ' [' + res.inn + ' ' + ((res.customer && res.customer.name) || '') + ']' : ''}`);
    } catch (e) {
      stats.errors += 1;
      console.log(`#${call.id} ${phone} → ОШИБКА: ${e.message}`);
    }
  }

  console.log('\n=== ИТОГ ===');
  console.log(stats);
  if (created.length) {
    console.log('\nСвязано/создано:');
    for (const c of created) console.log(`  #${c.call} → ${c.inn} ${c.name || ''} (${c.step})`);
  }

  if (!apply) {
    console.log('\nDRY-RUN: в БД ничего не записано. Запусти с --apply.');
  }

  await db.pool.end();
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
