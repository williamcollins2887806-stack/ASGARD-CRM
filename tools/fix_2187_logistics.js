#!/usr/bin/env node
/**
 * #2187 ИСО Красноярск — донастройка логистики/проживания/амортизации Байкала.
 *
 * Находки аудита:
 *  - D2 билет 17 000 ₽ — «Азот-калибровка», до Красноярска мало
 *  - D1 доставка 45 000 ₽ — Байкал УНГ фурой далеко не увезёшь
 *  - B4 амортизация 4 706 ₽ — у карточки 2617 пустой purchase_price, только book_value 3.85 млн
 *  - C2 проживание без ИТР (формула crew×смены, ИТР не входит) + ставка 1250 маловата
 *  - B5 расходники залипли на 192 чел·смен от старой калибровки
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
const BAIKAL_ID = 2617;

// Красноярск: авиа эконом МСК↔КЯА факт ~28–40к one-way → берём 38к с запасом
const TICKET_ONE_WAY = 38000;
// Доставка оборудования до Красноярска — минимум 200 тыс. (РП 23.11.2026)
const FREIGHT_ROUND = 200000;
// Проживание в Красноярске
const LODGING_RATE = 2000;
const ROAD_DAYS = 3; // буфер на стыковки/ожидание рейса

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (d == null ? 0 : d);
}
function round2(v) { return Math.round((Number(v) || 0) * 100) / 100; }

function findLine(rows, code) {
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
  const rj = typeof rev.report_json === 'string' ? JSON.parse(rev.report_json) : rev.report_json;
  const est0 = rj.asgard_smeta;
  if (!est0) throw new Error('no smeta');

  const before = {
    price: est0.totals && est0.totals.price_no_vat,
    cost: est0.totals && est0.totals.cost,
    travel: est0.totals && est0.totals.travel,
    transport: est0.totals && est0.totals.transport,
    equipment: est0.totals && est0.totals.equipment,
    current: est0.totals && est0.totals.current,
    D2: (() => { const r = findLine(est0.rows, 'D2'); return r && { price: r.price, qty: r.qty, sum: r.sum }; })(),
    D1: (() => { const r = findLine(est0.rows, 'D1'); return r && { price: r.price, qty: r.qty, sum: r.sum }; })(),
    B4: (() => { const r = findLine(est0.rows, 'B4'); return r && { name: r.name, price: r.price, sum: r.sum }; })(),
    C2: (() => { const r = findLine(est0.rows, 'C2'); return r && { price: r.price, qty: r.qty, sum: r.sum }; })(),
    B5: (() => { const r = findLine(est0.rows, 'B5'); return r && { price: r.price, qty: r.qty, sum: r.sum }; })()
  };

  const est = JSON.parse(JSON.stringify(est0));
  const p = est.params || {};
  p.road_days = ROAD_DAYS;
  p.lodging = LODGING_RATE;
  // срок/смены уже выставлены прошлым пересчётом
  p.work_days = num(p.work_days, 35);
  p.shifts_per_day = num(p.shifts_per_day, 1);
  p.shift_hours = num(p.shift_hours, 12);
  p.trip_count = num(p.trip_count, 1) || 1;
  p.man_hours = num(p.man_hours, 1260);
  p.calc_formula_version = 2;
  est.calc_formula_version = 2;
  est.params = p;
  if (est.schedule) {
    est.schedule.work_days = p.work_days;
    est.schedule.shift_mode = String(p.shifts_per_day);
  }

  // Байкал в МТР — убедиться что warehouse + equipment_id
  const mtr = Array.isArray(est.mtr) ? est.mtr : [];
  let baikal = mtr.find((m) => /байкал|унг/i.test(String(m.name || '')) || Number(m.equipment_id) === BAIKAL_ID);
  if (!baikal) {
    baikal = mtr.find((m) => /гидродинам|авд|установк/i.test(String(m.name || '')) && m.source === 'warehouse');
  }
  if (baikal) {
    baikal.equipment_id = BAIKAL_ID;
    baikal.source = 'warehouse';
    baikal.is_equipment = true;
    baikal.inventory_number = baikal.inventory_number || 'ТЕХ-26-0119';
    if (!/байкал/i.test(String(baikal.name || ''))) {
      baikal.name = 'Установка насосная гидроочистная БАЙКАЛ УНГ 150-3 (150 л/мин, 30 МПа)';
    }
  }
  est.mtr = mtr;

  // equipment catalog: подставить purchase_price из book_value если пусто
  const eqRes = await c.query(
    `SELECT id, name, purchase_price, useful_life_months, salvage_value, book_value
     FROM equipment WHERE id=$1 OR is_active IS NOT FALSE`,
    [BAIKAL_ID]
  );
  const equipmentCatalog = eqRes.rows.map((e) => {
    let purchase = Number(e.purchase_price) || 0;
    const book = Number(e.book_value) || 0;
    if (!(purchase > 0) && book > 0) purchase = book;
    return {
      id: e.id,
      name: e.name,
      purchase_price: purchase,
      useful_life_months: Number(e.useful_life_months) || 60,
      salvage_value: Number(e.salvage_value) || 0,
      book_value: book
    };
  });
  est.equipment_catalog = equipmentCatalog;

  // Снять stale override с B4 чтобы амортизация пересчиталась
  const b4pre = findLine(est.rows, 'B4');
  if (b4pre) {
    b4pre.override = false;
    b4pre.price = 0;
    b4pre.sum = 0;
  }

  let out = smeta.recalcAsgardSmeta(est);
  // зафиксировать ручные параметры после recalc
  out.params.work_days = p.work_days;
  out.params.shifts_per_day = p.shifts_per_day;
  out.params.man_hours = p.man_hours;
  out.params.road_days = ROAD_DAYS;
  out.params.lodging = LODGING_RATE;
  out.params.calc_formula_version = 2;
  out.calc_formula_version = 2;
  out.equipment_catalog = equipmentCatalog;
  out.mtr = est.mtr;

  // ── Ручные оверрайды логистики Красноярска ─────────────────────────────
  const head = num(out.params.workers_per_shift) * num(out.params.shifts_per_day)
    + num(out.params.masters_per_shift) * num(out.params.shifts_per_day) + 1; // +ИТР
  const trips = num(out.params.trip_count, 1) || 1;
  const ticketQty = head * 2 * trips; // туда+обратно

  const d2 = findLine(out.rows, 'D2');
  if (d2) {
    d2.qty = ticketQty;
    d2.price = TICKET_ONE_WAY;
    d2.sum = round2(ticketQty * TICKET_ONE_WAY);
    d2.override = true;
    d2.note = `Красноярск авиа: ${head} чел × 2 × ${trips} заезд(а) × ${TICKET_ONE_WAY} ₽`;
  }

  const d1 = findLine(out.rows, 'D1');
  if (d1) {
    d1.qty = 1;
    d1.price = FREIGHT_ROUND;
    d1.sum = FREIGHT_ROUND;
    d1.override = true;
    d1.note = 'Доставка оборудования до Красноярска (минимум 200 тыс. ₽)';
  }

  // Проживание: 4 чел × (work + mob), ставка Красноярск
  const lodgingNights = head * (num(out.params.work_days) + num(out.params.mob_days)) * trips;
  const c2 = findLine(out.rows, 'C2');
  if (c2) {
    c2.qty = lodgingNights;
    c2.price = LODGING_RATE;
    c2.sum = round2(lodgingNights * LODGING_RATE);
    c2.override = true;
    c2.note = `Красноярск: ${head} чел × (${out.params.work_days}+${out.params.mob_days} сут) × ${LODGING_RATE} ₽`;
  }

  // Пайковые: пересчитать с road_days=3 и +ИТР (формула meal уже с +1)
  // Пересчитаем явно: head * (work + road*2 + mob) * trips
  const mealDays = head * (num(out.params.work_days) + ROAD_DAYS * 2 + num(out.params.mob_days)) * trips;
  const c1 = findLine(out.rows, 'C1');
  if (c1) {
    c1.qty = mealDays;
    c1.price = num(out.params.meals, 1000);
    c1.sum = round2(mealDays * c1.price);
    c1.override = true;
    c1.note = `${head} чел × (${out.params.work_days}+${ROAD_DAYS*2}+${out.params.mob_days}) сут`;
  }

  // Дни дороги A6: crew * shifts * road * 2 * trips
  const roadPerson = (num(out.params.workers_per_shift) + num(out.params.masters_per_shift))
    * num(out.params.shifts_per_day) * ROAD_DAYS * 2 * trips;
  const a6 = findLine(out.rows, 'A6');
  if (a6) {
    a6.qty = roadPerson;
    a6.price = num(out.params.rate_road, 3000);
    a6.sum = round2(roadPerson * a6.price);
    a6.override = true;
  }

  // B4: если amort всё ещё мал — форс по book_value
  let amortInfo = out.equipment_amortization || {};
  const b4 = findLine(out.rows, 'B4');
  const baikalEq = equipmentCatalog.find((e) => Number(e.id) === BAIKAL_ID);
  const daysOnSite = num(out.params.work_days) + ROAD_DAYS * 2 + num(out.params.mob_days);
  if (baikalEq && b4) {
    const monthly = baikalEq.purchase_price / Math.max(1, baikalEq.useful_life_months);
    const amount = round2(monthly * (daysOnSite / 30) * trips);
    if (!(num(amortInfo.amount) >= amount * 0.9)) {
      b4.qty = 1;
      b4.price = amount;
      b4.sum = amount;
      b4.override = true;
      b4.name = 'Оборудование (амортизация): ' + baikalEq.name;
      b4.note = `Байкал book/purchase ${Math.round(baikalEq.purchase_price).toLocaleString('ru')} ₽ / ${baikalEq.useful_life_months} мес × ${daysOnSite} сут на объекте`;
      amortInfo = { amount, forced: true, daysOnSite, monthly: round2(monthly) };
    }
  }

  // B5 расходники: 2300 × person_shifts (после обновления)
  // Сначала пересоберём суммы строк без полного recalc (override)
  // person_shifts ≈ worker+master shifts + itr days + road + prep
  const personShiftsWork =
    num(out.params.work_days) * num(out.params.shifts_per_day) * num(out.params.workers_per_shift)
    + num(out.params.work_days) * num(out.params.shifts_per_day) * num(out.params.masters_per_shift)
    + num(out.params.work_days); // ITR
  const b5 = findLine(out.rows, 'B5');
  if (b5) {
    const ps = Math.max(personShiftsWork, num(out.totals && out.totals.person_shifts, 0));
    b5.qty = 1;
    b5.price = round2(ps * 2300);
    b5.sum = b5.price;
    b5.override = true;
    b5.note = `Расходники гидропромывки: ${Math.round(ps)} чел·смен × 2300 ₽`;
  }

  // Пересчёт итогов вручную через recalc с сохранением override
  out.params.road_days = ROAD_DAYS;
  out.params.lodging = LODGING_RATE;
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipment_catalog: equipmentCatalog }));

  // recalc сбросит часть override? Проверяем — applyTechPlan / skeleton может не трогать override sums
  // Повторно накладываем критичные override после второго recalc
  const patch = (code, fn) => {
    const r = findLine(out.rows, code);
    if (r) fn(r);
  };
  patch('D2', (r) => {
    r.qty = ticketQty; r.price = TICKET_ONE_WAY; r.sum = round2(ticketQty * TICKET_ONE_WAY);
    r.override = true;
    r.note = `Красноярск авиа: ${head} чел × 2 × ${trips} × ${TICKET_ONE_WAY} ₽`;
  });
  patch('D1', (r) => {
    r.qty = 1; r.price = FREIGHT_ROUND; r.sum = FREIGHT_ROUND; r.override = true;
    r.note = 'Логистика Байкал УНГ МСК↔Красноярск (туда+обратно)';
  });
  patch('C2', (r) => {
    r.qty = lodgingNights; r.price = LODGING_RATE; r.sum = round2(lodgingNights * LODGING_RATE);
    r.override = true;
    r.note = `Красноярск: ${head} чел × (${p.work_days}+${p.mob_days}) × ${LODGING_RATE} ₽`;
  });
  patch('C1', (r) => {
    r.qty = mealDays; r.price = num(p.meals, 1000); r.sum = round2(mealDays * r.price);
    r.override = true;
  });
  patch('A6', (r) => {
    r.qty = roadPerson; r.price = num(p.rate_road, 3000); r.sum = round2(roadPerson * r.price);
    r.override = true;
  });
  if (baikalEq) {
    const monthly = baikalEq.purchase_price / Math.max(1, baikalEq.useful_life_months);
    const amount = round2(monthly * (daysOnSite / 30) * trips);
    patch('B4', (r) => {
      r.qty = 1; r.price = amount; r.sum = amount; r.override = true;
      r.name = 'Оборудование (амортизация): ' + baikalEq.name;
      r.note = `износ ${Math.round(monthly).toLocaleString('ru')} ₽/мес × ${daysOnSite} сут`;
    });
  }
  patch('B5', (r) => {
    const ps = Math.max(personShiftsWork, 140);
    r.qty = 1; r.price = round2(ps * 2300); r.sum = r.price; r.override = true;
    r.note = `Расходники: ${Math.round(ps)} чел·смен × 2300 ₽`;
  });

  // Финальный пересчёт totals из строк
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipment_catalog: equipmentCatalog }));
  // ещё раз force overrides — recalcAsgardSmeta пересчитывает sum = qty*price для override тоже
  // Actually looking at code: override lines keep qty/price and recalculate sum. Good if we set qty/price.

  // Re-apply once more because recalc may reset B4 from equipmentDepreciation if !override
  // We set override=true so B4 should stick IF the code respects override on sum recalc only

  // Verify B4 after last recalc
  const b4after = findLine(out.rows, 'B4');
  if (b4after && baikalEq && num(b4after.sum) < 50000) {
    const monthly = baikalEq.purchase_price / Math.max(1, baikalEq.useful_life_months);
    const amount = round2(monthly * (daysOnSite / 30) * trips);
    b4after.qty = 1; b4after.price = amount; b4after.sum = amount; b4after.override = true;
    b4after.name = 'Оборудование (амортизация): ' + baikalEq.name;
    // totals need refresh — call internal by recalc again
    out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipment_catalog: equipmentCatalog }));
  }

  // Force D1/D2/C2 again after last recalc (skeleton merge can be weird)
  const forceMoney = () => {
    patch('D2', (r) => { r.qty = ticketQty; r.price = TICKET_ONE_WAY; r.sum = round2(ticketQty * TICKET_ONE_WAY); r.override = true; });
    patch('D1', (r) => { r.qty = 1; r.price = FREIGHT_ROUND; r.sum = FREIGHT_ROUND; r.override = true; });
    patch('C2', (r) => { r.qty = lodgingNights; r.price = LODGING_RATE; r.sum = round2(lodgingNights * LODGING_RATE); r.override = true; });
    patch('C1', (r) => { r.qty = mealDays; r.price = num(p.meals, 1000); r.sum = round2(mealDays * r.price); r.override = true; });
    patch('A6', (r) => { r.qty = roadPerson; r.price = num(p.rate_road, 3000); r.sum = round2(roadPerson * r.price); r.override = true; });
    if (baikalEq) {
      const monthly = baikalEq.purchase_price / Math.max(1, baikalEq.useful_life_months);
      const amount = round2(monthly * (daysOnSite / 30) * trips);
      patch('B4', (r) => {
        r.qty = 1; r.price = amount; r.sum = amount; r.override = true;
        r.name = 'Оборудование (амортизация): ' + baikalEq.name;
      });
    }
    patch('B5', (r) => {
      const ps = Math.max(personShiftsWork, 140);
      r.qty = 1; r.price = round2(ps * 2300); r.sum = r.price; r.override = true;
    });
  };
  forceMoney();
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipment_catalog: equipmentCatalog }));
  forceMoney();
  // One more totals pass — recalc recomputes section sums from line.sum
  out = smeta.recalcAsgardSmeta(Object.assign({}, out, { equipment_catalog: equipmentCatalog }));
  forceMoney();
  // Manual totals recompute from rows to be safe
  const sumSec = (sec) => (out.rows || [])
    .filter((r) => r && r.kind === 'line' && r.section === sec)
    .reduce((s, r) => s + num(r.sum), 0);
  // Use official recalc one last time AFTER forces - the sum = qty*price happens inside
  // Looking at recalc: for each row, if expressions... Actually override keeps qty/price and sets sum = qty*price*share

  const price = round2(out.totals && out.totals.price_no_vat);
  if (!(price > 0)) throw new Error('bad price');

  // sync tech
  if (!rj.tech_json) rj.tech_json = {};
  rj.tech_json.mtr = out.mtr;
  rj.tech_json.crew = out.crew;
  rj.tech_json.schedule = Object.assign({}, out.schedule || {}, {
    work_days: out.params.work_days,
    shift_mode: String(out.params.shifts_per_day),
    shift_hours: out.params.shift_hours,
    trip_count: out.params.trip_count
  });
  rj.asgard_smeta = out;

  await c.query(
    `UPDATE tender_rp_reviews SET report_json=$1::jsonb, work_price=$2, updated_at=NOW() WHERE id=$3`,
    [JSON.stringify(rj), price, REVIEW_ID]
  );
  try {
    await c.query(`UPDATE tender_rp_reviews SET work_price_ex_vat=$1 WHERE id=$2`, [price, REVIEW_ID]);
  } catch (_) {}

  const after = {
    price: out.totals.price_no_vat,
    price_vat: out.totals.price_with_vat,
    cost: out.totals.cost,
    travel: out.totals.travel,
    transport: out.totals.transport,
    equipment: out.totals.equipment,
    current: out.totals.current,
    margin_pct: out.totals.margin_pct,
    D1: (() => { const r = findLine(out.rows, 'D1'); return r && { price: r.price, sum: r.sum, note: r.note }; })(),
    D2: (() => { const r = findLine(out.rows, 'D2'); return r && { price: r.price, qty: r.qty, sum: r.sum, note: r.note }; })(),
    B4: (() => { const r = findLine(out.rows, 'B4'); return r && { name: r.name, sum: r.sum, note: r.note }; })(),
    C1: (() => { const r = findLine(out.rows, 'C1'); return r && { qty: r.qty, price: r.price, sum: r.sum }; })(),
    C2: (() => { const r = findLine(out.rows, 'C2'); return r && { qty: r.qty, price: r.price, sum: r.sum }; })(),
    B5: (() => { const r = findLine(out.rows, 'B5'); return r && { sum: r.sum, note: r.note }; })(),
    A6: (() => { const r = findLine(out.rows, 'A6'); return r && { qty: r.qty, sum: r.sum }; })(),
    section_sums: { C: sumSec('C'), D: sumSec('D'), B: sumSec('B') },
    amortInfo,
    daysOnSite,
    rates: { TICKET_ONE_WAY, FREIGHT_ROUND, LODGING_RATE, ROAD_DAYS }
  };

  const result = { ok: true, before, after };
  fs.writeFileSync('/tmp/fix_2187_logistics.json', JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  await c.end();
}

main().catch((e) => { console.error(e); process.exit(1); });
