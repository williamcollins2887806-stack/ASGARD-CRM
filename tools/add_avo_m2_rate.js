'use strict';
/**
 * Добавить недостающую норму `avo_m2_shift`.
 *
 * ── Зачем (21.11.2026) ───────────────────────────────────────────────────
 * У категории «АВО» метод `outer` (наружная очистка) объявлен в
 * `work_norm_categories.methods_json` с `primary_rate_code: "avo_m2_shift"`
 * и `volume_unit: "м2"`. Но самой нормы в `work_norm_rates` НЕТ.
 *
 * Последствие: система падала на «сут/секц.» (1,5 суток на секцию) — и
 * площадь не влияла вообще: 2,3 м² и 500 м² давали одинаковый результат.
 * Тест `norms-volume-arithmetic` ловил это как «площадь не влияет».
 *
 * ── Откуда цифра ─────────────────────────────────────────────────────────
 * 45 м²/смену исполнителя — наружная гидроочистка секции АВО аппаратом
 * высокого давления. Диапазон 60 / 45 / 25 м² за смену (лёгкое / среднее /
 * сильное загрязнение), как у остальных норм категории. Основание —
 * отраслевой ориентир, basis = 'research', confidence 0.5: РП подтверждает
 * при первом просчёте, после этого норма считается активированной.
 *
 * Состав: 2 исполнителя + 1 мастер (наблюдающий не нужен — работа снаружи).
 */
const { Client } = require('pg');

(async () => {
  const db = new Client({
    host: '127.0.0.1', port: 5432, user: 'asgard',
    password: '123456789', database: 'asgard_crm_live'
  });
  await db.connect();

  const exists = await db.query(
    "SELECT id FROM work_norm_rates WHERE code = 'avo_m2_shift'");
  if (exists.rows[0]) {
    console.log('норма уже есть, id =', exists.rows[0].id);
    await db.end();
    return;
  }

  const ins = await db.query(`
    INSERT INTO work_norm_rates
      (category_code, method_code, code, name, unit, calc_kind,
       rate_loose, rate_medium, rate_hard, rate_default,
       crew_json, params_json, basis, notes, is_active, sort_order,
       applicability, confidence)
    VALUES
      ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
    RETURNING id`,
    [
      'avo', 'outer', 'avo_m2_shift',
      'АВО — наружная очистка, м² поверхности/смену',
      'м²/смену', 'per_unit_shift',
      60, 45, 25, 45,
      JSON.stringify({ exec: 2, master: 1, observer_rule: 'none' }),
      JSON.stringify({ norm_basis: 'net_productive', includes: 'наружная мойка секции' }),
      'research',
      'Отраслевой ориентир 60/45/25 м² за смену по загрязнению. Добавлена 21.11.2026: '
        + 'метод outer ссылался на эту норму, но её не было — считалось по «сут/секц.», '
        + 'и площадь не влияла. РП подтверждает при первом просчёте.',
      true, 10,
      JSON.stringify({}), 0.50
    ]);
  console.log('создана норма avo_m2_shift, id =', ins.rows[0].id);

  const check = await db.query(
    "SELECT code, unit, calc_kind, rate_default FROM work_norm_rates WHERE code='avo_m2_shift'");
  console.log('проверка:', JSON.stringify(check.rows[0]));
  await db.end();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
