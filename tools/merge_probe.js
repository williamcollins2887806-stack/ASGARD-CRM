/**
 * Проверка гипотезы: mergeChunkPositions схлопывает РАЗНЫЕ позиции.
 *
 * Считает, сколько строк ведомости 2138 имеют одинаковый name|volume|unit,
 * но различаются цехом/периодом. Если таких много — текущий ключ склейки
 * теряет реальные позиции.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/merge_probe.js
 */
const APP = '/var/www/asgard-crm';
process.chdir(APP);
const { Pool } = require(APP + '/node_modules/pg');
const XLSX = require(APP + '/node_modules/xlsx');
const fs = require('fs');
const es = require(APP + '/src/services/excel-structure');

const pool = new Pool({
  host: 'localhost', user: 'asgard',
  password: process.env.DB_PASSWORD || '123456789',
  database: 'asgard_crm', max: 2
});

function keyOld(p) {
  return [String(p.name || '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 160),
    p.volume == null ? '—' : String(p.volume),
    String(p.unit || '').toLowerCase().trim()].join('|');
}
function keyNew(p) {
  return keyOld(p) + '|' + String(p.zone || '').toLowerCase().trim()
    + '|' + String(p.period || '').toLowerCase().replace(/\s+/g, ' ').trim()
    + '|' + String(p.clean_count || '');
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
  const list = parsed.positions;
  console.log('строк в ведомости:', list.length);

  const uniqOld = new Set(list.map(keyOld));
  const uniqNew = new Set(list.map(keyNew));
  console.log('уникальных по СТАРОМУ ключу (name|vol|unit):', uniqOld.size);
  console.log('уникальных по НОВОМУ ключу (+цех+период+чистки):', uniqNew.size);
  console.log('ПОТЕРЯ при старом ключе:', list.length - uniqOld.size, 'позиций');
  console.log('потерь при новом ключе:', list.length - uniqNew.size);

  // Примеры схлопывания: одно имя+объём, разные цеха/периоды.
  const groups = new Map();
  for (const p of list) {
    const k = keyOld(p);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const collapsed = [...groups.entries()].filter(([, v]) => v.length > 1)
    .sort((a, b) => b[1].length - a[1].length);
  console.log('\nгрупп со схлопыванием:', collapsed.length);
  for (const [k, v] of collapsed.slice(0, 4)) {
    console.log(`\n  ключ: ${k.slice(0, 90)}`);
    console.log(`  строк ${v.length}; цеха: ${[...new Set(v.map((x) => x.zone))].join(', ')}`);
    console.log(`  периоды: ${[...new Set(v.map((x) => x.period))].slice(0, 5).join(' | ')}`);
    console.log(`  чистки: ${[...new Set(v.map((x) => x.clean_count))].join(', ')}`);
  }

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
