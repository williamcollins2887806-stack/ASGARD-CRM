#!/usr/bin/env node
/**
 * Пересчёт #2189 МНКТ (просчёт ~1377 / review 251):
 * Дефект: мойка/зачистка 2000 м³ сидела на норме насоса 0.13 (260 чел·ч),
 * хотя канон vessels.clean = 0.4 чел·ч/м³ → 800 чел·ч (mh_was).
 * Откачка НГВЖ 1500 м³ × 0.13 = 195 — оставляем (шлам/НГВЖ, не вода).
 * Монтаж вентиляции 12 компл и дегазация 12 апп. — ставим оценку часов
 * (иначе 0 в ДВ и «бесплатные» сутки).
 *
 * Режим как в карточке: 2 смены × 12 ч, бригада 2+1+ИТР, 8 заездов.
 * Срок из MH, formula v2.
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
const WORKERS = 2;
const MASTERS = 1;
const PEOPLE = WORKERS + MASTERS; // 3 продуктивных
const CH_PER_DAY = PEOPLE * SHIFTS * SHIFT_HOURS; // 72

// Нормы / оценки
const PUMP_RATE = 0.13;       // чел·ч/м³ — откачка НГВЖ
const CLEAN_RATE = 0.4;       // чел·ч/м³ — мойка/зачистка до металла
const MOUNT_MH_EACH = 8;      // чел·ч на комплект вентиляции/освещения
const DEGAS_MH_EACH = 12;     // чел·ч на аппарат (смена × 1 чел или доля бригады)

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }
function txt(v) { return String(v == null ? '' : v).trim(); }

function patchDv(dv) {
  const out = [];
  for (const raw of dv || []) {
    const p = JSON.parse(JSON.stringify(raw));
    const name = txt(p.name);
    const vol = num(p.volume != null ? p.volume : p.qty);
    const unit = txt(p.unit);

    if (/откач/i.test(name) && /м\s*[3³]|м3/i.test(unit)) {
      const mh = round2(vol * PUMP_RATE);
      p.mh_was = p.mh;
      p.mh = mh;
      p.man_hours = mh;
      p.norm_code = 'gesn_46_8_101_1_pump';
      p.norm_source = 'ГЭСН 46-08-101-01 · 0.13 чел·ч/м³ (откачка НГВЖ/шлама)';
      p.method_code = 'pump';
      p.method_name = 'Откачка насосом';
    } else if (/(мойк|зачист)/i.test(name) && /м\s*[3³]|м3/i.test(unit)) {
      const mh = round2(vol * CLEAN_RATE);
      p.mh_was = p.mh;
      p.mh = mh;
      p.man_hours = mh;
      p.norm_code = 'vessels_clean_0_4';
      p.norm_source = 'vessels.clean · 0.4 чел·ч/м³ (зачистка ёмкости до металла)';
      p.method_code = 'clean';
      p.method_name = 'Мойка и зачистка ёмкости';
    } else if (/монтаж.*вентил|освещен/i.test(name)) {
      const mh = round2(vol * MOUNT_MH_EACH);
      p.mh_was = p.mh != null ? p.mh : 0;
      p.mh = mh;
      p.man_hours = mh;
      p.norm_code = 'mount_vent_est';
      p.norm_source = 'оценка РП: ' + MOUNT_MH_EACH + ' чел·ч/компл монтажа вентиляции/освещения';
      p.method_code = 'mount';
      p.method_name = 'Монтаж временных линий';
    } else if (/дегаз/i.test(name)) {
      const mh = round2(vol * DEGAS_MH_EACH);
      p.mh_was = p.mh != null ? p.mh : 0;
      p.mh = mh;
      p.man_hours = mh;
      p.norm_code = 'degas_est';
      p.norm_source = 'оценка РП: ' + DEGAS_MH_EACH + ' чел·ч/аппарат дегазации под огневые';
      p.method_code = 'degas';
      p.method_name = 'Дегазация';
    } else if (/утилиз|шлам/i.test(name)) {
      // трудозатраты в утилизации не считаем — деньги в E1
      p.mh = 0;
      p.man_hours = 0;
    }

    if (num(p.mh) > 0) {
      p.days = round2(num(p.mh) / CH_PER_DAY);
      p.crew_size = PEOPLE;
      p.crew_days = round2(p.days * PEOPLE);
    }
    out.push(p);
  }
  return out;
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
    dv_mh: (rj.dv_positions || []).map((p) => ({
      name: String(p.name || '').slice(0, 50), mh: p.mh, norm: p.norm_code
    }))
  };

  const dv = patchDv(rj.dv_positions || []);
  const MAN_HOURS = round2(dv.reduce((s, p) => s + (num(p.mh) > 0 ? num(p.mh) : 0), 0));
  // ceil до целых суток с запасом на стыки между резервуарами
  const WORK_DAYS = Math.max(1, Math.ceil(MAN_HOURS / CH_PER_DAY));

  const est = JSON.parse(JSON.stringify(est0));
  est.params = est.params || {};
  est.params.work_days = WORK_DAYS;
  est.params.shifts_per_day = SHIFTS;
  est.params.shift_hours = SHIFT_HOURS;
  est.params.man_hours = MAN_HOURS;
  est.params.workers_per_shift = WORKERS;
  est.params.masters_per_shift = MASTERS;
  est.params.trip_count = num(est.params.trip_count, 8) || 8;
  est.params.calc_formula_version = 2;
  est.calc_formula_version = 2;
  est.work_days_source = 'manual_rp';

  est.schedule = Object.assign({}, est.schedule || {}, {
    work_days: WORK_DAYS,
    shift_mode: String(SHIFTS),
    shift_hours: SHIFT_HOURS,
    trip_count: est.params.trip_count
  });

  if (!Array.isArray(est.crew) || !est.crew.length) {
    est.crew = [
      { code: 'worker', role_code: 'worker', role: 'Слесарь', count: WORKERS, unit: 'чел·смен', source: 'staff' },
      { code: 'master', role_code: 'master', role: 'Мастер / бригадир', count: MASTERS, unit: 'чел·смен', source: 'staff' },
      { code: 'itr', role_code: 'itr', role: 'ИТР (РП)', count: 1, unit: 'чел·смен', source: 'staff', shifts_locked: true, shifts_per_day: 1 }
    ];
  }

  const tech = Object.assign({}, rj.tech_json || {});
  tech.crew = est.crew;
  tech.mtr = est.mtr;
  tech.schedule = est.schedule;
  tech.man_hours_total = MAN_HOURS;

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

  // сохранить override утилизации E1 (864000) если есть
  const e1Before = (est.rows || []).find((r) => r && String(r.code).toUpperCase() === 'E1');

  let out = smeta.recalcAsgardSmeta(Object.assign({}, est, { equipmentCatalog }));
  out.params.work_days = WORK_DAYS;
  out.params.shifts_per_day = SHIFTS;
  out.params.shift_hours = SHIFT_HOURS;
  out.params.man_hours = MAN_HOURS;
  out.schedule = Object.assign({}, out.schedule || {}, est.schedule);
  out.work_days_source = 'manual_rp';

  // вернуть E1 если recalc сбросил
  if (e1Before && Number(e1Before.sum) > 0) {
    const rows = Array.isArray(out.rows) ? out.rows : [];
    const e1 = rows.find((r) => r && String(r.code).toUpperCase() === 'E1');
    if (e1) {
      e1.price = e1Before.price;
      e1.qty = e1Before.qty;
      e1.sum = e1Before.sum;
      e1.override = true;
      e1.name = e1Before.name || e1.name;
    }
  }

  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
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

  // повторно закрепить E1 после второго recalc
  if (e1Before && Number(e1Before.sum) > 0) {
    const rows = Array.isArray(out.rows) ? out.rows : [];
    const e1 = rows.find((r) => r && String(r.code).toUpperCase() === 'E1');
    if (e1 && !(Number(e1.sum) > 0)) {
      e1.price = e1Before.price;
      e1.qty = e1Before.qty;
      e1.sum = e1Before.sum;
      e1.override = true;
      out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipmentCatalog }));
      out.params.work_days = WORK_DAYS;
      out.params.man_hours = MAN_HOURS;
      if (out.totals) {
        out.totals.work_days = WORK_DAYS;
        out.totals.man_hours = MAN_HOURS;
      }
    }
  }

  const price = round2(out.totals && out.totals.price_no_vat);
  if (!(price > 0)) throw new Error('empty price after recalc');

  rj.asgard_smeta = out;
  rj.dv_positions = dv;
  rj.tech_json = tech;
  if (rj.analysis_crew) rj.analysis_crew = tech.crew;

  await c.query(
    `UPDATE tender_rp_reviews SET
       report_json = $1::jsonb,
       work_price = $2,
       updated_at = NOW()
     WHERE id = $3`,
    [JSON.stringify(rj), price, REVIEW_ID]
  );
  try {
    await c.query(
      `UPDATE tender_rp_reviews SET work_price_ex_vat = $1 WHERE id = $2`,
      [price, REVIEW_ID]
    );
  } catch (_) {}

  const e1After = (out.rows || []).find((r) => r && String(r.code).toUpperCase() === 'E1');
  const result = {
    ok: true,
    before,
    after: {
      work_days: out.params.work_days,
      man_hours: out.params.man_hours,
      shifts: out.params.shifts_per_day,
      price: out.totals.price_no_vat,
      price_vat: out.totals.price_with_vat,
      cost: out.totals.cost,
      margin_pct: out.totals.margin_pct,
      e1: e1After ? { name: e1After.name, sum: e1After.sum } : null,
      dv_mh: dv.map((p) => ({
        name: String(p.name).slice(0, 60),
        vol: p.volume != null ? p.volume : p.qty,
        unit: p.unit,
        mh: p.mh,
        days: p.days,
        norm: p.norm_code
      }))
    },
    formula: { MAN_HOURS, WORK_DAYS, CH_PER_DAY, PUMP_RATE, CLEAN_RATE, MOUNT_MH_EACH, DEGAS_MH_EACH }
  };
  fs.writeFileSync('/tmp/recalc_2189_result.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await c.end();
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
