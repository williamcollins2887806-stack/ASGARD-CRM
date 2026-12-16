#!/usr/bin/env node
'use strict';
/**
 * Проверка РУЧНЫМ пересчётом: сходятся ли чел·ч с физикой.
 *
 * Считаем сами, по trace движка, и сравниваем с тем, что он вернул.
 * Ищем ошибку масштаба между «исполнительскими сменами» и «чел·ч бригады».
 *
 * Запуск: DB_PASSWORD=... node tools/verify_manual_math.js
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

(async () => {
  // 899 трубок Ø18 L=6.09
  const cases = [
    { label: '899 труб Ø18 L6.09', inputs: { volume: 5475, unit: 'п.м', tubes: 899, length_m: 6.09, diameter_mm: 18, cycles: 1 } },
    { label: '2312 труб Ø20 L6', inputs: { volume: 13872, unit: 'п.м', tubes: 2312, length_m: 6, diameter_mm: 20, cycles: 1 } },
    { label: '100 труб Ø20 L6', inputs: { volume: 600, unit: 'п.м', tubes: 100, length_m: 6, diameter_mm: 20, cycles: 1 } }
  ];

  for (const c of cases) {
    const r = await workNorms.tryNormPreviewForEstimate(pool, {
      work: { work_title: 'проверка' },
      norm_inputs: { category_code: 'tubes', method_code: 'gdo', inputs: c.inputs }
    });
    const pv = r && r.preview;
    if (!pv || !pv.ok) { console.log(c.label, '→', pv && pv.error); continue; }

    const crew = pv.crew || {};
    const exec = Number(crew.exec) || 3;
    const master = Number(crew.master) || 1;
    const people = exec + master + (Number(crew.observers) || 0);

    // Ручной пересчёт по trace
    const trace = pv.trace || [];
    const minLine = trace.find((t) => /мин =/.test(String(t)));
    const totalMin = minLine ? Number(String(minLine).replace(/.*=\s*/, '').replace(/[^\d.]/g, '')) : 0;
    const savedMin = pv.results && pv.results.man_hours;
    const days = pv.results && pv.results.work_days;

    // Физика: totalMin — работа ОДНОГО исполнителя.
    // Человеко-часы бригады = totalMin/60 × (сколько людей занято).
    const manualMhExecOnly = totalMin / 60;
    const manualMhWithCrew = (totalMin / 60) * Math.max(1, exec);

    console.log('---', c.label);
    console.log(`   трубок ${c.inputs.tubes} | всего минут ${totalMin} | бригада ${master}м+${exec}сл`);
    console.log(`   движок: ${days} сут / ${savedMin} чел·ч`);
    console.log(`   руками: ${manualMhExecOnly.toFixed(0)} чел·ч (только исполнители)`
      + ` / ${manualMhWithCrew.toFixed(0)} (с бригадой)`);
    const diff = Math.abs(Number(savedMin) - manualMhExecOnly) / Math.max(0.01, manualMhExecOnly);
    console.log(`   сверка с «только исполнители»: расхождение ${(diff * 100).toFixed(0)}%`);
    console.log('');
  }
  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message);
  try { await pool.end(); } catch (_) { /* закрыт */ }
  process.exit(1);
});
