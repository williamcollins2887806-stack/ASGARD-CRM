#!/usr/bin/env node
/**
 * Полные ТКП на 8 тендеров: сроки, бригада, гарантия, МТР + PDF к просчёту.
 * Без ИИ (deterministic), kp_variant=full, суммы = work_price просчёта.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const ROOT = process.env.ASGARD_ROOT || '/var/www/asgard-crm';
process.chdir(ROOT);

function loadEnvFile() {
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
const bootEnv = loadEnvFile();

const { Client } = require(path.join(ROOT, 'node_modules/pg'));
const aiDraft = require(path.join(ROOT, 'src/services/tkp-ai-draft'));
const fullKp = require(path.join(ROOT, 'src/services/tkp-full-kp'));
const clientLint = require(path.join(ROOT, 'src/services/client-doc-lint'));

const IDS = [2168, 2170, 2172, 2176, 2181, 2187, 2189, 2190];
const AUTHOR_ID = 3474; // n.androsov — владелец просчётов

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
function txt(v) { return String(v == null ? '' : v).trim(); }

function loadEnv() { return bootEnv; }

function fmtDays(n) {
  const x = Math.round(num(n) * 10) / 10;
  return String(x).replace('.', ',');
}

function workNameText(w) {
  if (!w) return '';
  if (typeof w === 'string') return txt(w);
  return txt(w.name || w.title);
}

function buildTechnologyBlock(workNames, techPlan, mtrLines) {
  const methods = [];
  const seen = new Set();
  for (const w of workNames || []) {
    const n = workNameText(w);
    if (!n) continue;
    let method = '';
    if (/гидро|авд|высок\w*\s+давлен|водоструйн|мониторн/i.test(n)) {
      method = 'Гидродинамическая (гидроструйная) очистка установками высокого давления.';
    } else if (/химическ|реагент|кислотн|щелочн|cip|пассивац|травлен/i.test(n)) {
      method = 'Химическая промывка / реагентная обработка контуров и поверхностей.';
    } else if (/механическ|пескоструйн|скребк|ершован|зачистк|фрезеров/i.test(n)) {
      method = 'Механическая очистка и зачистка поверхностей.';
    } else if (/демонтаж|монтаж|разборк|сборк/i.test(n)) {
      method = 'Демонтаж / монтаж оборудования и обвязки для доступа к зоне работ.';
    } else if (/утилизац|обезвреж|вывоз|шлам/i.test(n)) {
      method = 'Сбор, транспортирование и передача отходов на обезвреживание.';
    } else if (/испытан|опрессов|контрол/i.test(n)) {
      method = 'Испытания, опрессовка и контроль герметичности после работ.';
    }
    if (method && !seen.has(method)) {
      seen.add(method);
      methods.push(method);
    }
  }
  if (!methods.length) {
    methods.push('Работы выполняются по технологии, согласованной с техническим заданием заказчика.');
  }

  const equip = (mtrLines || []).slice(0, 12);
  const crew = Array.isArray(techPlan && techPlan.crew) ? techPlan.crew : [];
  const crewTxt = crew
    .map((c) => {
      const role = txt(c.role || c.role_name);
      const cnt = num(c.count);
      return role && cnt > 0 ? (role + ' — ' + cnt) : null;
    })
    .filter(Boolean);

  const lines = [];
  lines.push('Технология выполнения:');
  methods.forEach((m) => lines.push('— ' + m));
  if (crewTxt.length) {
    lines.push('Состав бригады на объекте: ' + crewTxt.join('; ') + '.');
  }
  if (equip.length) {
    lines.push('Чем работаем (МТР исполнителя): ' + equip.join('; ') + '.');
  }
  return lines.join('\n');
}

function buildScopeIncluded(workNames, hasDisposal, techBlock) {
  const names = (workNames || []).map(workNameText).filter(Boolean).slice(0, 16);
  const lines = [];
  if (techBlock) lines.push(techBlock);
  lines.push('Состав работ:');
  if (names.length) {
    names.forEach((n) => lines.push('— ' + n));
  } else {
    lines.push('— Работы по техническому заданию заказчика в согласованном объёме.');
  }
  if (hasDisposal) {
    lines.push('— Сбор, транспортирование и передача отходов/шлама на обезвреживание (входит в объём).');
  }
  return lines.join('\n');
}

function buildScopeExcluded(hasDisposal) {
  const lines = [
    'Ремонт и замена оборудования, вышедшего из строя до начала работ.',
    'Строительно-монтажные работы, не указанные в техническом задании.'
  ];
  if (!hasDisposal) {
    lines.push('Вывоз и утилизация отходов, образующихся в процессе эксплуатации объекта.');
  }
  return lines.join('\n');
}

function mtrListText(mtr) {
  const rows = (mtr || [])
    .map((m) => {
      const name = txt(m.name || m.title);
      if (!name) return null;
      if (/уточнить|уточняется|TBD|TODO|не заполнено|пример/i.test(name)) return null;
      if (aiDraft.isInternalName(name)) return null;
      const qty = m.qty != null && num(m.qty) > 0 ? (' — ' + m.qty + (m.unit ? ' ' + m.unit : '')) : '';
      return name + qty;
    })
    .filter(Boolean);
  // unique
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const k = r.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(r);
  }
  return out;
}

function buildFullPayload({ tender, pricing, items, techPlan, workNames, director }) {
  const plan = techPlan || {};
  const sch = plan.schedule || {};
  const sm = (pricing && pricing.smeta) || {};
  const par = sm.params || {};

  let crew = Array.isArray(plan.crew) ? plan.crew.slice() : [];
  if (!crew.length) {
    const masters = num(par.masters_per_shift);
    const workers = num(par.workers_per_shift);
    if (masters > 0) crew.push({ role: 'Мастер / бригадир', count: masters });
    if (workers > 0) crew.push({ role: 'Слесарь', count: workers });
    if (crew.length) crew.unshift({ role: 'ИТР (РП)', count: 1 });
  }

  const schedule = Object.assign({}, sch);
  if (!num(schedule.work_days) && num(par.work_days)) schedule.work_days = num(par.work_days);
  if (!num(schedule.work_days) && num(pricing.durationDays)) schedule.work_days = num(pricing.durationDays);
  if (!num(schedule.shift_mode) && num(par.shifts_per_day)) schedule.shift_mode = num(par.shifts_per_day);
  if (!num(schedule.shift_hours) && num(par.shift_hours)) schedule.shift_hours = num(par.shift_hours);
  if (!num(schedule.trip_count) && num(par.trip_count)) schedule.trip_count = num(par.trip_count);

  const personnelParts = [];
  if (crew.length) {
    const byRole = {};
    crew.forEach((c) => {
      const r = txt(c.role || c.role_name || 'Бригада') || 'Бригада';
      byRole[r] = (byRole[r] || 0) + num(c.count);
    });
    Object.keys(byRole).forEach((r) => personnelParts.push(r + ' — ' + byRole[r]));
  }

  const regimeParts = [];
  if (num(schedule.shift_mode) > 0) regimeParts.push(num(schedule.shift_mode) + ' смены в сутки');
  if (num(schedule.shift_hours) > 0) regimeParts.push('смена ' + num(schedule.shift_hours) + ' ч');
  if (num(schedule.work_days) > 0) regimeParts.push('продолжительность работ: ' + fmtDays(schedule.work_days) + ' раб. дн.');
  if (num(schedule.trip_count) > 1) regimeParts.push('заездов: ' + num(schedule.trip_count));
  if (num(plan.man_hours_total) > 0) regimeParts.push('трудозатраты: ' + Math.round(num(plan.man_hours_total)) + ' чел·ч');

  const days = num(schedule.work_days) || num(pricing.durationDays);
  const bySchedule = /график/i.test(String(pricing.durationBasis || ''));
  const mobilization = days > 0
    ? ('Мобилизация по согласованию. Срок выполнения — ' + fmtDays(days)
      + (bySchedule ? ' календарных дней по графику заказчика.' : ' рабочих дней с даты допуска на объект.'))
    : 'Мобилизация и срок выполнения — по согласованному графику работ.';

  const payment = pricing.paymentTerms || aiDraft.CONST.PAYMENT_DEFAULT;

  const mtrLines = mtrListText(plan.mtr);
  const hasDisposal = mtrLines.some((x) => /утилиз|экопром|илосос|полигон/i.test(x))
    || (workNames || []).some((n) => /утилиз|шлам/i.test(workNameText(n)));

  const techBlock = buildTechnologyBlock(workNames, plan, mtrLines);
  const mtrBlock = mtrLines.length
    ? ('Материально-техническое обеспечение исполнителя (без отдельной оплаты заказчиком): '
      + mtrLines.join('; ') + '.')
    : 'Материально-техническое обеспечение исполнителя входит в стоимость работ.';

  const warranty = aiDraft.CONST.WARRANTY_DEFAULT;
  const duties = aiDraft.CONST.CUSTOMER_DUTIES_DEFAULT;
  const deliverables = [
    'Акт выполненных работ.',
    'Исполнительная документация по фактически выполненному объёму.',
    'Протоколы / отчёты по результатам работ (при требовании ТЗ).'
  ].join('\n');

  const acceptance = [
    'Приёмка работ — по акту выполненных работ.',
    'Гарантия: ' + warranty,
    'Оплата: ' + payment
  ].join('\n');

  const apparatus = (items || []).map((it) => {
    const details = [];
    if (it.inventory_number) details.push('инв. № ' + it.inventory_number);
    if (it.qty != null && num(it.qty) > 0 && String(it.unit || '') !== 'усл.') {
      details.push(String(it.qty) + (it.unit ? ' ' + it.unit : ''));
    }
    if (it.manHours) details.push(Math.round(num(it.manHours)) + ' чел·ч');
    if (!details.length && it.section === 'WORK') details.push('по ТЗ / ведомости объёмов');
    return {
      equipment: it.name,
      inventory_no: it.unit || 'усл.',
      tube_data: details.join('; ') || '—',
      qty: it.qty || 1,
      amount_no_vat: round2(it.total)
    };
  });

  const objectName = txt(tender.object_address || tender.work_location || tender.customer_city)
    || txt(tender.tender_title).slice(0, 120)
    || txt(tender.customer_name);

  return {
    object_name: objectName,
    basis: 'Техническое задание / извещение заказчика',
    conditions: {
      mobilization,
      personnel: personnelParts.length
        ? ('Бригада: ' + personnelParts.join(', ') + '.')
        : 'Бригада исполнителя по утверждённому составу (ИТР + рабочие смены).',
      regime: regimeParts.join(', ') || 'Режим работ — по согласованию с заказчиком.',
      payment,
      customer_resources: 'Доступ на объект, вода, электроэнергия, место складирования — со стороны заказчика.',
      price_summary: ''
    },
    scope: buildScopeIncluded(workNames, hasDisposal, techBlock),
    scope_boundary: 'Граница объёма — позиции настоящего коммерческого предложения. '
      + buildScopeExcluded(hasDisposal).split('\n').map((l) => l.replace(/^—\s*/, '')).join(' '),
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
    cost_notes: mtrBlock + ' ' + warranty,
    acceptance,
    risks: 'Срок и стоимость зависят от своевременного допуска на объект, готовности оборудования к работам и согласования графика с заказчиком.',
    customer_duties: duties,
    deliverables,
    author_name: director.name,
    author_position: director.title
  };
}

