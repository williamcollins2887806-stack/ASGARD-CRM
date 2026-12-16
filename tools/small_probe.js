/**
 * Замер стоимости позиции при ПОЛНОМ системном промпте на малой порции.
 * responseFormat передаём явно (complete() не понимает expectJson).
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/small_probe.js [rows]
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

const ROWS = Math.max(10, Number(process.argv[2] || 104));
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

  const slice = parsed.positions.slice(0, ROWS);
  const text = slice.map(structureLine).join('\n');
  console.log(`порция ${ROWS} строк | системный промпт ${built.system.length} симв.`);

  const started = Date.now();
  const res = await aiProvider.complete({
    system: built.system,
    messages: [{
      role: 'user',
      content: 'Перенеси ВСЕ строки этой порции таблицы в JSON — по одной позиции на строку. '
        + `Ничего не суммируй, ничего не пропускай. Порция: х, строки 1–${ROWS}.\n\n` + text
    }],
    maxTokens: 34320,
    temperature: 0,
    responseFormat: { type: 'json_object' },
    reasoning: { enabled: false },
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });

  const raw = String(res.text || '');
  let count = 0;
  let after = 0;
  let charsPerPos = 0;
  try {
    const j = JSON.parse(raw);
    count = Array.isArray(j.positions) ? j.positions.length : 0;
    after = (stages.normalizeDv(j, { categories: [], rates: [] }).positions || []).length;
    charsPerPos = count ? Math.round(raw.length / count) : 0;
  } catch (e) { console.log('JSON не разобрался:', e.message); }

  const outTok = Number(res.usage && res.usage.outputTokens) || 0;
  console.log(`ОТВЕТ: stop=${res.stopReason} | outTokens=${outTok} | симв=${raw.length} ` +
    `| позиций ${count} (после normalize ${after}) из ${ROWS} | ${((Date.now() - started) / 1000).toFixed(0)}s`);
  console.log(`символов на позицию при полном промпте: ${charsPerPos}`);
  if (count) {
    const tokPerPos = Math.round((outTok / count) * 10) / 10;
    console.log(`токенов на позицию (по usage): ${tokPerPos}`);
    console.log(`→ на порцию 46000*0.75 токенов влезает позиций: ${Math.floor(34500 / tokPerPos)}`);
  }
  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
