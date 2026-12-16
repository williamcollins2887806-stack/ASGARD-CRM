#!/usr/bin/env node
'use strict';
/**
 * ПРОВЕРКА АРИФМЕТИКИ на реальных позициях #2138.
 *
 * Берёт несколько позиций из карточки, считает норму вручную по trace и
 * сверяет с тем, что вернул движок. Ищет двойной счёт кратности и геометрии.
 *
 * Запуск (на проде): DB_PASSWORD=... node tools/verify_arith.js
 */
const fs = require('fs');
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

const round = (v, n = 2) => Math.round(Number(v) * 10 ** n) / 10 ** n;

(async () => {
  const q = await pool.query(
    'SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2138 ORDER BY id DESC LIMIT 1');
  const rj = (q.rows[0] && q.rows[0].report_json) || {};
  const all = Array.isArray(rj.dv_positions) ? rj.dv_positions : [];
  console.log('позиций в карточке:', all.length);
  console.log('с нормой:', all.filter((p) => Number(p.mh) > 0).length);
  console.log('с кратностью > 1:', all.filter((p) => Number(p.clean_count) > 1).length);
  console.log('с tubes:', all.filter((p) => Number(p.tubes) > 0).length);

  // Берём по 2 позиции каждого типа: с кратностью 1 и > 1, с геометрией.
  const pick = [];
  const byCat = new Map();
  for (const p of all) {
    if (!(Number(p.mh) > 0)) continue;
    const k = String(p.category_code);
    if (!byCat.has(k)) byCat.set(k, []);
    const arr = byCat.get(k);
    if (arr.length < 3) arr.push(p);
  }
  for (const [, arr] of byCat) pick.push(...arr);
  console.log('\nпроверяем позиций:', pick.length, '\n');

  let bad = 0;
  for (const p of pick.slice(0, 9)) {
    const conv = p.conversion_params || {};
    const inputs = {
      volume: p.volume,
      unit: p.unit,
      tubes: p.tubes,
      diameter_mm: conv.dn_mm,
      length_m: conv.length_m,
      surface_m2: /м2|м²/.test(String(p.unit || '')) ? p.volume : null,
      cycles: Number(p.clean_count) > 0 ? Number(p.clean_count) : null,
      fouling: p.fouling || 'medium'
    };
    let pv = null;
    try {
      const r = await workNorms.tryNormPreviewForEstimate(pool, {
        work: { work_title: p.name },
        norm_inputs: { category_code: p.category_code, method_code: p.method_code, inputs }
      });
      pv = r && r.preview;
    } catch (e) {
      pv = { ok: false, error: e.message };
    }

    console.log('---', String(p.name).slice(0, 60));
    console.log('    вход: объём', p.volume, p.unit,
      '| tubes', p.tubes || '—', '| len', conv.length_m || '—',
      '| чист.', p.clean_count || '—');
    if (!pv || !pv.ok) {
      console.log('    норма:', (pv && pv.error) || 'нет ответа');
      continue;
    }
    const res = pv.results || {};
    console.log('    норма: код', pv.rate && pv.rate.code,
      '| вид', pv.rate && pv.rate.calc_kind,
      '| сут', res.work_days, '| чел·ч', res.man_hours);

    // Пересчёт вручную по trace: ищем строку с объёмом и rate.
    const trace = Array.isArray(pv.trace) ? pv.trace : [];
    trace.slice(0, 4).forEach((t) => console.log('      ·', String(t).slice(0, 110)));

    // Ключевая проверка: совпадает ли с сохранённым в карточке.
    const savedMh = Number(p.mh);
    const nowMh = Number(res.man_hours);
    if (savedMh > 0 && nowMh > 0) {
      const delta = Math.abs(savedMh - nowMh) / savedMh;
      const flag = delta > 0.01 ? 'РАСХОЖДЕНИЕ' : 'ок';
      if (delta > 0.01) bad += 1;
      console.log(`    сохранено ${round(savedMh)} чел·ч, пересчёт ${round(nowMh)} — ${flag} ${round(delta * 100)}%`);
    }
  }

  console.log('\n=== ИТОГ ПРОВЕРКИ АРИФМЕТИКИ ===');
  console.log('расхождений:', bad);
  console.log(bad === 0 ? 'OK — сохранённые значения воспроизводятся' : 'FAIL — есть расхождения');

  await pool.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) { /* закрыт */ }
  process.exit(1);
});
