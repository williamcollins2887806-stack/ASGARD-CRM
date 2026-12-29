'use strict';
/**
 * Строит asgard_smeta для тендера 2277 из calc_rows.json (расчёт по позициям)
 * через recalcAsgardSmeta — те же ставки, что КП 251557:
 *   слесарь 5000, мастер 7000, ИТР 8000; налог ФОТ 30% (ФОТ+пайковые);
 *   пайковые 1000/чел·сут всем; проживание 1000/сут мастер+ИТР; билеты 10 000;
 *   амортизация 0.5%/сут; доставка техники 100 000/год; СИЗ 60/чел·смену;
 *   маржа 10 000 ₽/чел·смену.
 *
 * node tools/t2277_build_smeta.js
 */
const fs = require('fs');
const path = require('path');
const smeta = require(path.resolve(__dirname, '../src/services/asgard-smeta.js'));

const IN = process.argv[2] || path.resolve(__dirname, '../tmp/t2277_docs/calc_rows.json');
const OUT = process.argv[3] || path.resolve(__dirname, '../tmp/t2277_docs/asgard_smeta.json');
const rows = JSON.parse(fs.readFileSync(IN, 'utf8'));

let psSl = 0, psM = 0, psI = 0, psCmd = 0, paik = 0, lodg = 0, siz = 0, tic = 0, amort = 0, deliv = 0, cons = 0, fot = 0, margin = 0;
for (const r of rows) {
  const p = r.price;
  psSl += p.ps_sl; psM += p.ps_m; psI += p.ps_i;
  psCmd += (p.ps_m + p.ps_i);
  paik += p.paik; lodg += p.lodg; siz += p.siz; tic += p.tic; amort += p.amort; deliv += p.deliv; cons += p.cons;
  fot += p.fot; margin += p.margin;
}
const tax = (fot + paik) * 0.30;
const cost = fot + tax + paik + lodg + siz + tic + amort + deliv + cons;
const price = cost + margin;
const markup = price / cost;
console.log(JSON.stringify({ fot, tax, paik, lodg, siz, tic, amort, deliv, cons, cost, margin, price, markup, psSl, psM, psI, psCmd }, null, 1));

const r2 = (v) => Math.round(v * 100) / 100;
function line(section, code, id, name, qty, price, note, extra) {
  return Object.assign({ id, kind: 'line', section, code, name, unit: 'чел·смен', qty, price, sum: r2(qty * price), override: true, note: note || '' }, extra || {});
}

const rowsEst = [
  { id: 'sec_a', kind: 'section', section: 'A', name: 'A. Персонал' },
  line('A', 'A1', 'a1', 'ИТР (РП)', psI, 8000, `суток ИТР на объекте: ${psI}`),
  line('A', 'A2', 'a2', 'Мастер / бригадир', psM, 7000, `мастер-смен: ${psM}`),
  line('A', 'A3', 'a3', 'Слесарь (вкл. наблюдающего ОЗП)', psSl, 5000, `слесарь-смен: ${psSl}`),
  line('A', 'A5', 'a5', 'Подготовка на складе', 0, 5000, ''),
  line('A', 'A6', 'a6', 'Дни дороги', 0, 10000, ''),
  { id: 'a_fot', kind: 'subtotal', section: 'A', code: 'A_FOT', name: 'ФОТ, итого', sumOf: 'A_lines', sum: r2(fot) },
  { id: 'a_tax', kind: 'rollup', section: 'A', code: 'A_TAX', name: 'Налог / взносы на ФОТ (30 %)', sumExpr: 'fot_tax', sum: r2(tax) },
  { id: 'a_tot', kind: 'rollup', section: 'A', code: 'A_TOT', name: 'Персонал, итого', sumExpr: 'personnel', sum: r2(fot + tax) },

  { id: 'sec_b', kind: 'section', section: 'B', name: 'B. Текущие расходы' },
  line('B', 'B1', 'b1', 'СИЗ — износ (60 ₽/чел·смена)', (psSl + psM + psI), 60, `чел·смен: ${psSl + psM + psI}`, { unit: 'чел·смен' }),
  line('B', 'B4', 'b4', 'Оборудование (амортизация 0,5 %/сут)', 1, r2(amort), 'АВД, Вулкан, CIP, установка ВД', { unit: 'компл' }),
  line('B', 'B5', 'b5', 'Расходники / оснастка (реагенты, сопла, паронит)', 1, r2(cons), '', { unit: 'компл' }),
  { id: 'b_tot', kind: 'subtotal', section: 'B', code: 'B_TOT', name: 'Текущие расходы, итого', sumOf: 'B_lines', sum: r2(siz + amort + cons) },

  { id: 'sec_c', kind: 'section', section: 'C', name: 'C. Командировочные' },
  line('C', 'C1', 'c1', 'Пайковые (1 000 ₽/чел·сут, всем)', (psSl + psM + psI), 1000, `чел·сут: ${psSl + psM + psI}`, { unit: 'чел·дн' }),
  line('C', 'C2', 'c2', 'Проживание (1 000 ₽/сут, мастер + ИТР)', psCmd, 1000, `мастер+ИТР: ${psCmd}`, { unit: 'чел·ночь' }),
  { id: 'c_tot', kind: 'subtotal', section: 'C', code: 'C_TOT', name: 'Командировочные, итого', sumOf: 'C_lines', sum: r2(paik + lodg) },

  { id: 'sec_d', kind: 'section', section: 'D', name: 'D. Логистика / транспорт' },
  line('D', 'D1', 'd1', 'Доставка техники (1 раз/год, на 133 позиции)', 1, r2(deliv), 'техника остаётся на объекте', { unit: 'рейс' }),
  line('D', 'D2', 'd2', 'Проезд мастер+ИТР (10 000 ₽ туда-обратно)', 1, r2(tic), 'рабочие — местные (Череповец)', { unit: 'чел·поездка' }),
  { id: 'd_tot', kind: 'subtotal', section: 'D', code: 'D_TOT', name: 'Транспорт, итого', sumOf: 'D_lines', sum: r2(deliv + tic) },

  { id: 'sec_e', kind: 'section', section: 'E', name: 'E. Материалы и реагенты' },
  line('E', 'E1', 'e1', 'Материалы / реагенты', 0, 0, ''),
  { id: 'e_tot', kind: 'subtotal', section: 'E', code: 'E_TOT', name: 'Материалы и реагенты, итого', sumOf: 'E_lines', sum: 0 },
];

const est = {
  template: 'asgard_v1',
  params: {
    rate_worker: 5000, rate_master: 7000, rate_itr: 8000, rate_road: 10000, rate_wait: 0,
    meals: 1000, lodging: 1000, siz: 60, fot_tax: 0.30, overhead: 0, contingency: 0,
    consumables_pct: 0, material_markup: 1, markup: markup,
    markup_chosen: 1, markup_locked: 1, vat: 0.22, income_tax: 0.25,
    work_days: psI, shifts_per_day: 2, shift_hours: 12, road_days: 0, mob_days: 0, trip_count: 1,
    workers_per_shift: 3, masters_per_shift: 1, calc_formula_version: 2
  },
  rows: rowsEst,
  crew: [],
  mtr: [],
  works: [],
  schedule: { work_days: psI, shift_mode: '2', shift_hours: 12, trip_count: 1 },
  meta: { work_duration_days: psI },
  dv_positions: rows
};

const out = smeta.recalcAsgardSmeta(est);
console.log('TOTALS:', JSON.stringify(out.totals, null, 1));
fs.writeFileSync(OUT, JSON.stringify(out, null, 1), 'utf8');
console.log('written', OUT);
