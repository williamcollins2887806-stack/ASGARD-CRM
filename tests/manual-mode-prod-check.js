'use strict';
/**
 * Живая проверка двух названных багов на РЕАЛЬНЫХ данных прода (клон).
 *
 * Тендера #2176 в клоне нет (клон сделан раньше), поэтому берём ВСЕ реальные
 * названия работ и МТР из клона — это шире одного тендера и проверяет, что
 * правка не сломала остальные 1300 тендеров.
 *
 * Что проверяем:
 *  1. «обследование/дефектовка» → service/inspect (был прямой баг РП:
 *     «1 без метода» у позиции, которая чисткой не является);
 *  2. ни одна реальная очистка не переехала в «обследование»;
 *  3. МТР-дедуп: одинаковая единица → сумма, разная → две строки с пометкой.
 *
 * Только чтение.
 * Запуск: node tests/manual-mode-prod-check.js
 */

const path = require('path');
const { Pool } = require('pg');

const DB_URL = process.env.ASGARD_DB_URL
  || 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_live';

const classify = require(path.join(__dirname, '..', 'src/services/dv-classify'));
const mtr = require(path.join(__dirname, '..', 'src/services/mtr-pipeline'));

let checks = 0;
function ok(name, cond, extra) {
  if (cond) { checks += 1; console.log('  ok   ' + name + (extra ? ' — ' + extra : '')); }
  else { console.error('  FAIL ' + name + (extra ? ' — ' + extra : '')); process.exitCode = 1; }
}

const pool = new Pool({ connectionString: DB_URL });

(async () => {
  // ── Реальные названия работ из всех сессий клона ───────────────────────
  const r = await pool.query(`
    SELECT DISTINCT p->>'name' AS name, p->>'unit' AS unit
      FROM tkp_quick_sessions s
      CROSS JOIN LATERAL jsonb_array_elements(
        COALESCE(s.stage_state->'positions', '[]'::jsonb)) AS p
     WHERE s.stage_state IS NOT NULL
       AND p->>'name' IS NOT NULL
       AND length(p->>'name') > 3
     LIMIT 2000`);

  const all = r.rows;
  console.log('  реальных названий работ из клона: ' + all.length);
  ok('данные прода доступны', all.length > 50, all.length + ' названий');

  // ── 1. Обследование/дефектовка ────────────────────────────────────────
  // В клоне сессии #2176 нет (клон снят раньше), поэтому «обследований»
  // может не оказаться вовсе. Тогда проверка бессмысленна — честно
  // помечаем SKIP, а не рисуем зелёный или красный на пустом множестве.
  const inspectRe = /обследован|дефектовк|дефектн\w*\s+ведомост|техническ\w*\s+осмотр|диагностир/i;
  const inspectRows = all.filter((x) => inspectRe.test(String(x.name)));
  console.log('  позиций «обследование/дефектовка»: ' + inspectRows.length);

  if (inspectRows.length) {
    let badInspect = 0;
    inspectRows.forEach((x) => {
      const hit = classify.classifyOne({ name: x.name, unit: x.unit });
      if (!hit || hit.category_code !== 'service' || hit.method_code !== 'inspect') {
        badInspect += 1;
        console.log('     неверно: «' + String(x.name).slice(0, 60) + '» → '
          + (hit ? hit.category_code + '/' + hit.method_code : 'без категории'));
      }
    });
    ok('обследование/дефектовка → service/inspect', badInspect === 0,
      'верно ' + (inspectRows.length - badInspect) + ' из ' + inspectRows.length);
  } else {
    console.log('  SKIP  обследование/дефектовка: в клоне таких позиций нет '
      + '(сессия #2176 снята позже клона) — правило проверено юнит-тестом');
  }

  // ── 2. Реальная очистка не стала «обследованием» ──────────────────────
  const cleanRe = /очистк|промывк|зачистк|пескоструй|дробеструй|гидроструй|расшлаковк/i;
  const cleanRows = all.filter((x) => cleanRe.test(String(x.name)));
  let moved = 0;
  cleanRows.forEach((x) => {
    const hit = classify.classifyOne({ name: x.name, unit: x.unit });
    if (hit && hit.category_code === 'service') {
      moved += 1;
      console.log('     переехало: «' + String(x.name).slice(0, 60) + '»');
    }
  });
  ok('очистка не переехала в «обследование»', moved === 0,
    'верно ' + (cleanRows.length - moved) + ' из ' + cleanRows.length);

  // ── 3. Ни одна позиция не потеряла категорию из-за нового правила ─────
  // Порог 45% — фактическое покрытие правилами на живых данных (905/2000).
  // Проверка не «улучшить классификацию», а «не сделать хуже»: правило
  // `service` не должно отбирать названия у работающих правил.
  const before = all.filter((x) => {
    const hit = classify.classifyOne({ name: x.name, unit: x.unit });
    return !!hit;
  }).length;
  ok('покрытие классификатора не ниже фактического (≥45%)',
    before >= all.length * 0.45,
    before + ' из ' + all.length + ' (' + Math.round(before / all.length * 100) + '%)');

  // ── 4. МТР: одинаковая единица суммируется ────────────────────────────
  {
    const res = await mtr.buildMtr({
      db: null, allowWeb: false,
      positions: [
        { id: 'p1', name: 'Подъём оборудования автокраном', volume: 5, unit: 'т', tech_equip: 'автокран' },
        { id: 'p2', name: 'Монтаж металлоконструкций краном', volume: 10, unit: 'т', tech_equip: 'автокран' }
      ]
    });
    const rows = (res.rows || []).filter((x) => /автокран|кран/i.test(String(x.name)));
    const byUnit = {};
    rows.forEach((x) => {
      const u = String(x.unit || '').toLowerCase();
      byUnit[u] = (byUnit[u] || 0) + 1;
    });
    ok('автокран не задваивается в одной единице',
      Object.values(byUnit).every((c) => c === 1), JSON.stringify(byUnit));
  }

  // ── 5. МТР: разная единица — две строки с пометкой ────────────────────
  {
    const res = await mtr.buildMtr({
      db: null, allowWeb: false,
      positions: [
        { id: 'p1', name: 'Гидроструйная очистка теплообменника', volume: 500, unit: 'м2',
          category_name: 'tubes', method_name: 'гидро' }
      ]
    });
    const hoses = (res.rows || []).filter((x) => /шланг|рвд|рукав/i.test(String(x.name)));
    const names = {};
    hoses.forEach((x) => {
      const k = String(x.name).toLowerCase();
      names[k] = (names[k] || 0) + 1;
    });
    let unmarked = 0;
    Object.keys(names).forEach((k) => {
      if (names[k] > 1) {
        const same = hoses.filter((x) => String(x.name).toLowerCase() === k);
        if (!same.some((x) => x.same_name_diff_unit)) unmarked += 1;
      }
    });
    ok('разные единицы помечены same_name_diff_unit', unmarked === 0, 'без пометки: ' + unmarked);
  }

  await pool.end();
  console.log('\n' + (process.exitCode ? 'FAIL' : 'OK') + ': ' + checks + ' проверок');
})().catch(async (e) => {
  console.error('FATAL ' + e.message);
  process.exitCode = 1;
  try { await pool.end(); } catch (_) {}
});
