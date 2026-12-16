#!/usr/bin/env node
/**
 * #2189 МНКТ — бригада 5+1+ИТР, срок НЕ сжимать: 18 раб. дн. как после
 * пересчёта норм (до усиления штата).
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
const WORK_DAYS = 18;
const SHIFTS = 2;
const SHIFT_HOURS = 12;
const WORKERS = 5;
const MASTERS = 1;
const ITR = 1;
const PEOPLE = WORKERS + MASTERS;
const PHYSICAL = WORKERS * SHIFTS + MASTERS * SHIFTS + ITR; // 13
const MAN_HOURS = 1235; // нормы ДВ — не трогаем
const TICKET = 17000;
const TRIPS = 8;
const D2_QTY = PHYSICAL * 2 * TRIPS;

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
    workers: est0.params && est0.params.workers_per_shift,
    price: est0.totals && est0.totals.price_no_vat,
    cost: est0.totals && est0.totals.cost
  };

  const est = JSON.parse(JSON.stringify(est0));
  est.params = Object.assign({}, est.params || {}, {
    work_days: WORK_DAYS,
    shifts_per_day: SHIFTS,
    shift_hours: SHIFT_HOURS,
    man_hours: MAN_HOURS,
    workers_per_shift: WORKERS,
    masters_per_shift: MASTERS,
    trip_count: TRIPS,
    calc_formula_version: 2
  });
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
    trip_count: TRIPS
  });

  const dv = Array.isArray(rj.dv_positions) ? JSON.parse(JSON.stringify(rj.dv_positions)) : [];
  const chPerDay = PEOPLE * SHIFTS * SHIFT_HOURS;
  for (const p of dv) {
    if (num(p.mh) > 0) {
      // дни позиции — доля от зафиксированных 18, не сжатие
      p.days = round2(WORK_DAYS * (num(p.mh) / MAN_HOURS));
      p.crew_size = PEOPLE;
      p.crew_days = round2(p.days * PEOPLE);
    }
  }

  const e1Before = findRow(est.rows, 'E1');
  const d2 = findRow(est.rows, 'D2');
  if (d2) {
    d2.qty = D2_QTY;
    d2.price = TICKET;
    d2.sum = D2_QTY * TICKET;
    d2.override = true;
    d2.note = PHYSICAL + ' чел (2 смены × 5 слесарей + 2 мастера + ИТР) × 2 × '
      + TRIPS + ' заезд(а) × ' + TICKET + ' ₽';
  }

  const eqRes = await c.query(
    `SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value
     FROM equipment WHERE is_active IS NOT FALSE`
  );
  const equipmentCatalog = eqRes.rows.map((e) => ({
    id: e.id, name: e.name,
    purchase_price: Number(e.purchase_price) || 0,
    useful_life_months: Number(e.useful_life_months) || 0,
    salvage_value: Number(e.salvage_value) || 0,
    book_value: Number(e.book_value) || 0
  }));

  function lock(out) {
    out.params.work_days = WORK_DAYS;
    out.params.shifts_per_day = SHIFTS;
    out.params.shift_hours = SHIFT_HOURS;
    out.params.man_hours = MAN_HOURS;
    out.params.workers_per_shift = WORKERS;
    out.params.masters_per_shift = MASTERS;
    out.params.trip_count = TRIPS;
    out.calc_formula_version = 2;
    out.params.calc_formula_version = 2;
    out.work_days_source = 'manual_rp';
    if (out.schedule) {
      out.schedule.work_days = WORK_DAYS;
      out.schedule.shift_mode = String(SHIFTS);
      out.schedule.shift_hours = SHIFT_HOURS;
      out.schedule.trip_count = TRIPS;
    }
    if (out.totals) {
      out.totals.work_days = WORK_DAYS;
      out.totals.man_hours = MAN_HOURS;
    }
    const d2o = findRow(out.rows, 'D2');
    if (d2o) {
      d2o.qty = D2_QTY;
      d2o.price = TICKET;
      d2o.sum = D2_QTY * TICKET;
      d2o.override = true;
      d2o.note = PHYSICAL + ' чел (2 смены × 5 слесарей + 2 мастера + ИТР) × 2 × '
        + TRIPS + ' заезд(а) × ' + TICKET + ' ₽';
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
  out = lock(out);
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
  out = lock(out);
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
  out = lock(out);

  const price = round2(out.totals && out.totals.price_no_vat);
  if (!(price > 0)) throw new Error('empty price');

  const tech = Object.assign({}, rj.tech_json || {});
  tech.crew = est.crew;
  tech.mtr = est.mtr;
  tech.schedule = est.schedule;
  tech.man_hours_total = MAN_HOURS;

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
    return r ? { qty: r.qty, price: r.price, sum: r.sum } : null;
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
      physical: PHYSICAL,
      shifts: SHIFTS,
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
    note: 'срок зафиксирован 18 дн., бригада 5+1+ИТР, 2 смены'
  };
  fs.writeFileSync('/tmp/recalc_2189_keep_days.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await c.end();
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
