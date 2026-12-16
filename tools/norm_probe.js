/**
 * Где теряются позиции: прогоняем ответ модели через тот же normalizDv,
 * что в конвейере, и смотрим, сколько остаётся до и после.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/norm_probe.js
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');
const XLSX = require(APP + '/node_modules/xlsx');
const fs = require('fs');
const es = require(APP + '/src/services/excel-structure');
const aiProvider = require(APP + '/src/services/ai-provider');
const stages = require(APP + '/src/services/mimir-tender-stages');

const pool = new Pool({
  host: 'localhost', user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm', max: 2
});

function structureLine(p) {
  return [
    `наименование: ${p.name}`,
    p.volume != null ? `объём: ${p.volume}` : null,
    p.unit ? `ед: ${p.unit}` : null,
    p.zone ? `цех: ${p.zone}` : null,
    p.period ? `период: ${p.period}` : null,
    p.clean_count ? `чисток: ${p.clean_count}` : null
  ].filter(Boolean).join(' | ');
}

(async () => {
  const q = await pool.query(
    "SELECT id, original_name AS name, COALESCE(file_url, download_url, filename) AS path "
    + "FROM documents WHERE tender_id = 2138 AND original_name ~* '\\.xlsx?$' ORDER BY id LIMIT 2");
  let parsed = null;
  for (const d of q.rows) {
    const rel = String(d.path || '').replace(/^\/+/, '');
    let buf = null;
    for (const c of [d.path, APP + '/public/' + rel, APP + '/' + rel]) {
      try { if (c && fs.existsSync(c)) { buf = fs.readFileSync(c); break; } } catch (_) {}
    }
    if (!buf) continue;
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellText: true });
    const p = es.parseWorkbook(XLSX, wb);
    if (p && p.stats.positions > (parsed ? parsed.stats.positions : 0)) parsed = p;
  }

  const catalog = { categories: [], rates: [] };
  const res = await aiProvider.complete({
    system: 'Ты переносишь строки таблицы в JSON. Верни только JSON: {"positions":[...]} '
      + 'Поля позиции: name, volume, unit, zone, period, clean_count, objects, tech_equip.',
    messages: [{
      role: 'user',
      content: 'Перенеси ВСЕ строки этой порции в JSON — по одной позиции на строку.\n\n'
        + parsed.positions.slice(0, 40).map(structureLine).join('\n')
    }],
    maxTokens: 20000,
    temperature: 0,
    expectJson: true,
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });

  const raw = String(res.text || '');
  let j = null;
  try { j = JSON.parse(raw); } catch (e) { console.log('JSON не разобрался:', e.message); }
  const before = j && Array.isArray(j.positions) ? j.positions.length : 0;
  console.log('в JSON модели:', before, 'позиций');

  if (j) {
    const dv = stages.normalizeDv(j, catalog);
    console.log('после normalizeDv:', (dv.positions || []).length, 'позиций');
    const blocked = (dv.positions || []).filter((p) => p.needs_classification);
    console.log('из них needs_classification:', blocked.length);
    console.log('проблемные поля (первые 3):');
    (dv.positions || []).slice(0, 3).forEach((p, i) => {
      console.log(' ', i + 1, JSON.stringify({
        name: p.name, volume: p.volume, unit: p.unit,
        needs: p.needs_classification, problems: p.problems
      }).slice(0, 260));
    });
  }
  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
