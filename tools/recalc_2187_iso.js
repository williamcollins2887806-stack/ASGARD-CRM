#!/usr/bin/env node
/**
 * Пересчёт #2187 ИСО Красноярск (просчёт ~1375):
 * — срок 35 раб. дн., 1 смена (лимита на работы нет — docs_deadline не в счёт)
 * — бригада как была: 2 слесаря + мастер + ИТР
 * — МТР: Байкал УНГ со склада (ТЕХ-26-0119, 150 л/мин, 30 МПа ≈ 300 бар)
 * — часы = (2+1)×1×12×35 = 1260, разнос по ДВ пропорционально старым весам
 */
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
const smeta = require(path.join(ROOT, 'src/services/asgard-smeta'));

const TID = 2187;
const REVIEW_ID = 253;
const AUTHOR_ID = 3474;
const WORK_DAYS = 35;
const SHIFTS = 1;
const SHIFT_HOURS = 12;
const WORKERS = 2;
const MASTERS = 1;
const MAN_HOURS = (WORKERS + MASTERS) * SHIFTS * SHIFT_HOURS * WORK_DAYS; // 1260

const BAIKAL = {
  id: 2617,
  inventory_number: 'ТЕХ-26-0119',
  name: 'Установка насосная гидроочистная БАЙКАЛ УНГ 150-3 (150 л/мин, 30 МПа / ~300 бар)'
};

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }

