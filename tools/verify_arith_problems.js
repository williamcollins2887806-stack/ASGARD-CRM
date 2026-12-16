#!/usr/bin/env node
'use strict';
/**
 * Две проблемы, замеченные при проверке арифметики.
 *
 * 1) «Поз. 108 -C»: объём 10.546 м², но 15 позиций с разными объёмами дают
 *    ОДИНАКОВЫЕ 240 чел·ч и 1 сутки. Похоже, work_days упирается в минимум
 *    (1 сутки), и разные объёмы перестают различаться.
 * 2) Кратность 2 у АВО НЕ влияет на результат: 10.546 м² с чист. 2 даёт те же
 *    240 чел·ч, что и с чист. 1. Значит cycles не применяется для
 *    per_unit_shift, хотя по смыслу должен умножать работу.
 *
 * Проверяем оба утверждения прямыми вызовами с разными входами.
 *
 * Запуск (на проде): DB_PASSWORD=... node tools/verify_arith_problems.js
 */
const path = require('path');

const ROOT = path.join(__dirname, '..');
process.chdir(ROOT);

const { Pool } = require(path.join(ROOT, 'node_modules', 'pg'));
const workNorms = require(path.join(ROOT, 'src', 'services', 'work-norms'));

const pool = new Pool({
  host: 'localhost',
  user: process.env.DB_USER || 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: process.env.DB_NAME || 'asgard_crm',
  max: 2
});

async function call(category, method, inputs) {
  try {
    const r = await workNorms.tryNormPreviewForEstimate(pool, {
      work: { work_title: 'проверка' },
      norm_inputs: { category_code: category, method_code: method, inputs }
    });
    const pv = r && r.preview;
    if (!pv) return { ok: false, error: 'нет preview' };
    if (!pv.ok) return { ok: false, error: pv.error || 'не посчитано' };
    return {
      ok: true,
      days: pv.results && pv.results.work_days,
      mh: pv.results && pv.results.man_hours,
      trace: (pv.trace || []).slice(0, 3)
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

(async () => {
  let bad = 0;
  const ck = (name, ok, extra) => {
    console.log((ok ? 'PASS' : 'FAIL') + ' — ' + name + (extra ? ' :: ' + extra : ''));
    if (!ok) bad += 1;
  };

  // ── Проблема 1: разные объёмы АВО дают одинаковый результат ─────────────
  console.log('=== ПРОБЛЕМА 1: объём АВО и результат ===');
  const sizes = [2.348, 10.546, 40, 120];
  const avo = [];
  for (const m2 of sizes) {
    const r = await call('avo', 'outer', { volume: m2, unit: 'м2', surface_m2: m2 });
    avo.push({ m2, ...r });
    console.log(`  ${m2} м² →`, r.ok ? `${r.days} сут / ${r.mh} чел·ч` : r.error);
  }
  const avoDistinct = new Set(avo.filter((x) => x.ok).map((x) => x.mh));
  ck('разные объёмы АВО дают разный результат',
    avoDistinct.size > 1,
    `уникальных значений чел·ч: ${avoDistinct.size} из ${avo.filter((x) => x.ok).length}`);

  // ── Проблема 2: кратность не влияет на per_unit_shift ───────────────────
  console.log('\n=== ПРОБЛЕМА 2: кратность для АВО ===');
  const c1 = await call('avo', 'outer', { volume: 10.546, unit: 'м2', surface_m2: 10.546, cycles: 1 });
  const c2 = await call('avo', 'outer', { volume: 10.546, unit: 'м2', surface_m2: 10.546, cycles: 2 });
  const c4 = await call('avo', 'outer', { volume: 10.546, unit: 'м2', surface_m2: 10.546, cycles: 4 });
  console.log('  чист. 1 →', c1.ok ? `${c1.days} сут / ${c1.mh} чел·ч` : c1.error);
  console.log('  чист. 2 →', c2.ok ? `${c2.days} сут / ${c2.mh} чел·ч` : c2.error);
  console.log('  чист. 4 →', c4.ok ? `${c4.days} сут / ${c4.mh} чел·ч` : c4.error);
  const grows = c2.ok && c4.ok && Number(c2.mh) > Number(c1.mh) && Number(c4.mh) > Number(c2.mh);
  ck('кратность увеличивает работу (2 чистки дороже 1)',
    grows, `1→${c1.mh}, 2→${c2.mh}, 4→${c4.mh}`);

  // ── То же для трубчатых: там кратность есть в норме? ────────────────────
  console.log('\n=== Кратность для трубчатых (tubes.gdo) ===');
  const t1 = await call('tubes', 'gdo', { volume: 100, unit: 'п.м', tubes: 100, length_m: 6, diameter_mm: 20, cycles: 1 });
  const t2 = await call('tubes', 'gdo', { volume: 100, unit: 'п.м', tubes: 100, length_m: 6, diameter_mm: 20, cycles: 2 });
  console.log('  чист. 1 →', t1.ok ? `${t1.days} сут / ${t1.mh} чел·ч` : t1.error);
  console.log('  чист. 2 →', t2.ok ? `${t2.days} сут / ${t2.mh} чел·ч` : t2.error);

  // ── Трубчатые: разные объёмы различаются? ───────────────────────────────
  console.log('\n=== ПРОБЛЕМА 1б: объём трубчатых и результат ===');
  const tubeSizes = [50, 100, 500, 2000];
  const tubeRes = [];
  for (const tubes of tubeSizes) {
    const r = await call('tubes', 'gdo', {
      volume: tubes * 6, unit: 'п.м', tubes, length_m: 6, diameter_mm: 20, cycles: 1
    });
    tubeRes.push({ tubes, ...r });
    console.log(`  ${tubes} труб →`, r.ok ? `${r.days} сут / ${r.mh} чел·ч` : r.error);
  }
  const tubeDistinct = new Set(tubeRes.filter((x) => x.ok).map((x) => x.mh));
  ck('разное число трубок даёт разный результат',
    tubeDistinct.size > 1,
    `уникальных значений чел·ч: ${tubeDistinct.size}`);

  console.log('\n=== ИТОГ ===');
  console.log(bad ? `FAIL — проблем: ${bad}` : 'OK — арифметика согласована');
  await pool.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) { /* закрыт */ }
  process.exit(1);
});
