#!/usr/bin/env node
'use strict';
/**
 * Арифметика норм: объём и кратность должны влиять на трудозатраты.
 *
 * Дефект 12.11.2026 (найден проверкой арифметики #2138):
 *   • 50 и 2000 трубок давали ОДИНАКОВЫЕ 192 чел·ч;
 *   • 2.3 м² и 120 м² АВО — одинаковые 240 чел·ч;
 *   • кратность 1, 2 и 4 не меняла результат вообще.
 *
 * Причина: `workDays = ceil(часы / люди)` округлял вверх ДО СУТОК, и вся
 * работа меньше смены схлопывалась в 1 сутки. Потом чел·ч считались от
 * округлённых суток, а не от физической трудоёмкости.
 *
 * Требует БД (справочник норм). Запуск на проде:
 *   DB_PASSWORD=... node tests/norms-volume-arithmetic.test.js
 */
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_NAME = process.env.DB_NAME || 'asgard_crm';

const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
process.chdir(ROOT);

const { Pool } = require(path.join(ROOT, 'node_modules', 'pg'));
const workNorms = require(path.join(ROOT, 'src', 'services', 'work-norms'));

const pool = new Pool({
  host: 'localhost',
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  max: 2
});

let pass = 0;
let fail = 0;
function check(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (e) { fail += 1; console.log('FAIL', name, '—', e.message); }
}

async function call(category, method, inputs) {
  const r = await workNorms.tryNormPreviewForEstimate(pool, {
    work: { work_title: 'проверка арифметики' },
    norm_inputs: { category_code: category, method_code: method, inputs }
  });
  const pv = r && r.preview;
  if (!pv || !pv.ok) return { ok: false, error: (pv && pv.error) || 'нет ответа' };
  return {
    ok: true,
    days: pv.results && pv.results.work_days,
    mh: Number(pv.results && pv.results.man_hours) || 0
  };
}

(async () => {
  try {
    await pool.query('SELECT 1');
  } catch (e) {
    console.log('SKIP: нет БД —', e.message);
    await pool.end();
    process.exit(0);
  }

  // ── Трубчатые: больше трубок — больше работы ────────────────────────────
  const tubeSizes = [50, 100, 500, 2000];
  const tubes = [];
  for (const n of tubeSizes) {
    const r = await call('tubes', 'gdo', {
      volume: n * 6, unit: 'п.м', tubes: n, length_m: 6, diameter_mm: 20, cycles: 1
    });
    tubes.push({ n, ...r });
    console.log(`  ${n} труб →`, r.ok ? `${r.days} сут / ${r.mh} чел·ч` : r.error);
  }
  check('трубчатые: 2000 трубок дороже 50 минимум в 20 раз', () => {
    const a = tubes.find((x) => x.n === 50);
    const b = tubes.find((x) => x.n === 2000);
    assert.ok(a.ok && b.ok, 'норма не посчиталась');
    const ratio = b.mh / Math.max(0.01, a.mh);
    assert.ok(ratio >= 20, `отношение ${ratio.toFixed(2)} — объём не влияет`);
  });

  check('трубчатые: чел·ч растут монотонно с числом трубок', () => {
    const vals = tubes.filter((x) => x.ok).map((x) => x.mh);
    assert.ok(vals.length >= 3, 'мало значений');
    for (let i = 1; i < vals.length; i += 1) {
      assert.ok(vals[i] > vals[i - 1],
        `не монотонно: ${vals.join(' → ')}`);
    }
  });

  // ── Кратность трубок ────────────────────────────────────────────────────
  const c1 = await call('tubes', 'gdo', {
    volume: 600, unit: 'п.м', tubes: 100, length_m: 6, diameter_mm: 20, cycles: 1
  });
  const c2 = await call('tubes', 'gdo', {
    volume: 600, unit: 'п.м', tubes: 100, length_m: 6, diameter_mm: 20, cycles: 2
  });
  const c4 = await call('tubes', 'gdo', {
    volume: 600, unit: 'п.м', tubes: 100, length_m: 6, diameter_mm: 20, cycles: 4
  });
  console.log(`  кратность: 1→${c1.mh}, 2→${c2.mh}, 4→${c4.mh} чел·ч`);
  check('трубчатые: кратность 2 удваивает, 4 — учетверяет', () => {
    assert.ok(c1.ok && c2.ok && c4.ok, 'норма не посчиталась');
    const k2 = c2.mh / Math.max(0.01, c1.mh);
    const k4 = c4.mh / Math.max(0.01, c1.mh);
    assert.ok(k2 > 1.8 && k2 < 2.2, `кратность 2 дала ×${k2.toFixed(2)}`);
    assert.ok(k4 > 3.6 && k4 < 4.4, `кратность 4 дала ×${k4.toFixed(2)}`);
  });

  // ── АВО: площадь должна влиять ──────────────────────────────────────────
  const areas = [2.348, 10.546, 120, 500];
  const avo = [];
  for (const m2 of areas) {
    const r = await call('avo', 'outer', { volume: m2, unit: 'м2', surface_m2: m2, cycles: 1 });
    avo.push({ m2, ...r });
    console.log(`  ${m2} м² →`, r.ok ? `${r.days} сут / ${r.mh} чел·ч` : r.error);
  }
  check('АВО: площадь 500 м² дороже 2.3 м² минимум в 20 раз', () => {
    const a = avo.find((x) => x.m2 === 2.348);
    const b = avo.find((x) => x.m2 === 500);
    assert.ok(a.ok && b.ok, 'норма не посчиталась');
    const ratio = b.mh / Math.max(0.01, a.mh);
    assert.ok(ratio >= 20, `отношение ${ratio.toFixed(2)} — площадь не влияет`);
  });

  // ── Кратность АВО ───────────────────────────────────────────────────────
  const a1 = await call('avo', 'outer', { volume: 50, unit: 'м2', surface_m2: 50, cycles: 1 });
  const a2 = await call('avo', 'outer', { volume: 50, unit: 'м2', surface_m2: 50, cycles: 2 });
  console.log(`  АВО кратность: 1→${a1.mh}, 2→${a2.mh} чел·ч`);
  check('АВО: кратность 2 удваивает работу', () => {
    assert.ok(a1.ok && a2.ok, 'норма не посчиталась');
    const k = a2.mh / Math.max(0.01, a1.mh);
    assert.ok(k > 1.8 && k < 2.2, `кратность 2 дала ×${k.toFixed(2)}`);
  });

  // ── Сутки остаются целыми (календарь) ───────────────────────────────────
  check('сутки — целое число (это календарь)', () => {
    for (const x of [...tubes, ...avo]) {
      if (!x.ok) continue;
      assert.ok(Number.isInteger(Number(x.days)), `сутки ${x.days} не целые`);
    }
  });

  // ── Чел·ч не кратны «сутки × бригада × смена» (то есть не округлены) ─────
  check('мелкая работа даёт не «минимум 1 сутки на бригаду»', () => {
    // 2.348 м² АВО — заведомо меньше смены. Раньше давало 240 (сутки×бригада).
    const small = avo.find((x) => x.m2 === 2.348);
    assert.ok(small.ok, 'норма не посчиталась');
    assert.ok(small.mh < 240, `мелкая работа дала ${small.mh} чел·ч — округление вернулось`);
  });

  console.log(`\nитог: ${pass} PASS, ${fail} FAIL`);
  await pool.end();
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) { /* закрыт */ }
  process.exit(1);
});
