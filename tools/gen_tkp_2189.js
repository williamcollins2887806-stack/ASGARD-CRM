#!/usr/bin/env node
'use strict';
const path = require('path');
const fs = require('fs');
const ROOT = process.env.ASGARD_ROOT || '/var/www/asgard-crm';
process.chdir(ROOT);

function loadEnv() {
  const env = {};
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_0-9]+)=(.*)$/);
    if (m) {
      const v = m[2].replace(/^"(.*)"$/, '$1');
      env[m[1]] = v;
      if (process.env[m[1]] == null || process.env[m[1]] === '') process.env[m[1]] = v;
    }
  }
  return env;
}
const env = loadEnv();

const { Client } = require(path.join(ROOT, 'node_modules/pg'));
const aiDraft = require(path.join(ROOT, 'src/services/tkp-ai-draft'));
const fullKp = require(path.join(ROOT, 'src/services/tkp-full-kp'));

const TID = 2189;
const AUTHOR_ID = 3474;

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
function txt(v) { return String(v == null ? '' : v).trim(); }
function workNameText(w) {
  if (!w) return '';
  if (typeof w === 'string') return txt(w);
  return txt(w.name || w.title);
}

async function main() {
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  const tender = (await c.query('SELECT * FROM tenders WHERE id=$1', [TID])).rows[0];
  const review = (await c.query(
    `SELECT * FROM tender_rp_reviews WHERE tender_id=$1
     ORDER BY (analysis_finalized_at IS NOT NULL) DESC, id DESC LIMIT 1`, [TID]
  )).rows[0];
  const director = await aiDraft.resolveCompanyDirector();
  const pricing = aiDraft.readPricing(review, tender);
  const techPlan = aiDraft.readTechPlan(review, pricing);
  let workNames = aiDraft.collectWorkNames(pricing, review);
  const reportJson = aiDraft.parseReviewJson(review);
  const dvPos = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];

  if (dvPos.length >= 2 && workNames.map(workNameText).filter(Boolean).length <= 1) {
    workNames = dvPos.map((p) => {
      const nm = txt(p.name);
      if (!nm || aiDraft.isInternalName(nm)) return null;
      return num(p.mh) > 0 ? { name: nm.slice(0, 300), manHours: num(p.mh) } : nm.slice(0, 300);
    }).filter(Boolean);
  }

  const items = aiDraft.buildItemizedClientItems({ pricing, techPlan, workNames });
  if (!items.length) throw new Error('no items');
  const subtotal = round2(items.reduce((s, it) => s + num(it.total), 0));
  const target = round2(pricing.priceNoVat);
  if (Math.abs(subtotal - target) >= 0.02 && items.length) {
    const diff = round2(target - subtotal);
    items[items.length - 1].total = round2(items[items.length - 1].total + diff);
    items[items.length - 1].price = items[items.length - 1].total;
  }
  const vat = aiDraft.vatFromBase(target, pricing.vatPct);

  const days = num((techPlan.schedule || {}).work_days) || num(pricing.durationDays) || 17;
  const sch = techPlan.schedule || {};
  const crew = Array.isArray(techPlan.crew) ? techPlan.crew : [];
  const shifts = num(sch.shift_mode) || num(techPlan.shifts_per_day) || 2;
  const shiftHours = num(sch.shift_hours) || 12;
  const manHours = num(techPlan.man_hours_total) || num((reportJson.asgard_smeta || {}).params && reportJson.asgard_smeta.params.man_hours) || 0;

  const mtrLines = (techPlan.mtr || []).map((m) => {
    const n = txt(m.name);
    if (!n) return null;
    const q = m.qty != null ? (' — ' + m.qty + (m.unit ? ' ' + m.unit : '')) : '';
    return n + q;
  }).filter(Boolean);

  const personnelParts = [];
  crew.forEach((x) => {
    const r = txt(x.role || x.role_name);
    const n = num(x.count);
    if (r && n > 0) personnelParts.push(r + ' — ' + n);
  });
  const regimeParts = [];
  regimeParts.push(shifts + (shifts > 1 ? ' смены' : ' смена') + ' в сутки');
  if (shiftHours > 0) regimeParts.push('смена ' + shiftHours + ' ч');
  regimeParts.push('продолжительность работ: ' + String(days).replace('.', ',') + ' раб. дн.');

  const techBlock = [
    'Технология выполнения:',
    '— Откачка технологического остатка НГВЖ и подтоварной воды.',
    '— Мойка и зачистка внутренних поверхностей резервуаров до чистого металла.',
    '— Дегазация аппаратов под огневые/ремонтные работы.',
    '— Сбор, транспортирование и утилизация шлама очистки.',
    'Состав бригады на объекте: ' + (personnelParts.join('; ') || 'бригада исполнителя') + '.',
    'Чем работаем (МТР исполнителя): ' + (mtrLines.join('; ') || 'насосы, ёмкости, СИЗ') + '.'
  ].join('\n');

  const scopeLines = ['Состав работ:'].concat(
    (workNames || []).map(workNameText).filter(Boolean).slice(0, 16).map((n) => '— ' + n)
  );
  const scope = techBlock + '\n' + scopeLines.join('\n');

  const apparatus = items.map((it) => ({
    equipment: it.name,
    inventory_no: it.unit || 'усл.',
    tube_data: 'по ведомости объёмов',
    qty: it.qty || 1,
    amount_no_vat: round2(it.total)
  }));

  const warranty = aiDraft.CONST.WARRANTY_DEFAULT;
  const payment = pricing.paymentTerms || aiDraft.CONST.PAYMENT_DEFAULT;
  const full = {
    object_name: txt(tender.customer_name) || 'ООО «МНКТ»',
    basis: 'Техническое задание / извещение заказчика',
    conditions: {
      mobilization: 'Мобилизация по согласованию. Срок выполнения — '
        + String(days).replace('.', ',') + ' рабочих дней с даты допуска на объект ('
        + shifts + (shifts > 1 ? ' смены' : ' смена') + ').',
      personnel: personnelParts.length
        ? ('Бригада: ' + personnelParts.join(', ') + '.')
        : 'Бригада исполнителя по утверждённому составу.',
      regime: regimeParts.join(', '),
      payment,
      customer_resources: 'Доступ на объект, вода, электроэнергия, место складирования, приём откачанной НГВЖ в коммуникации заказчика.',
      price_summary: ''
    },
    scope,
    scope_boundary: 'Граница объёма — позиции настоящего коммерческого предложения.',
    apparatus,
    transport_amount: 0,
    table_labels: {
      tbl_title: 'СТОИМОСТЬ РАБОТ И ЗАТРАТ',
      tbl_col1: 'Наименование работ',
      tbl_col2: 'Ед. изм.',
      tbl_col3: 'Объём / расчётные данные',
      tbl_col4: 'Кол-во',
      tbl_col5: 'Сумма без НДС, руб.'
    },
    cost_notes: 'Материально-техническое обеспечение исполнителя: '
      + mtrLines.join('; ') + '. ' + warranty,
    acceptance: [
      'Приёмка работ — по акту выполненных работ.',
      'Гарантия: ' + warranty,
      'Оплата: ' + payment
    ].join('\n'),
    risks: 'Срок и стоимость зависят от своевременного допуска на объект и готовности резервуаров.',
    customer_duties: aiDraft.CONST.CUSTOMER_DUTIES_DEFAULT,
    deliverables: [
      'Акт выполненных работ.',
      'Акты взвешивания шлама на утилизацию.',
      'Исполнительная документация по фактически выполненному объёму.'
    ].join('\n'),
    author_name: director.name,
    author_position: director.title
  };

  const subject = (aiDraft.pickWorkTitle(tender.tender_title)
    || 'Зачистка резервуаров от НГВЖ с утилизацией шлама').slice(0, 500);
  const description = String(aiDraft.defaultDescription(tender, pricing, workNames) || '').slice(0, 4000);
  const deadlineText = 'Срок выполнения — ' + String(days).replace('.', ',')
    + ' рабочих дней (' + shifts + (shifts > 1 ? ' смены' : ' смена') + ').';

  const tech = {
    crew: crew.map((x) => ({ role: txt(x.role || x.role_name), count: num(x.count) })).filter((x) => x.role && x.count > 0),
    mtr: (techPlan.mtr || []).map((m) => ({ name: txt(m.name), qty: m.qty, unit: m.unit, source: m.source, inventory_number: m.inventory_number })),
    work_days: days,
    trip_count: num(sch.trip_count) || 8,
    shifts_per_day: shifts,
    shift_hours: shiftHours,
    man_hours: manHours,
    warranty
  };

  const itemsPayload = {
    items,
    full,
    vat_pct: pricing.vatPct,
    subtotal: target,
    vat_sum: vat.vat,
    total_with_vat: vat.total,
    payment_terms: payment,
    warranty_text: warranty,
    deadline_text: deadlineText,
    scope_included: scopeLines.slice(1).map((l) => l.replace(/^—\s*/, '')),
    scope_excluded: ['Работы вне периметра ведомости объёмов.'],
    tech,
    meta: {
      source: 'recalc_2189_mnkt',
      mode: 'full',
      generated_at: new Date().toISOString(),
      review_id: review.id,
      price_no_vat: pricing.priceNoVat
    }
  };

  await c.query(
    `UPDATE tkp SET status='abandoned', updated_at=NOW()
     WHERE tender_id=$1 AND status='draft'
       AND COALESCE(source,'') IN ('batch_full_tkp_8','mimir_agent','ai_tender','recalc_2189_mnkt')`,
    [TID]
  );

  const ins = await c.query(
    `INSERT INTO tkp (
       subject, tender_id, link_type, customer_name, customer_inn, customer_address,
       work_description, contact_person, contact_phone, contact_email,
       items, total_sum, final_sum, deadline, validity_days, payment_terms,
       author_id, source, status, kp_variant
     ) VALUES (
       $1,$2,'tender',$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,30,$14,$15,
       'recalc_2189_mnkt','draft','full'
     ) RETURNING id`,
    [
      subject, TID, tender.customer_name || null, tender.customer_inn || null, tender.customer_address || null,
      description, tender.contact_name || null, tender.contact_phone || null, tender.contact_email || null,
      JSON.stringify(itemsPayload), target, vat.total, deadlineText, payment, AUTHOR_ID
    ]
  );
  const tkpId = ins.rows[0].id;
  const tkpRow = (await c.query('SELECT * FROM tkp WHERE id=$1', [tkpId])).rows[0];
  const company = await fullKp.resolveCompany();

  const docxBuf = fullKp.generateFullKpDocxBuffer(tkpRow, company, {
    variant: 'full', signature: true, stamp: true
  });
  const pdfBuf = await fullKp.generateFullKpPdfBuffer(tkpRow, {
    variant: 'full', signature: true, stamp: true
  });

  const uploadRoot = env.UPLOAD_DIR || path.join(ROOT, 'uploads');
  const dir = path.join(uploadRoot, 'tkp');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = Date.now();
  const pdfName = `tkp_${tkpId}_full_${stamp}.pdf`;
  const docxName = `tkp_${tkpId}_full_${stamp}.docx`;
  fs.writeFileSync(path.join(dir, pdfName), pdfBuf);
  fs.writeFileSync(path.join(dir, docxName), docxBuf);
  await c.query('UPDATE tkp SET pdf_path=$1, updated_at=NOW() WHERE id=$2', [`tkp/${pdfName}`, tkpId]);

  await c.query(
    `DELETE FROM documents WHERE tender_id=$1 AND type IN ('tkp','rp_tkp')
       AND (original_name LIKE 'ТКП_%_полное.pdf' OR original_name LIKE 'ТКП_%_полное.docx'
            OR original_name LIKE 'ТКП_%.pdf' OR original_name LIKE 'ТКП_%.docx')`,
    [TID]
  );

  const doc = await c.query(
    `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
     VALUES ($1,$2,'application/pdf',$3,'rp_tkp',$4,$5,$6,NOW()) RETURNING id`,
    [pdfName, `ТКП_${tkpId}_полное.pdf`, pdfBuf.length, TID, AUTHOR_ID, `/uploads/tkp/${pdfName}`]
  );
  await c.query(
    `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
     VALUES ($1,$2,'application/vnd.openxmlformats-officedocument.wordprocessingml.document',$3,'rp_tkp',$4,$5,$6,NOW())`,
    [docxName, `ТКП_${tkpId}_полное.docx`, docxBuf.length, TID, AUTHOR_ID, `/uploads/tkp/${docxName}`]
  );
  await c.query(
    `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
     VALUES ($1,$2,'application/pdf',$3,'tkp',$4,$5,$6,NOW())`,
    [pdfName, `ТКП_${tkpId}.pdf`, pdfBuf.length, TID, AUTHOR_ID, `/uploads/tkp/${pdfName}`]
  );
  await c.query(
    `UPDATE tender_rp_reviews SET tkp_file_id=$1, updated_at=NOW() WHERE id=$2`,
    [doc.rows[0].id, review.id]
  );

  console.log(JSON.stringify({
    ok: true,
    tkp_id: tkpId,
    doc_id: doc.rows[0].id,
    pdf: pdfName,
    docx: docxName,
    days,
    man_hours: tech.man_hours,
    price: target,
    price_vat: vat.total,
    items_n: items.length,
    mtr: tech.mtr.map((m) => m.name),
    crew: tech.crew
  }, null, 2));
  await c.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
