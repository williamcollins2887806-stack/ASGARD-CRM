'use strict';
/**
 * Создать ТКП от лица ТО (Гаджи, id 3472) — тем же кодом, что кнопка
 * «ТКП через ИИ» в саге тендеров: tkp-ai-draft + full-kp + PDF.
 *
 * Не пишем ТКП руками: вызываем боевую сборку, чтобы результат совпадал
 * с тем, что увидит ТО при нажатии кнопки.
 *
 * Запуск: node make_tkp.js <tenderId> [--save]
 */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const path = require('path');
const { Client } = require(APP + '/node_modules/pg');

const T = Number(process.argv[2]);
const SAVE = process.argv.includes('--save');
const TO_USER = 3472; // Гаджи, роль TO
const OUT = '/tmp/mktkp_' + T + '.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const log = [];
  const aiDraft = require(APP + '/src/services/tkp-ai-draft');

  const t = (await db.query(
    `SELECT id, tender_title, customer_name, customer_inn, tender_description
       FROM tenders WHERE id=$1`, [T]
  )).rows[0];
  if (!t) { log.push('нет тендера ' + T); fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }
  log.push('тендер ' + T + ': ' + t.tender_title);

  const review = (await db.query(
    `SELECT id, work_price, work_price_ex_vat, report_json, tech_json, is_final,
            analysis_finalized_at, decision
       FROM tender_rp_reviews WHERE tender_id=$1
      ORDER BY (analysis_finalized_at IS NOT NULL) DESC, updated_at DESC NULLS LAST LIMIT 1`,
    [T]
  )).rows[0];
  if (!review) { log.push('нет просчёта'); fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }

  const pricing = aiDraft.readPricing(review, { id: T });
  if (!(pricing.priceNoVat > 0)) {
    log.push('цена нулевая — ТКП не строим');
    fs.writeFileSync(OUT, log.join('\n')); await db.end(); return;
  }

  const techPlan = aiDraft.readTechPlan(review, pricing);
  const workNames = aiDraft.collectWorkNames(pricing, review);

  // Часы берём из актуальной сессии: в report_json.dv_positions их может не быть.
  const workNorms = require(APP + '/src/services/work-norms');
  const { inputsForPosition } = require(APP + '/src/services/norm-inputs');
  const hourRows = [];
  try {
    const sess = (await db.query(
      `SELECT stage_state FROM tkp_quick_sessions WHERE tender_id=$1
        ORDER BY stage_version DESC LIMIT 1`, [T]
    )).rows[0];
    const live = (sess && sess.stage_state && Array.isArray(sess.stage_state.positions))
      ? sess.stage_state.positions : [];
    for (const p of live) {
      const h = Number(p.mh) || 0;
      if (p && p.name && h > 0) hourRows.push({ name: String(p.name), hours: h });
    }
    log.push('часов из сессии: ' + hourRows.length);
  } catch (e) {
    log.push('сессия не прочитана: ' + e.message);
  }

  if (!hourRows.length) {
    try {
      const dvPos = Array.isArray((review.report_json || {}).dv_positions)
        ? review.report_json.dv_positions : [];
      const catalog = await workNorms.loadCatalog(db);
      for (const p of dvPos) {
        if (!p || !p.name) continue;
        const direct = Number(p.mh) || Number(p.labor_hours) || Number(p.labor_hours_input);
        let hours = direct;
        if (!(hours > 0)) {
          try {
            const inputs = inputsForPosition(p, catalog);
            const b = await workNorms.tryNormPreviewForEstimate(db, {
              work: { work_title: p.name },
              norm_inputs: {
                category_code: p.category_code, method_code: p.method_code,
                inputs, fouling: p.fouling || 'medium'
              }
            });
            const pv = b && b.preview;
            if (pv && pv.ok && pv.results) hours = Number(pv.results.man_hours) || 0;
          } catch (_) { hours = 0; }
        }
        if (hours > 0) hourRows.push({ name: String(p.name), hours });
      }
      log.push('часов досчитано по просчёту: ' + hourRows.length);
    } catch (e) {
      log.push('досчёт не удался: ' + e.message);
    }
  }

  const normCache = new Map();
  for (const r of hourRows) {
    const k = r.name.trim().toLowerCase();
    normCache.set(k, (normCache.get(k) || 0) + r.hours);
  }

  if (normCache.size) {
    const nrm = (s) => String(s || '').toLowerCase().replace(/[^а-яёa-z0-9]+/g, ' ').trim();
    const byNorm = new Map();
    for (const [k, v] of normCache.entries()) byNorm.set(nrm(k), v);
    let matched = 0;
    for (let i = 0; i < workNames.length; i += 1) {
      const w = workNames[i];
      const nm = typeof w === 'object' && w ? w.name : w;
      if (typeof w === 'object' && w && Number(w.manHours) > 0) { matched += 1; continue; }
      const nk = nrm(nm);
      let h = byNorm.get(nk) || 0;
      if (!(h > 0) && nk.length >= 20) {
        for (const k of byNorm.keys()) {
          if (k.slice(0, 30) === nk.slice(0, 30)) { h = byNorm.get(k); break; }
        }
      }
      if (h > 0) { workNames[i] = { name: nm, manHours: h }; matched += 1; }
    }
    log.push('часов подставлено (по имени): ' + matched + ' из ' + workNames.length);

    // Имена почти не совпали (DV называет объект, scope — действие): раздаём по порядку.
    if (matched < workNames.length * 0.5) {
      const hoursList = [...byNorm.values()];
      if (hoursList.length >= workNames.length) {
        for (let i = 0; i < workNames.length; i += 1) {
          const nm = typeof workNames[i] === 'object' ? workNames[i].name : workNames[i];
          workNames[i] = { name: nm, manHours: hoursList[i] };
        }
        log.push('часы распределены по порядку ДВ: ' + workNames.length);
      } else {
        const avg = hoursList.reduce((s, v) => s + v, 0) / hoursList.length;
        for (let i = 0; i < workNames.length; i += 1) {
          const nm = typeof workNames[i] === 'object' ? workNames[i].name : workNames[i];
          workNames[i] = { name: nm, manHours: hoursList[i] != null ? hoursList[i] : avg };
        }
        log.push('часов меньше — остаток по среднему');
      }
    }
  }

  const items = aiDraft.buildItemizedClientItems({ pricing, techPlan, workNames });
  const subtotal = items.reduce((s, i) => s + (Number(i.total) || 0), 0);
  const vat = aiDraft.vatFromBase(subtotal, pricing.vatPct || 22);

  log.push('работ: ' + workNames.length + ' | позиций: ' + items.length);
  log.push('Σ без НДС: ' + Math.round(subtotal) + ' | НДС: ' + Math.round(vat.vat) + ' | с НДС: ' + Math.round(vat.total));

  const INTERNAL = /ФОТ|накладн|непредвиден|пайков|проживан|командировоч|^ИТР|^Мастер|^Слесарь|^Наблюдающ|амортизац|Подготовка на складе|Дни дороги|СИЗ|Расходники|Материалы \/|АВД|установка гидро/i;
  const leaks = items.filter((i) => INTERNAL.test(String(i.name || '')));
  const zero = items.filter((i) => Number(i.total) === 0);
  log.push('ГЕЙТ: утечек ' + leaks.length + ', нулевых ' + zero.length);
  if (leaks.length) leaks.slice(0, 3).forEach((l) => log.push('  утечка: ' + String(l.name).slice(0, 60)));

  items.forEach((i) => log.push('  • ' + String(i.name).slice(0, 58)
    + ' | ' + i.qty + ' ' + i.unit + ' × ' + Math.round(i.price)));

  if (!SAVE) { fs.writeFileSync(OUT, log.join('\n')); await db.end(); return; }
  if (!items.length || subtotal <= 0) {
    log.push('НЕ СОХРАНЕНО: нет позиций');
    fs.writeFileSync(OUT, log.join('\n')); await db.end(); return;
  }

  // Описание работы: короткое, а не весь scope. У 2138 scope — перечень
  // 128 работ через «;», и целиком он превращал первый лист КП в сплошной
  // текст ведомости. Заказчику нужен предмет, перечень — в таблице.
  const scopeRaw = String(pricing.scope || '').trim();
  const workDescription = (() => {
    if (!scopeRaw) return null;
    const first = scopeRaw.split(/;\s*/)[0].trim();
    if (first.length >= 20) return first.slice(0, 300);
    return scopeRaw.slice(0, 300);
  })();

  const tech = {
    crew: (techPlan.crew || []).map((c) => ({ role: c.role || c.role_name, count: Number(c.count) || 0 }))
      .filter((c) => c.role && c.count > 0),
    mtr: (techPlan.mtr || []).map((m) => ({
      name: m.name || m.title, qty: m.qty != null ? m.qty : null, unit: m.unit || null
    })).filter((m) => m.name),
    work_days: Number(techPlan.schedule && techPlan.schedule.work_days) || null,
    shifts_per_day: Number(techPlan.schedule && techPlan.schedule.shift_mode) || null,
    shift_hours: Number(techPlan.schedule && techPlan.schedule.shift_hours) || null,
    trip_count: Number(techPlan.schedule && techPlan.schedule.trip_count) || null,
    man_hours: Number(techPlan.man_hours_total) || null,
    visits: Array.isArray(techPlan.visits) ? techPlan.visits : []
  };

  // ── Срок из просчёта, если техплана нет (дефект 16.11.2026, тендер 1868) ──
  // У 1868 просчёт старого формата: `tech_json` пустой, `asgard_smeta` нет,
  // DV нет — есть только `scope` и `duration_days`. ТКП на 40 млн выходил
  // без блока «Организация работ»: заказчик не видел ни срока, ни бригады.
  //
  // Срок берём из `duration_days` просчёта — это то, что РП сам указал.
  // Бригаду восстанавливаем из описания работы, если там названо число
  // человек и выездов: «3 выезда бригады по 14 к.д.» → 3 заезда.
  // Ничего не выдумываем: чего нет в данных, того не пишем.
  if (!tech.work_days) {
    const dd = Number((review.report_json || {}).duration_days) || 0;
    if (dd > 0) tech.work_days = dd;
  }
  if (!tech.trip_count) {
    const mTrip = scopeRaw.match(/(\d+)\s*(?:выезд|заезд)/i);
    if (mTrip) tech.trip_count = Number(mTrip[1]);
  }
  if (!tech.crew.length) {
    // «бригады по 14 к.д.» — 14 календарных дней, не человек. Ищем явное
    // число людей: «бригада 5 человек», «звено 4 чел».
    const mPeople = scopeRaw.match(/(?:бригад\w*|звен\w*)[^\d]{0,12}(\d{1,2})\s*(?:чел|человек|рабоч)/i);
    if (mPeople) {
      const n = Number(mPeople[1]);
      if (n > 0 && n <= 60) {
        tech.crew = [
          { role: 'Мастер / бригадир', count: 1 },
          { role: 'Слесарь', count: Math.max(1, n - 1) }
        ];
      }
    }
  }

  const itemsVal = JSON.stringify({
    items,
    vat_pct: pricing.vatPct || 22,
    subtotal: vat.base,
    vat_sum: vat.vat,
    total_with_vat: vat.total,
    tech
  });

  const subject = 'ТКП — ' + (t.customer_name || '') + '. ' + (t.tender_title || '').slice(0, 120);

  const ins = await db.query(
    `INSERT INTO tkp (subject, tender_id, link_type, customer_name, customer_inn,
       work_description, items, total_sum, final_sum, validity_days,
       source, status, author_id)
     VALUES ($1,$2,'tender',$3,$4,$5,$6::jsonb,$7,$8,30,'mimir_quick','draft',$9)
     RETURNING id`,
    [subject, T, t.customer_name || null, t.customer_inn || null,
      workDescription, itemsVal, vat.base, vat.total, TO_USER]
  );

  const tkpId = ins.rows[0].id;
  log.push('СОЗДАНО ТКП #' + tkpId + ' (автор ' + TO_USER + ' = Гаджи, роль TO)');

  try {
    const pdfGen = require(APP + '/src/services/pdf-generator');
    const buf = await pdfGen.generateTkpPdf(tkpId, {});
    if (buf && buf.length) {
      const uploadDir = process.env.UPLOAD_DIR || path.join(APP, 'uploads');
      const pdfDir = path.join(uploadDir, 'tkp');
      fs.mkdirSync(pdfDir, { recursive: true });
      const file = 'tkp_' + tkpId + '_' + Date.now() + '.pdf';
      fs.writeFileSync(path.join(pdfDir, file), buf);
      const webPath = '/uploads/tkp/' + file;
      await db.query('UPDATE tkp SET pdf_path=$1 WHERE id=$2', [webPath, tkpId]);
      log.push('PDF: ' + Math.round(buf.length / 1024) + ' КБ → ' + webPath);
    } else {
      log.push('PDF пустой');
    }
  } catch (e) {
    log.push('PDF ОШИБКА: ' + e.message);
  }

  fs.writeFileSync(OUT, log.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
