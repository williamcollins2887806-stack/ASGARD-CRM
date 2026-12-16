/**
 * Замер с РЕАЛЬНЫМ системным промптом порции (buildDvPrompt omitStructure).
 *
 * Прямой промпт даёт 164 из 164, а в конвейере — 54. Разница только в
 * системном промпте, поэтому проверяем именно его.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/chunk_sys_probe.js [N]
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');
const XLSX = require(APP + '/node_modules/xlsx');
const fs = require('fs');
const es = require(APP + '/src/services/excel-structure');
const aiProvider = require(APP + '/src/services/ai-provider');
const ai = require(APP + '/src/services/mimir-tender-stages-ai');
const stages = require(APP + '/src/services/mimir-tender-stages');

const IDX = Number(process.argv[2] || 1) - 1;
const pool = new Pool({
  host: 'localhost', user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm', max: 2
});

function structureLine(it) {
  const o = it || {};
  return [o.name || '—', o.volume != null ? String(o.volume) : '—', o.unit || '—',
    o.zone || '—', o.fouling || '—', o.period || '—',
    o.clean_count != null ? String(o.clean_count) : '—'].join(' | ');
}

(async () => {
  const docsQ = await pool.query(
    "SELECT id, original_name AS name, ocr_text AS text, "
    + "COALESCE(file_url, download_url, filename) AS path "
    + "FROM documents WHERE tender_id = 2138 AND ocr_status = 'done' "
    + "AND ocr_text IS NOT NULL AND length(trim(ocr_text)) > 20 "
    + "ORDER BY length(ocr_text) DESC");

  let parsed = null;
  for (const d of docsQ.rows) {
    if (!/\.xlsx?$/i.test(d.name)) continue;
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

  const docs = docsQ.rows.map((d) => Object.assign({}, d));
  const built = ai.buildDvPrompt({
    documents: docs,
    tz_text: docs.map((x) => '=== ' + x.original_name + ' ===\n' + x.text).join('\n\n'),
    catalog: { categories: [], rates: [] },
    omitStructure: true
  });
  const system = built.system;
  console.log('системный промпт порции:', system.length, 'симв. (~' + Math.round(system.length / 3.2) + ' токенов)');

  const CH = 164;
  const from = IDX * CH;
  const slice = parsed.positions.slice(from, from + CH);
  const text = slice.map(structureLine).join('\n');

  const res = await aiProvider.complete({
    system,
    messages: [{
      role: 'user',
      content: 'Перенеси ВСЕ строки этой порции таблицы в JSON — по одной позиции на строку. '
        + `Ничего не суммируй, ничего не пропускай. Порция: х, строки `
        + `${from + 1}–${from + slice.length}.\n\n` + text
    }],
    maxTokens: 34000,
    temperature: 0,
    expectJson: true,
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });

  const raw = String(res.text || '');
  let rawCount = 0;
  let after = 0;
  try {
    const j = JSON.parse(raw);
    rawCount = Array.isArray(j.positions) ? j.positions.length : 0;
    after = (stages.normalizeDv(j, { categories: [], rates: [] }).positions || []).length;
  } catch (e) { console.log('JSON не разобрался:', e.message); }

  console.log(`ОТВЕТ: stop=${res.stopReason} | outTokens=${res.usage && res.usage.outputTokens} ` +
    `| в JSON ${rawCount} | после normalizeDv ${after} | строк было ${slice.length}`);
  console.log(`ПОТЕРЯ: ${slice.length - after}`);

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