function stripMarkupLock(est) {
  if (!est.params) est.params = {};
  // оставляем текущую ступень/выбор — у #2187 markup=2 уже стоит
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

  const rev = (await c.query(
    `SELECT * FROM tender_rp_reviews WHERE id=$1`, [REVIEW_ID]
  )).rows[0];
  if (!rev || Number(rev.tender_id) !== TID) throw new Error('review mismatch');

  const rj = typeof rev.report_json === 'string' ? JSON.parse(rev.report_json) : (rev.report_json || {});
  const est0 = rj.asgard_smeta;
  if (!est0) throw new Error('no asgard_smeta');

  const before = {
    work_days: est0.params && est0.params.work_days,
    man_hours: est0.params && est0.params.man_hours,
    shifts: est0.params && est0.params.shifts_per_day,
    price: est0.totals && est0.totals.price_no_vat,
    cost: est0.totals && est0.totals.cost,
    mtr: (est0.mtr || []).map((m) => m.name)
  };

  // ── params / schedule ──────────────────────────────────────────────────
  const est = JSON.parse(JSON.stringify(est0));
  est.params = est.params || {};
  est.params.work_days = WORK_DAYS;
  est.params.shifts_per_day = SHIFTS;
  est.params.shift_hours = SHIFT_HOURS;
  est.params.man_hours = MAN_HOURS;
  est.params.workers_per_shift = WORKERS;
  est.params.masters_per_shift = MASTERS;
  est.params.trip_count = num(est.params.trip_count, 1) || 1;
  // v2: срок из params НЕ перезаписывается из MH (иначе 1260 ч → ~69 сут)
  est.params.calc_formula_version = 2;
  est.calc_formula_version = 2;
  est.work_days_source = 'manual_rp';

  est.schedule = Object.assign({}, est.schedule || {}, {
    work_days: WORK_DAYS,
    shift_mode: String(SHIFTS),
    shift_hours: SHIFT_HOURS,
    trip_count: est.params.trip_count
  });

  // ── бригада без изменений ──────────────────────────────────────────────
  if (!Array.isArray(est.crew) || !est.crew.length) {
    est.crew = [
      { code: 'worker', role_code: 'worker', role: 'Слесарь', count: WORKERS, unit: 'чел·смен', source: 'staff' },
      { code: 'master', role_code: 'master', role: 'Мастер / бригадир', count: MASTERS, unit: 'чел·смен', source: 'staff' },
      { code: 'itr', role_code: 'itr', role: 'ИТР (РП)', count: 1, unit: 'чел·смен', source: 'staff', shifts_locked: true, shifts_per_day: 1 }
    ];
  }

  // ── МТР: Байкал со склада ──────────────────────────────────────────────
  const mtr = Array.isArray(est.mtr) ? est.mtr.slice() : [];
  let hydroIdx = mtr.findIndex((m) => /гидродинамич|авд|унг|байкал|установк/i.test(String(m.name || '')));
  const baikalRow = {
    qty: 1,
    code: hydroIdx >= 0 ? (mtr[hydroIdx].code || 'mtr_baikal') : 'mtr_baikal',
    name: BAIKAL.name,
    note: 'Со склада. 350 бар заявлен РП; паспорт установки 30 МПа (≈300 бар), 150 л/мин.',
    unit: 'компл',
    price: 0,
    source: 'warehouse',
    purpose: 'Гидродинамическая промывка растворопроводов',
    sharePct: 1,
    equipment_id: BAIKAL.id,
    is_equipment: true,
    price_confirmed: true,
    inventory_number: BAIKAL.inventory_number
  };
  if (hydroIdx >= 0) mtr[hydroIdx] = Object.assign({}, mtr[hydroIdx], baikalRow);
  else mtr.unshift(baikalRow);
  est.mtr = mtr;

  // ── ДВ: разнести 1260 чел·ч пропорционально старым mh ──────────────────
  const dv = Array.isArray(rj.dv_positions) ? JSON.parse(JSON.stringify(rj.dv_positions)) : [];
  const oldSum = dv.reduce((s, p) => s + (num(p.mh) > 0 ? num(p.mh) : 0), 0) || 1;
  let allocated = 0;
  const withMh = dv.map((p, i) => ({ i, mh: num(p.mh) > 0 ? num(p.mh) : 0 }));
  withMh.forEach((x, idx) => {
    const p = dv[x.i];
    if (!(x.mh > 0)) return;
    const isLast = idx === withMh.filter((y) => y.mh > 0).length - 1;
    // find last with mh
  });
  const positive = withMh.filter((x) => x.mh > 0);
  positive.forEach((x, idx) => {
    const p = dv[x.i];
    const share = x.mh / oldSum;
    let mh;
    if (idx === positive.length - 1) mh = round2(MAN_HOURS - allocated);
    else mh = round2(MAN_HOURS * share);
    allocated = round2(allocated + mh);
    p.mh_was = p.mh;
    p.mh = mh;
    p.man_hours = mh;
    // дни позиции при 1 смене × 3 чел × 12 ч
    const people = WORKERS + MASTERS;
    p.days = round2(mh / (people * SHIFTS * SHIFT_HOURS));
    p.crew_size = people;
    p.crew_days = round2(p.days * people);
  });

  // tech_json sync
  const tech = Object.assign({}, rj.tech_json || {});
  tech.crew = est.crew;
  tech.mtr = est.mtr;
  tech.schedule = est.schedule;
  tech.man_hours_total = MAN_HOURS;

  // equipment catalog for depreciation share
  const eqRes = await c.query(
    `SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value
     FROM equipment WHERE id=$1 OR is_active IS NOT FALSE`,
    [BAIKAL.id]
  );
  const equipmentCatalog = eqRes.rows.map((e) => ({
    id: e.id,
    name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));

  // recalc
  let out = smeta.recalcAsgardSmeta(Object.assign({}, est, { equipmentCatalog }));
  // зафиксировать дни после recalc (v1 может трогать)
  out.params.work_days = WORK_DAYS;
  out.params.shifts_per_day = SHIFTS;
  out.params.shift_hours = SHIFT_HOURS;
  out.params.man_hours = MAN_HOURS;
  out.schedule = Object.assign({}, out.schedule || {}, est.schedule);
  out.work_days_source = 'manual_rp';
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
  // ещё раз зафиксировать — recalc по MH не должен сбросить ручной срок
  out.params.work_days = WORK_DAYS;
  out.params.shifts_per_day = SHIFTS;
  out.params.man_hours = MAN_HOURS;
  if (out.schedule) {
    out.schedule.work_days = WORK_DAYS;
    out.schedule.shift_mode = String(SHIFTS);
  }
  if (out.totals) {
    out.totals.work_days = WORK_DAYS;
    out.totals.man_hours = MAN_HOURS;
  }

  const price = round2(out.totals && out.totals.price_no_vat);
  if (!(price > 0)) throw new Error('empty price after recalc');

  rj.asgard_smeta = out;
  rj.dv_positions = dv;
  rj.tech_json = tech;
  // analysis_crew зеркало
  if (rj.analysis_crew) rj.analysis_crew = tech.crew;

  await c.query(
    `UPDATE tender_rp_reviews SET
       report_json = $1::jsonb,
       work_price = $2,
       updated_at = NOW()
     WHERE id = $3`,
    [JSON.stringify(rj), price, REVIEW_ID]
  );

  // колонка work_price_ex_vat если есть
  try {
    await c.query(
      `UPDATE tender_rp_reviews SET work_price_ex_vat = $1 WHERE id = $2`,
      [price, REVIEW_ID]
    );
  } catch (_) {}

  const after = {
    work_days: out.params.work_days,
    man_hours: out.params.man_hours,
    shifts: out.params.shifts_per_day,
    price: out.totals.price_no_vat,
    price_vat: out.totals.price_with_vat,
    cost: out.totals.cost,
    margin_pct: out.totals.margin_pct,
    mtr: (out.mtr || []).map((m) => ({
      name: m.name, source: m.source, inv: m.inventory_number, eq: m.equipment_id
    })),
    dv_mh: dv.map((p) => ({ name: String(p.name).slice(0, 60), mh: p.mh, days: p.days, vol: p.volume, unit: p.unit })),
    person_shifts: out.totals.person_shifts,
    crew_headcount: out.totals.crew_headcount
  };

  const result = { ok: true, before, after, MAN_HOURS, WORK_DAYS, SHIFTS };
  fs.writeFileSync('/tmp/recalc_2187_result.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await c.end();
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
