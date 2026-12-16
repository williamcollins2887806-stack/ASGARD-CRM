/**
 * Что реально уходит в порцию и сколько там строк с объёмом.
 *
 * Берёт ведомость 2138, режет на порции текущим алгоритмом и печатает:
 * строк в порции, из них с объёмом, размер текста. Нужно, чтобы понять,
 * почему модель отдаёт 54 позиции из 164 строк.
 *
 * Запуск: cd /var/www/asgard-crm && DB_PASSWORD=... node /tmp/chunk-inspect.js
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

  const list = parsed.positions;
  console.log('позиций в ведомости:', list.length);
  const withVol = list.filter((x) => Number(x.volume) > 0);
  console.log('из них с объёмом:', withVol.length);
  console.log('без объёма:', list.length - withVol.length);

  const CH = 164;
  for (let i = 0; i < list.length; i += CH) {
    const slice = list.slice(i, i + CH);
    const vol = slice.filter((x) => Number(x.volume) > 0).length;
    const chars = slice.reduce((s, x) => s + String(x.name || '').length, 0);
    console.log(`порция ${i / CH + 1}: строк ${slice.length} | с объёмом ${vol} | `
      + `Σ длины наименований ${chars} | средняя ${Math.round(chars / slice.length)} симв.`);
  }

  console.log('\nпример строки (как уходит в порцию):');
  const s = list[0];
  console.log(JSON.stringify({
    sheet: s.sheet, row: s.row, name: s.name, volume: s.volume, unit: s.unit,
    zone: s.zone, fouling: s.fouling, period: s.period, clean_count: s.clean_count,
    dn_mm: s.dn_mm, tubes: s.tubes, length_m: s.length_m, mh: s.mh
  }, null, 1).slice(0, 700));

  await pool.end();
})().catch(async (e) => {
  console.log('FAIL', e.message, (e.stack || '').split('\n')[1]);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