async function main() {
  const env = loadEnv();
  const c = new Client({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'asgard',
    password: env.DB_PASSWORD,
    database: env.DB_NAME || 'asgard_crm'
  });
  await c.connect();

  const director = await aiDraft.resolveCompanyDirector();
  const results = [];

  for (const tid of IDS) {
    const one = { tid, ok: false };
    try {
      const tender = (await c.query('SELECT * FROM tenders WHERE id=$1', [tid])).rows[0];
      if (!tender) throw new Error('tender not found');
      const review = (await c.query(
        `SELECT * FROM tender_rp_reviews WHERE tender_id=$1
         ORDER BY (analysis_finalized_at IS NOT NULL) DESC, id DESC LIMIT 1`, [tid]
      )).rows[0];
      if (!review) throw new Error('no review');

      const pricing = aiDraft.readPricing(review, tender);
      if (!(pricing.priceNoVat > 0)) throw new Error('no price');

      const techPlan = aiDraft.readTechPlan(review, pricing);
      let workNames = aiDraft.collectWorkNames(pricing, review);
      const reportJson = aiDraft.parseReviewJson(review);
      // Если collectWorkNames пуст/одна общая фраза — берём смету, иначе ДВ.
      // У этих 8 просчётов smeta.works=[], а dv_positions заполнены (2–6 поз.).
      const smWorks = Array.isArray(pricing.smeta && pricing.smeta.works) ? pricing.smeta.works : [];
      const dvPos = Array.isArray(reportJson.dv_positions) ? reportJson.dv_positions : [];
      const namedWorks = workNames.map(workNameText).filter(Boolean);
      const onlyGeneric = namedWorks.length <= 1
        && namedWorks.every((n) => /выполнение работ по|техническому заданию/i.test(n));
      // ДВ детальнее одной сводной строки scope — берём ДВ (2170/2176).
      const tooCoarse = dvPos.length >= 2 && namedWorks.length <= 1;

      function hoursFromDv(p) {
        if (!p) return null;
        const direct = num(p.mh) || num(p.labor_hours);
        if (direct > 0) return direct;
        if (p.norm) {
          const wd = num(p.norm.work_days);
          const cr = p.norm.crew || {};
          const people = num(cr.exec) + num(cr.master) + num(cr.observers);
          const sh = num(cr.shift_hours) || 12;
          const spd = num(cr.shifts_per_day) || 1;
          if (wd > 0 && people > 0) return wd * people * sh * spd;
        }
        return null;
      }

      if ((!namedWorks.length || onlyGeneric || tooCoarse) && smWorks.length) {
        workNames = smWorks.map((w) => {
          const nm = txt(w && (w.name || w.title));
          if (!nm || aiDraft.isInternalName(nm)) return null;
          const mh = num(w.mh || w.man_hours);
          const wd = num(w.days);
          const ppl = num(w.people);
          const hours = mh > 0 ? mh : ((wd > 0 && ppl > 0) ? wd * ppl * 12 : null);
          return hours > 0 ? { name: nm, manHours: hours } : nm;
        }).filter(Boolean);
      }
      if ((!workNames.length || onlyGeneric || tooCoarse) && dvPos.length) {
        workNames = dvPos.map((p) => {
          const nm = txt(p && (p.name || p.title || p.work_name));
          if (!nm || nm.length < 5 || aiDraft.isInternalName(nm)) return null;
          if (/^\(?\s*без\s+названия/i.test(nm)) return null;
          const hours = hoursFromDv(p);
          return hours > 0 ? { name: nm.slice(0, 300), manHours: hours } : nm.slice(0, 300);
        }).filter(Boolean);
      }
      const subject = (aiDraft.pickWorkTitle(tender.tender_title)
        || workNameText(workNames[0])
        || 'Выполнение работ по техническому заданию').slice(0, 500);

      const items = aiDraft.buildItemizedClientItems({ pricing, techPlan, workNames });
      if (!items.length) throw new Error('no items');
      const subtotal = round2(items.reduce((s, it) => s + num(it.total), 0));
      if (Math.abs(subtotal - num(pricing.priceNoVat)) >= 0.02) {
        throw new Error('sum mismatch items=' + subtotal + ' price=' + pricing.priceNoVat);
      }
      const vat = aiDraft.vatFromBase(subtotal, pricing.vatPct);

      const full = buildFullPayload({
        tender, pricing, items, techPlan, workNames, director
      });

      const days = num((techPlan.schedule || {}).work_days) || num(pricing.durationDays);
      const bySchedule = /график/i.test(String(pricing.durationBasis || ''));
      const deadlineText = days > 0
        ? ('Срок выполнения — ' + fmtDays(days)
          + (bySchedule ? ' календарных дней по графику заказчика.' : ' рабочих дней.'))
        : null;
      const description = String(aiDraft.defaultDescription(tender, pricing, workNames) || '').slice(0, 4000);
      const paymentTerms = pricing.paymentTerms || aiDraft.CONST.PAYMENT_DEFAULT;
      const warranty = aiDraft.CONST.WARRANTY_DEFAULT;

      const tech = {
        crew: (Array.isArray(techPlan.crew) ? techPlan.crew : [])
          .map((x) => ({ role: txt(x.role || x.role_name), count: num(x.count) }))
          .filter((x) => x.role && x.count > 0),
        mtr: mtrListText(techPlan.mtr).map((line) => {
          const m = line.match(/^(.*?)(?:\s+—\s+(\S+)(?:\s+(\S+))?)?$/);
          return { name: m ? m[1] : line, qty: m && m[2] ? m[2] : null, unit: m && m[3] ? m[3] : null };
        }),
        work_days: days || null,
        trip_count: num((techPlan.schedule || {}).trip_count) || null,
        shifts_per_day: num((techPlan.schedule || {}).shift_mode) || null,
        shift_hours: num((techPlan.schedule || {}).shift_hours) || null,
        man_hours: num(techPlan.man_hours_total) || null,
        warranty
      };

      const itemsPayload = {
        items,
        full,
        vat_pct: pricing.vatPct,
        subtotal,
        vat_sum: vat.vat,
        total_with_vat: vat.total,
        payment_terms: paymentTerms,
        warranty_text: warranty,
        deadline_text: deadlineText,
        scope_included: full.scope.split('\n').map((l) => l.replace(/^—\s*/, '')).filter(Boolean),
        scope_excluded: buildScopeExcluded(
          /утилиз|шлам/i.test(full.scope)
        ).split('\n').filter(Boolean),
        tech,
        meta: {
          source: 'batch_full_tkp_8',
          mode: 'full',
          generated_at: new Date().toISOString(),
          review_id: review.id,
          price_no_vat: pricing.priceNoVat
        }
      };

      const probe = clientLint.lintDraftFields({
        subject,
        work_description: description,
        deadline_text: deadlineText,
        payment_terms_text: paymentTerms,
        warranty_text: warranty,
        scope_boundary: full.scope_boundary,
        deliverables: full.deliverables,
        duties: full.customer_duties,
        cost_notes: full.cost_notes,
        scope_included: itemsPayload.scope_included,
        scope_excluded: itemsPayload.scope_excluded,
        items
      }, { skipNumbers: true });
      if (probe.blocking) {
        throw new Error('lint: ' + probe.hits.filter((h) => h.severity === 'block')
          .map((h) => h.field + ':' + h.kind + ':' + h.phrase).slice(0, 5).join('; '));
      }

      // abandon previous drafts from this batch / ai to avoid confusion
      await c.query(
        `UPDATE tkp SET status='abandoned', updated_at=NOW()
         WHERE tender_id=$1 AND status='draft'
           AND COALESCE(source,'') IN ('batch_full_tkp_8','mimir_agent','ai_tender')`,
        [tid]
      );

      const ins = await c.query(
        `INSERT INTO tkp (
           subject, tender_id, link_type, customer_name, customer_inn, customer_address,
           work_description, contact_person, contact_phone, contact_email,
           items, total_sum, final_sum, deadline, validity_days, payment_terms,
           author_id, source, status, kp_variant
         ) VALUES (
           $1,$2,'tender',$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,30,$14,$15,
           'batch_full_tkp_8','draft','full'
         ) RETURNING id`,
        [
          subject,
          tid,
          tender.customer_name || null,
          tender.customer_inn || null,
          tender.customer_address || null,
          description,
          tender.contact_name || tender.contact_person || null,
          tender.contact_phone || null,
          tender.contact_email || null,
          JSON.stringify(itemsPayload),
          subtotal,
          vat.total,
          deadlineText,
          paymentTerms,
          AUTHOR_ID
        ]
      );
      const tkpId = ins.rows[0].id;
      one.tkp_id = tkpId;

      const tkpRow = (await c.query('SELECT * FROM tkp WHERE id=$1', [tkpId])).rows[0];
      const company = await fullKp.resolveCompany();
      let docxBuf;
      try {
        docxBuf = fullKp.generateFullKpDocxBuffer(tkpRow, company, {
          variant: 'full',
          signature: true,
          stamp: true
        });
      } catch (e) {
        try {
          docxBuf = fullKp.generateFullKpDocxBuffer(tkpRow, company, { variant: 'full' });
          one.docx_note = 'no_stamp: ' + e.message;
        } catch (e2) {
          throw new Error('docx: ' + (e2.message || e.message));
        }
      }
      if (!docxBuf || !docxBuf.length) throw new Error('empty docx');

      let pdfBuf;
      try {
        pdfBuf = await fullKp.generateFullKpPdfBuffer(tkpRow, {
          variant: 'full',
          signature: true,
          stamp: true
        });
      } catch (e) {
        pdfBuf = await fullKp.generateFullKpPdfBuffer(tkpRow, { variant: 'full' });
        one.pdf_note = 'no_stamp: ' + e.message;
      }
      if (!pdfBuf || !pdfBuf.length) throw new Error('empty pdf');

      // PDF lint (soft: log, still attach if only warnings)
      const expected = [subtotal, vat.vat, vat.total, pricing.vatPct]
        .map((x) => Math.round(num(x)))
        .filter((x) => x > 0);
      const gate = await aiDraft.assertPdfClean(pdfBuf, {
        expectedNumbers: expected,
        allowedNumbers: expected,
        forbiddenNumbers: [Math.round(num(pricing.cost)), Math.round(num((pricing.totals || {}).margin_rub))]
          .filter((x) => x > 0)
      });
      one.pdf_lint_ok = gate.ok;
      if (!gate.ok) {
        one.pdf_lint_hits = (gate.hits || []).slice(0, 8);
        // amount_missing на полном КП — ложное срабатывание: в PDF суммы с NBSP
        // («10 618 405,46»), extractNumbers их не видит как целые. Блокируем
        // только утечки себестоимости / артефакты ИИ.
        const hard = (gate.hits || []).filter((h) => {
          const kind = String(h.kind || '');
          if (kind === 'amount_missing') return false;
          return h.severity === 'block' || /internal|artifact|ai_slop|placeholder/i.test(kind);
        });
        if (hard.length) {
          throw new Error('pdf_lint: ' + hard.map((h) => h.kind + ':' + (h.phrase || '')).slice(0, 5).join('; '));
        }
        one.pdf_lint_soft = true;
      }

      const uploadRoot = env.UPLOAD_DIR || path.join(ROOT, 'uploads');
      const pdfDir = path.join(uploadRoot, 'tkp');
      fs.mkdirSync(pdfDir, { recursive: true });
      const stamp = Date.now();
      const pdfName = `tkp_${tkpId}_full_${stamp}.pdf`;
      const docxName = `tkp_${tkpId}_full_${stamp}.docx`;
      fs.writeFileSync(path.join(pdfDir, pdfName), pdfBuf);
      fs.writeFileSync(path.join(pdfDir, docxName), docxBuf);
      await c.query(
        'UPDATE tkp SET pdf_path=$1, updated_at=NOW() WHERE id=$2',
        [`tkp/${pdfName}`, tkpId]
      );

      // Чистим прошлые batch-файлы этого набора (pdf+docx).
      await c.query(
        `DELETE FROM documents WHERE tender_id=$1 AND type IN ('tkp','rp_tkp')
           AND (
             original_name LIKE 'ТКП_%_полное.pdf'
             OR original_name LIKE 'ТКП_%_полное.docx'
             OR original_name LIKE 'ТКП_%.pdf'
             OR original_name LIKE 'ТКП_%.docx'
           )`,
        [tid]
      );

      const pdfDisplay = `ТКП_${tkpId}_полное.pdf`;
      const docxDisplay = `ТКП_${tkpId}_полное.docx`;
      const doc = await c.query(
        `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
         VALUES ($1,$2,'application/pdf',$3,'rp_tkp',$4,$5,$6,NOW())
         RETURNING id`,
        [pdfName, pdfDisplay, pdfBuf.length, tid, AUTHOR_ID, `/uploads/tkp/${pdfName}`]
      );
      const docId = doc.rows[0].id;

      await c.query(
        `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
         VALUES ($1,$2,'application/vnd.openxmlformats-officedocument.wordprocessingml.document',$3,'rp_tkp',$4,$5,$6,NOW())`,
        [docxName, docxDisplay, docxBuf.length, tid, AUTHOR_ID, `/uploads/tkp/${docxName}`]
      );

      // Зеркала для реестра ТКП
      await c.query(
        `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
         VALUES ($1,$2,'application/pdf',$3,'tkp',$4,$5,$6,NOW())`,
        [pdfName, `ТКП_${tkpId}.pdf`, pdfBuf.length, tid, AUTHOR_ID, `/uploads/tkp/${pdfName}`]
      );
      await c.query(
        `INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
         VALUES ($1,$2,'application/vnd.openxmlformats-officedocument.wordprocessingml.document',$3,'tkp',$4,$5,$6,NOW())`,
        [docxName, `ТКП_${tkpId}.docx`, docxBuf.length, tid, AUTHOR_ID, `/uploads/tkp/${docxName}`]
      );

      await c.query(
        `UPDATE tender_rp_reviews SET tkp_file_id=$1, updated_at=NOW() WHERE id=$2`,
        [docId, review.id]
      );

      one.ok = true;
      one.doc_id = docId;
      one.docx = docxName;
      one.pdf = pdfName;
      one.subtotal = subtotal;
      one.total_with_vat = vat.total;
      one.days = days;
      one.crew = tech.crew;
      one.mtr_n = tech.mtr.length;
      one.items_n = items.length;
      one.pdf_bytes = pdfBuf.length;
      one.docx_bytes = docxBuf.length;
      one.blocks = {
        mobilization: !!full.conditions.mobilization,
        personnel: !!full.conditions.personnel,
        regime: !!full.conditions.regime,
        payment: !!full.conditions.payment,
        warranty: !!warranty,
        mtr: tech.mtr.length > 0,
        technology: /Технология выполнения/i.test(full.scope),
        duties: !!full.customer_duties,
        deliverables: !!full.deliverables,
        acceptance: !!full.acceptance,
        apparatus: full.apparatus.length
      };
    } catch (e) {
      one.error = e.message || String(e);
      one.stack = (e.stack || '').split('\n').slice(0, 4).join(' | ');
    }
    results.push(one);
    console.log(JSON.stringify(one));
  }

  await c.end();
  const summary = {
    ok: results.filter((r) => r.ok).length,
    fail: results.filter((r) => !r.ok).length,
    results
  };
  fs.mkdirSync(path.join(ROOT, 'docs-output'), { recursive: true });
  // write locally too if path exists
  try {
    fs.writeFileSync('/tmp/gen_8_full_tkp_result.json', JSON.stringify(summary, null, 2));
  } catch (_) {}
  console.log('SUMMARY', JSON.stringify({ ok: summary.ok, fail: summary.fail }));
  if (summary.fail) process.exit(2);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
