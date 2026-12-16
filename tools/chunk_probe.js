/**
 * Сравнивает, ЧТО ушло в порцию и ЧТО модель вернула.
 *
 * Берёт те же данные, режет тем же chunker'ом, шлёт ОДНУ порцию модели и
 * сравнивает: сколько строк было, сколько позиций вернулось, какие строки
 * потеряны. Это прямой замер поведения модели, а не догадка.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/chunk_probe.js [номер порции]
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');
const XLSX = require(APP + '/node_modules/xlsx');
const fs = require('fs');
const es = require(APP + '/src/services/excel-structure');
const aiProvider = require(APP + '/src/services/ai-provider');

const CHUNK_INDEX = Number(process.argv[2] || 1) - 1;

const pool = new Pool({
  host: 'localhost', user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm', max: 2
});

function structureLine(p) {
  const bits = [
    `наименование: ${p.name}`,
    p.volume != null ? `объём: ${p.volume}` : null,
    p.unit ? `ед: ${p.unit}` : null,
    p.zone ? `цех: ${p.zone}` : null,
    p.fouling ? `отложения: ${p.fouling}` : null,
    p.period ? `период: ${p.period}` : null,
    p.clean_count ? `чисток: ${p.clean_count}` : null,
    p.mh ? `чел·ч: ${p.mh}` : null
  ].filter(Boolean);
  return bits.join(' | ');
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
  if (!parsed) { console.log('нет файла'); await pool.end(); return; }

  const CH = 164;
  const from = CHUNK_INDEX * CH;
  const slice = parsed.positions.slice(from, from + CH);
  const text = slice.map(structureLine).join('\n');
  console.log(`порция ${CHUNK_INDEX + 1}: строк ${slice.length}, текст ${text.length} симв.`);
  console.log('первые 3 строки порции:');
  console.log(text.split('\n').slice(0, 3).map((l) => '  ' + l.slice(0, 150)).join('\n'));

  const expectedPositions = Math.ceil(slice.length * 1.15);
  const budget = require(APP + '/src/services/ai-call-budget');
  const limit = budget.outputLimit({ expectedPositions, model: 'deepseek/deepseek-v4.1-flash-1017' }).limit;
  console.log('лимит выхода для порции:', limit, '| ожидаем позиций:', expectedPositions);

  const started = Date.now();
  const res = await aiProvider.complete({
    system: 'Ты переносишь строки таблицы в JSON. Верни только JSON: {"positions":[...]}',
    messages: [{
      role: 'user',
      content: 'Перенеси ВСЕ строки этой порции таблицы в JSON — по одной позиции на строку. '
        + 'Ничего не суммируй, ничего не пропускай.\n\n' + text
    }],
    maxTokens: limit,
    temperature: 0,
    expectJson: true,
    model: 'deepseek/deepseek-v4.1-flash-1017'
  });

  const raw = String((res && res.text) || '');
  const reason = String((res && res.stopReason) || '?');
  const outTok = Number(res && res.usage && res.usage.outputTokens) || 0;
  let got = 0;
  try {
    const j = JSON.parse(raw);
    got = Array.isArray(j.positions) ? j.positions.length : 0;
  } catch (_) {
    const m = raw.match(/"name"\s*:/g);
    got = m ? m.length : 0;
  }
  console.log(`\nОТВЕТ: stopReason=${reason} | outputTokens=${outTok} | симв=${raw.length} | `
    + `позиций=${got} | ${((Date.now() - started) / 1000).toFixed(0)}s`);
  console.log(`ПОТЕРЯНО: ${slice.length - got} строк из ${slice.length}`);

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
