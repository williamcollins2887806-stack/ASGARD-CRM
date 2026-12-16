/**
 * Проверка рантайм-детекта обрыва: можно ли НАДЁЖНО понять, что порция была
 * велика, по ответу провайдера? Смотрим, что приходит при разных пределах.
 *
 * Гипотеза: finish_reason='length' + пустой/битый JSON = обрыв, надо
 * уменьшить порцию и повторить. Проверяем, что сигнал различим.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/detect_probe.js
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');
const XLSX = require(APP + '/node_modules/xlsx');
const fs = require('fs');
const es = require(APP + '/src/services/excel-structure');
const aiProvider = require(APP + '/src/services/ai-provider');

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

async function tryCall(text, maxTokens, system) {
  const started = Date.now();
  const res = await aiProvider.complete({
    system,
    messages: [{ role: 'user', content: 'Перенеси ВСЕ строки в JSON, по позиции на строку.\n\n' + text }],
    maxTokens,
    temperature: 0,
    responseFormat: { type: 'json_object' },
    reasoning: { enabled: false },
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });
  const raw = String(res.text || '');
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (_) { parsed = null; }
  const count = parsed && Array.isArray(parsed.positions) ? parsed.positions.length : 0;
  return {
    maxTokens,
    stop: String(res.stopReason || '?'),
    outTok: Number(res.usage && res.usage.outputTokens) || 0,
    chars: raw.length,
    count,
    jsonOk: !!parsed,
    secs: Math.round((Date.now() - started) / 1000)
  };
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
  const slice = parsed.positions.slice(0, 200);
  const text = slice.map(structureLine).join('\n');
  const shortSys = 'Ты переносишь строки в JSON. Верни только {"positions":[...]}.';
  console.log('пробуем 200 строк текста:', text.length, 'симв.');
  console.log('строк:', slice.length);

  for (const mt of [4000, 8000, 12000, 20000, 40000]) {
    try {
      const r = await tryCall(text, mt, shortSys);
      console.log(`max=${String(mt).padEnd(6)} stop=${r.stop.padEnd(6)} out=${String(r.outTok).padEnd(6)} ` +
        `симв=${String(r.chars).padEnd(7)} позиций=${String(r.count).padEnd(4)} jsonOk=${r.jsonOk} ${r.secs}s`);
    } catch (e) {
      console.log(`max=${mt} ОШИБКА ${e.message.slice(0, 100)}`);
    }
  }
  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
