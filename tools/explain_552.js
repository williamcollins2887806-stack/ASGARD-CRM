#!/usr/bin/env node
'use strict';
/**
 * Откуда 552 при 673/675 в файле и как получились 69 суток и состав.
 *
 * Запуск: DB_PASSWORD=... node tools/explain_552.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = '/var/www/asgard-crm';
process.chdir(ROOT);

const { Pool } = require(path.join(ROOT, 'node_modules', 'pg'));
const XLSX = require(path.join(ROOT, 'node_modules', 'xlsx'));
const es = require(path.join(ROOT, 'src', 'services', 'excel-structure'));

const pool = new Pool({
  host: 'localhost',
  user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm',
  max: 2
});

(async () => {
  // ── 1. Сколько позиций В ФАЙЛЕ заказчика ────────────────────────────────
  const q = await pool.query(
    "SELECT id, original_name AS name, COALESCE(file_url, download_url, filename) AS path "
    + "FROM documents WHERE tender_id = 2138 AND original_name ~* '\\.xlsx?$' ORDER BY id");
  const seen = new Set();
  let parsed = null;
  let file = '';
  for (const d of q.rows) {
    const base = String(d.name || '').replace(/\s+/g, '');
    if (seen.has(base)) continue;
    seen.add(base);
    const rel = String(d.path || '').replace(/^\/+/, '');
    let buf = null;
    for (const c of [d.path, path.join(ROOT, 'public', rel), path.join(ROOT, rel)]) {
      try { if (c && fs.existsSync(c)) { buf = fs.readFileSync(c); break; } } catch (_) {}
    }
    if (!buf) continue;
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellText: true });
    const p = es.parseWorkbook(XLSX, wb);
    if (p && p.stats.positions > (parsed ? parsed.stats.positions : 0)) { parsed = p; file = `#${d.id} ${d.name}`; }
  }

  console.log('=== 1. ИСТОЧНИК ===');
  console.log('файл:', file);
  console.log('строк-позиций в файле:', parsed.stats.positions);
  console.log('из них с объёмом:', parsed.stats.with_volume);
  console.log('без объёма:', parsed.stats.positions - parsed.stats.with_volume);
  console.log('с периодом:', parsed.stats.with_period);

  // ── 2. Что в карточке ──────────────────────────────────────────────────
  const r = await pool.query(
    'SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2138 ORDER BY id DESC LIMIT 1');
  const rj = (r.rows[0] && r.rows[0].report_json) || {};
  const pos = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  const cp = rj.calc_plan || {};

  console.log('\n=== 2. КАРТОЧКА ===');
  console.log('позиций в карточке:', pos.length);
  console.log('с объёмом:', pos.filter((p) => Number(p.volume) > 0).length);
  console.log('с нормой (mh):', pos.filter((p) => Number(p.mh) > 0).length);
  console.log('без нормы:', pos.filter((p) => !(Number(p.mh) > 0)).length);
  console.log('dv_expected_rows:', rj.dv_expected_rows, '| incomplete:', rj.dv_incomplete);

  // Разница между файлом и карточкой
  console.log('\nразница файл → карточка:', parsed.stats.positions - pos.length);
  const noVol = parsed.positions.filter((p) => !(Number(p.volume) > 0));
  console.log('в файле без объёма:', noVol.length);
  if (noVol.length) {
    console.log('примеры без объёма:');
    noVol.slice(0, 8).forEach((p) => console.log('   ', JSON.stringify({ name: String(p.name).slice(0, 45), unit: p.unit, tubes: p.tubes, len: p.length_m })));
  }

  // ── 3. Как посчитаны 69 суток ──────────────────────────────────────────
  console.log('\n=== 3. СУТКИ ===');
  console.log('work_days:', cp.work_days, '| source:', cp.work_days_source);
  console.log('man_hours:', cp.man_hours);
  console.log('crews:', cp.crews, '| crew_size:', cp.crew_size,
    '| shifts_per_day:', cp.shifts_per_day, '| shift_hours:', cp.shift_hours,
    '| h_net:', cp.h_net);
  console.log('headcount_shift:', cp.headcount_shift, '| headcount_peak:', cp.headcount_peak);
  console.log('people_total:', cp.people_total);
  console.log('состав:', JSON.stringify((cp.crew || []).map((c) => `${c.role || c.role_code}: ${c.count}`)));
  console.log('work_days_check:', JSON.stringify(cp.work_days_check));
  console.log('fronts:', cp.fronts, '| objects_total:', cp.objects_total);

  // Ручной пересчёт
  const mh = Number(cp.man_hours) || 0;
  const C = Number(cp.crews) || 1;
  const crewSize = Number(cp.crew_size) || 5;
  const s = Number(cp.shifts_per_day) || 1;
  const hn = Number(cp.h_net) || 9.25;
  const manual = mh / (crewSize * C * hn * s);
  console.log(`\nруками: ${mh} / (${crewSize} чел × ${C} бр × ${hn} ч × ${s} см) = ${manual.toFixed(2)} → ceil ${Math.ceil(manual)}`);

  // ── 4. Себестоимость по разделам ──────────────────────────────────────
  console.log('\n=== 4. СЕБЕСТОИМОСТЬ ===');
  const t = (rj.asgard_smeta || {}).totals || {};
  console.log('ФОТ:', t.fot);
  console.log('налог на ФОТ:', t.fot_tax, '(база', t.fot_tax_base + ')');
  console.log('персонал итого:', t.personnel);
  console.log('текущие расходы:', t.current);
  console.log('командировочные:', t.travel);
  console.log('транспорт:', t.transport);
  console.log('материалы:', t.materials);
  console.log('оборудование:', t.equipment);
  console.log('прямые:', t.direct);
  console.log('накладные:', t.overhead);
  console.log('непредвиденные:', t.contingency);
  console.log('себестоимость:', t.cost);
  console.log('цена без НДС:', t.price_no_vat);

  // Проверка суммы
  const sumDirect = Number(t.personnel || 0) + Number(t.current || 0) + Number(t.travel || 0)
    + Number(t.transport || 0) + Number(t.materials || 0) + Number(t.equipment || 0);
  console.log('\nΣ(personnel+current+travel+transport+materials+equipment):', Math.round(sumDirect));
  console.log('direct из totals:', t.direct, '| расхождение:', Math.round(sumDirect - Number(t.direct || 0)));

  // Строки сметы с суммами
  const rows = (rj.asgard_smeta || {}).rows || [];
  console.log('\nстроки с суммой > 0:');
  rows.filter((x) => Number(x.sum) > 0 && x.kind === 'line')
    .forEach((x) => console.log(`  ${x.code} ${String(x.name).slice(0, 42)} | ${x.qty} × ${x.price} = ${Math.round(x.sum)}`));

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
