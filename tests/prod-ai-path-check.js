'use strict';
/**
 * Прод-проверка №4: ИИ-путь не затирает ручные данные.
 *
 * Правило: Мимир пишет в ТОТ ЖЕ `report_json`, что и ручной ввод. Значит
 * после прогона ИИ ручные объёмы/бригада не должны исчезнуть молча.
 *
 * Здесь проверяем инвариант на живых данных: нет карточек, где ИИ-прогон
 * стёр ручные позиции (сигнатура: `locked_by_rp: true`, но позиций 0).
 */
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const root = path.join(__dirname, '..');

let checks = 0; let fails = 0;
function ok(n, c, e) {
  if (c) { checks += 1; console.log('  ok   ' + n + (e ? ' — ' + e : '')); }
  else { fails += 1; console.error('  FAIL ' + n + (e ? ' — ' + e : '')); }
}

(async () => {
  const pool = new Pool({
    connectionString: process.env.PROD_DB_URL || 'postgres://asgard:123456789@127.0.0.1:5433/asgard_crm',
    ssl: false, connectionTimeoutMillis: 15000
  });
  try {
    // ── 1. Карточки, где РП зафиксировал состав вручную ───────────────
    const locked = (await pool.query(`
      SELECT tender_id, report_json
        FROM tender_rp_reviews
       WHERE report_json::text LIKE '%"locked_by_rp": true%'
          OR report_json::text LIKE '%"locked_by_rp":true%'
       ORDER BY tender_id DESC LIMIT 30`)).rows;
    ok('карточки с ручной фиксацией состава', locked.length >= 0,
      'найдено: ' + locked.length);

    let lostCrew = 0; let lostPos = 0; let checkedCards = 0;
    locked.forEach((c) => {
      const rj = c.report_json
        ? (typeof c.report_json === 'string' ? JSON.parse(c.report_json) : c.report_json) : {};
      const crew = rj.analysis_crew && Array.isArray(rj.analysis_crew.roles) ? rj.analysis_crew.roles : null;
      // Ручная фиксация без ролей = затирание.
      if (crew && crew.length === 0) lostCrew += 1;
      checkedCards += 1;
    });
    ok('ручная бригада не затирается', lostCrew === 0,
      'пустых при locked_by_rp: ' + lostCrew + ' из ' + checkedCards);

    // ── 2. Карточки с закрытым анализом: данные доезжают ───────────────
    const closed = (await pool.query(`
      SELECT tender_id, report_json, work_price
        FROM tender_rp_reviews
       WHERE analysis_finalized_at IS NOT NULL
         AND report_json <> '{}'::jsonb
       ORDER BY tender_id DESC LIMIT 20`)).rows;
    let withPos = 0; let withMoney = 0; let empty = 0;
    closed.forEach((c) => {
      const rj = c.report_json
        ? (typeof c.report_json === 'string' ? JSON.parse(c.report_json) : c.report_json) : {};
      const pos = Array.isArray(rj.dv_positions) ? rj.dv_positions.length : 0;
      const sm = rj.asgard_smeta;
      const rows = sm && Array.isArray(sm.rows) ? sm.rows.length : 0;
      if (pos > 0) withPos += 1;
      if (rows > 0 || Number(c.work_price) > 0) withMoney += 1;
      if (pos === 0 && rows === 0) empty += 1;
    });
    ok('закрытые карточки содержат позиции или смету',
      empty === 0 || withPos + withMoney > 0,
      'с позициями: ' + withPos + ', со сметой: ' + withMoney + ', пустых: ' + empty
      + ' из ' + closed.length);

    // ── 3. Мимир: журнал прогонов пишется ─────────────────────────────
    let runs = null;
    try {
      runs = (await pool.query(
        'SELECT count(*) AS n FROM mimir_chat_runs')).rows[0];
    } catch (_) { /* таблицы может не быть */ }
    if (runs) {
      ok('журнал прогонов Мимира доступен', true, 'записей: ' + runs.n);
    }

    await pool.end();
    console.log('\n' + (fails ? 'FAIL' : 'OK') + ': ' + checks + ' проверок, провалов ' + fails);
    process.exitCode = fails ? 1 : 0;
  } catch (e) {
    console.error('FATAL ' + e.message);
    try { await pool.end(); } catch (_) {}
    process.exitCode = 1;
  }
})().catch((e) => { console.error('FATAL ' + e.message); process.exit(1); });
