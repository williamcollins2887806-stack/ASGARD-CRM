#!/usr/bin/env node
/**
 * #2189 МНКТ — усиление бригады по указанию РП:
 *   5 слесарей + 1 мастер в смену, 1 ИТР (1 смена).
 * Режим 2×12. Часы ДВ (1235) сохраняем — срок из MH.
 * Проезд D2 пересчитать на новый штат × 2 × заезды × 17000.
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

const TID = 2189;
const REVIEW_ID = 251;
const SHIFTS = 2;
const SHIFT_HOURS = 12;
const WORKERS = 5;
const MASTERS = 1;
const ITR = 1;
const PEOPLE = WORKERS + MASTERS; // продуктивных в смену
const HEADCOUNT = WORKERS + MASTERS + ITR; // физ. людей на объекте
const TICKET = 17000;
const CH_PER_DAY = PEOPLE * SHIFTS * SHIFT_HOURS; // 5+1 × 2 × 12 = 144

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
function findRow(rows, code) {
  return (rows || []).find((r) => r && String(r.code || '').toUpperCase() === String(code).toUpperCase());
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

  const rev = (await c.query(`SELECT * FROM tender_rp_reviews WHERE id=$1`, [REVIEW_ID])).rows[0];
  if (!rev || Number(rev.tender_id) !== TID) throw new Error('review mismatch');

  const rj = typeof rev.report_json === 'string' ? JSON.parse(rev.report_json) : (rev.report_json || {});
  const est0 = rj.asgard_smeta;
  if (!est0) throw new Error('no asgard_smeta');

  const before = {
    work_days: est0.params && est0.params.work_days,
    man_hours: est0.params && est0.params.man_hours,
    workers: est0.params && est0.params.workers_per_shift,
    masters: est0.params && est0.params.masters_per_shift,
    price: est0.totals && est0.totals.price_no_vat,
    cost: est0.totals && est0.totals.cost,
    d2: (() => {
      const r = findRow(est0.rows, 'D2');
      return r ? { qty: r.qty, price: r.price, sum: r.sum } : null;
    })(),
    c2: (() => {
      const r = findRow(est0.rows, 'C2');
      return r ? { qty: r.qty, price: r.price, sum: r.sum } : null;
    })()
  };

  const MAN_HOURS = num(est0.params && est0.params.man_hours) || 1235;
  const WORK_DAYS = Math.max(1, Math.ceil(MAN_HOURS / CH_PER_DAY));
  const trips = num(est0.params && est0.params.trip_count, 8) || 8;

  const est = JSON.parse(JSON.stringify(est0));
  est.params = est.params || {};
  est.params.work_days = WORK_DAYS;
  est.params.shifts_per_day = SHIFTS;
  est.params.shift_hours = SHIFT_HOURS;
  est.params.man_hours = MAN_HOURS;
  est.params.workers_per_shift = WORKERS;
  est.params.masters_per_shift = MASTERS;
  est.params.trip_count = trips;
  est.params.calc_formula_version = 2;
  est.calc_formula_version = 2;
  est.work_days_source = 'manual_rp';

  est.crew = [
    { code: 'worker', role_code: 'worker', role: 'Слесарь', count: WORKERS, unit: 'чел·смен', source: 'staff' },
    { code: 'master', role_code: 'master', role: 'Мастер / бригадир', count: MASTERS, unit: 'чел·смен', source: 'staff' },
    {
      code: 'itr', role_code: 'itr', role: 'ИТР (РП)', count: ITR, unit: 'чел·смен',
      source: 'staff', shifts_locked: true, shifts_per_day: 1
    }
  ];

  est.schedule = Object.assign({}, est.schedule || {}, {
    work_days: WORK_DAYS,
    shift_mode: String(SHIFTS),
    shift_hours: SHIFT_HOURS,
    trip_count: trips
  });

  // ДВ: пересчитать дни позиций под новую бригаду
  const dv = Array.isArray(rj.dv_positions) ? JSON.parse(JSON.stringify(rj.dv_positions)) : [];
  for (const p of dv) {
    if (num(p.mh) > 0) {
      p.days = round2(num(p.mh) / CH_PER_DAY);
      p.crew_size = PEOPLE;
      p.crew_days = round2(p.days * PEOPLE);
    }
  }

  // D2: люди × туда-обратно × заезды × билет
  const d2Qty = HEADCOUNT * 2 * trips;
  const d2 = findRow(est.rows, 'D2');
  if (d2) {
    d2.qty = d2Qty;
    d2.price = TICKET;
    d2.sum = d2Qty * TICKET;
    d2.override = true;
    d2.note = HEADCOUNT + ' чел × 2 × ' + trips + ' заезд(а) × ' + TICKET
      + ' ₽ (5 слесарей + мастер + ИТР)';
  }

  // B1 СИЗ — по физ. людям (на всякий: 7 → HEADCOUNT, если было меньше)
  const b1 = findRow(est.rows, 'B1');
  if (b1 && num(b1.qty) < HEADCOUNT) {
    b1.qty = HEADCOUNT;
    b1.sum = HEADCOUNT * num(b1.price, 15000);
    b1.override = true;
  }

  const e1Before = findRow(est.rows, 'E1');

  const eqRes = await c.query(
    `SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value
     FROM equipment WHERE is_active IS NOT FALSE`
  );
  const equipmentCatalog = eqRes.rows.map((e) => ({
    id: e.id,
    name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));

  const tech = Object.assign({}, rj.tech_json || {});
  tech.crew = est.crew;
  tech.mtr = est.mtr;
  tech.schedule = est.schedule;
  tech.man_hours_total = MAN_HOURS;

  function lockDays(out) {
    out.params.work_days = WORK_DAYS;
    out.params.shifts_per_day = SHIFTS;
    out.params.shift_hours = SHIFT_HOURS;
    out.params.man_hours = MAN_HOURS;
    out.params.workers_per_shift = WORKERS;
    out.params.masters_per_shift = MASTERS;
    out.work_days_source = 'manual_rp';
    if (out.schedule) {
      out.schedule.work_days = WORK_DAYS;
      out.schedule.shift_mode = String(SHIFTS);
      out.schedule.shift_hours = SHIFT_HOURS;
    }
    if (out.totals) {
      out.totals.work_days = WORK_DAYS;
      out.totals.man_hours = MAN_HOURS;
    }
    // D2 снова, если recalc сбросил
    const d2o = findRow(out.rows, 'D2');
    if (d2o) {
      d2o.qty = d2Qty;
      d2o.price = TICKET;
      d2o.sum = d2Qty * TICKET;
      d2o.override = true;
      d2o.note = HEADCOUNT + ' чел × 2 × ' + trips + ' заезд(а) × ' + TICKET
        + ' ₽ (5 слесарей + мастер + ИТР)';
    }
    if (e1Before && Number(e1Before.sum) > 0) {
      const e1 = findRow(out.rows, 'E1');
      if (e1) {
        e1.price = e1Before.price;
        e1.qty = e1Before.qty;
        e1.sum = e1Before.sum;
        e1.override = true;
        e1.name = e1Before.name || e1.name;
      }
    }
    return out;
  }

  let out = smeta.recalcAsgardSmeta(Object.assign({}, est, { equipmentCatalog }));
  out = lockDays(out);
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
  out = lockDays(out);
  // финальный recalc чтобы суммы A/C подтянулись к зафиксированным дням
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
  out = lockDays(out);

  const price = round2(out.totals && out.totals.price_no_vat);
  if (!(price > 0)) throw new Error('empty price');

  rj.asgard_smeta = out;
  rj.dv_positions = dv;
  rj.tech_json = tech;
  if (rj.analysis_crew) rj.analysis_crew = tech.crew;

  await c.query(
    `UPDATE tender_rp_reviews SET report_json=$1::jsonb, work_price=$2, updated_at=NOW() WHERE id=$3`,
    [JSON.stringify(rj), price, REVIEW_ID]
  );
  try {
    await c.query(`UPDATE tender_rp_reviews SET work_price_ex_vat=$1 WHERE id=$2`, [price, REVIEW_ID]);
  } catch (_) {}

  const pick = (code) => {
    const r = findRow(out.rows, code);
    return r ? { qty: r.qty, price: r.price, sum: r.sum, note: r.note } : null;
  };

  const result = {
    ok: true,
    before,
    after: {
      work_days: out.params.work_days,
      man_hours: out.params.man_hours,
      workers: WORKERS,
      masters: MASTERS,
      itr: ITR,
      shifts: SHIFTS,
      headcount: HEADCOUNT,
      price: out.totals.price_no_vat,
      price_vat: out.totals.price_with_vat,
      cost: out.totals.cost,
      margin_pct: out.totals.margin_pct,
      A1: pick('A1'),
      A2: pick('A2'),
      A3: pick('A3'),
      C1: pick('C1'),
      C2: pick('C2'),
      D2: pick('D2'),
      E1: pick('E1'),
      B1: pick('B1')
    },
    formula: { MAN_HOURS, WORK_DAYS, CH_PER_DAY, d2Qty }
  };
  fs.writeFileSync('/tmp/recalc_2189_crew.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await c.end();
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
