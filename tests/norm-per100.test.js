'use strict';
/**
 * Нормы с укрупнённой единицей: «сут/100 м³», «чел·ч/100 м²».
 *
 * ── Дефект (21.11.2026, найдено при живом прогоне) ────────────────────────
 * Норма `vessel_days_per_100m3` = 2.5 сут на 100 м³. Для ёмкости 120 м³ это
 * 3 суток. Движок считал `120 × 2.5 = 300` пост·суток → 150 суток и
 * 72 000 чел·ч. Завышение в 100 раз.
 *
 * Причина: делитель «на 100» читался из единицы нормы только в ветке
 * `per_unit_shift` (м²/смену), а в ветке `days_per_unit` его не было —
 * хотя единица там тоже укрупнённая.
 *
 * Запуск: node tests/norm-per100.test.js
 * Требует: БД (клон или dev) — нормы берутся из справочника.
 */

const assert = require('assert');
const path = require('path');
const { Pool } = require('pg');

const root = path.join(__dirname, '..');
const wn = require(path.join(root, 'src/services/work-norms'));
const { inputsForPosition } = require(path.join(root, 'src/services/norm-inputs'));

const DB_URL = process.env.ASGARD_DB_URL
  || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';

let n = 0;
function ok(name, fn) {
  try { fn(); n += 1; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' — ' + e.message); process.exitCode = 1; }
}

const pool = new Pool({ connectionString: DB_URL });

(async () => {
  // Норма должна существовать — иначе проверять нечего.
  const rate = (await pool.query(
    `SELECT code, unit, calc_kind, rate_default FROM work_norm_rates
      WHERE code = 'vessel_days_per_100m3' AND is_active LIMIT 1`)).rows[0];
  if (!rate) {
    console.log('  SKIP: нормы vessel_days_per_100m3 нет в этой базе');
    await pool.end();
    return;
  }
  console.log('  норма: ' + rate.code + ' | ' + rate.unit + ' | ' + rate.rate_default);

  const catalog = await wn.loadCatalog(pool);

  const calc = async (volume) => {
    const inputs = inputsForPosition({
      name: 'Зачистка ёмкости', category_code: 'vessels', method_code: 'clean',
      volume, unit: 'м3', fouling: 'medium'
    }, catalog);
    return wn.previewCalc(pool, {
      category_code: 'vessels', method_code: 'clean', inputs, fouling: 'medium'
    });
  };

  const pv120 = await calc(120);

  // ── Сутки: 120 м³ при 2.5 сут/100 м³ = 3 пост·сут → постов 2 → 2 сут.
  // Главное — НЕ 150. Верхняя граница «разумности» ловит завышение в 100 раз.
  ok('120 м³ не даёт 150 суток (завышение в 100 раз)', () => {
    const d = Number(pv120.results.work_days);
    assert.ok(d > 0, 'срок нулевой');
    assert.ok(d <= 10, 'срок ' + d + ' сут — норма посчитана с укрупнённой единицей неверно');
  });

  ok('120 м³ даёт разумную трудоёмкость', () => {
    const mh = Number(pv120.results.man_hours);
    assert.ok(mh > 0, 'трудоёмкость нулевая');
    // 100× завышение давало 72 000. Порог 5 000 с большим запасом.
    assert.ok(mh < 5000, 'трудоёмкость ' + mh + ' чел·ч — похоже на завышение в 100 раз');
  });

  // ── Линейность: 240 м³ должно дать примерно вдвое больше, чем 120.
  const pv240 = await calc(240);
  ok('рост объёма вдвое даёт примерно вдвое больше часов', () => {
    const a = Number(pv120.results.man_hours);
    const b = Number(pv240.results.man_hours);
    assert.ok(b > a, 'часы не выросли: ' + a + ' → ' + b);
    const ratio = b / a;
    assert.ok(ratio >= 1.3 && ratio <= 3,
      'отношение ' + ratio.toFixed(2) + ' — расчёт не линеен по объёму');
  });

  // ── Объём без данных не выдумывает работу.
  ok('нулевой объём не считается работой', () => {
    const inputs = inputsForPosition({
      name: 'Зачистка ёмкости', category_code: 'vessels', method_code: 'clean',
      volume: 0, unit: 'м3'
    }, catalog);
    assert.deepStrictEqual(inputs, {}, 'при нулевом объёме входы должны быть пустыми');
  });

  await pool.end();
  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + n + ' проверок');
})().catch(async (e) => {
  console.error('FATAL ' + e.message);
  try { await pool.end(); } catch (_) {}
  process.exitCode = 1;
});
