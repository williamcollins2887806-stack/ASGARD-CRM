/**
 * Прямой замер: шлём ПОЛНУЮ порцию (164 строки) ТЕМ ЖЕ текстом, что в конвейере
 * (structureLine), и считаем, сколько позиций модель вернула.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/chunk_full.js [N]
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');
const XLSX = require(APP + '/node_modules/xlsx');
const fs = require('fs');
const es = require(APP + '/src/services/excel-structure');
const aiProvider = require(APP + '/src/services/ai-provider');
const stages = require(APP + '/src/services/mimir-tender-stages');

const IDX = Number(process.argv[2] || 1) - 1;
const pool = new Pool({
  host: 'localhost', user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm', max: 2
});

function structureLine(it) {
  const o = it || {};
  return [
    o.name || '—',
    o.volume != null ? String(o.volume) : '—',
    o.unit || '—',
    o.zone || '—',
    o.fouling || '—',
    o.period || '—',
    o.clean_count != null ? String(o.clean_count) : '—'
  ].join(' | ');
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

  const CH = 164;
  const from = IDX * CH;
  const slice = parsed.positions.slice(from, from + CH);
  const text = slice.map(structureLine).join('\n');
  console.log(`порция ${IDX + 1}: строк ${slice.length} | текст ${text.length} симв.`);

  const res = await aiProvider.complete({
    system: 'Ты переносишь строки таблицы в JSON. Верни ТОЛЬКО JSON: '
      + '{"positions":[{"name":"...","volume":0,"unit":"...","zone":"...",'
      + '"period":"...","clean_count":1,"objects":[],"tech_equip":""}]}',
    messages: [{
      role: 'user',
      content: 'Перенеси ВСЕ строки этой порции таблицы в JSON — по одной позиции на строку. '
        + 'Ничего не суммируй, ничего не пропускай. Порция: формы, строки '
        + `${from + 1}–${from + slice.length}.\n\n` + text
    }],
    maxTokens: 32000,
    temperature: 0,
    expectJson: true,
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });

  const raw = String(res.text || '');
  const j = JSON.parse(raw);
  const rawCount = Array.isArray(j.positions) ? j.positions.length : 0;
  const dv = stages.normalizeDv(j, { categories: [], rates: [] });
  const after = (dv.positions || []).length;
  console.log(`ОТВЕТ: stop=${res.stopReason} | outputTokens=${res.usage && res.usage.outputTokens} ` +
    `| в JSON ${rawCount} | после normalizeDv ${after} | строк было ${slice.length}`);
  console.log(`ПОТЕРЯ: ${slice.length - after}`);

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
