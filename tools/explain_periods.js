#!/usr/bin/env node
'use strict';
/** Периоды и кратность в карточке #2138. */
const { Pool } = require('/var/www/asgard-crm/node_modules/pg');
const p = new Pool({
  host: 'localhost', user: 'asgard', password: '123456789',
  database: 'asgard_crm', max: 2
});

(async () => {
  const r = await p.query(
    'SELECT report_json FROM tender_rp_reviews WHERE tender_id = 2138 ORDER BY id DESC LIMIT 1');
  const rj = r.rows[0].report_json || {};
  const pos = rj.dv_positions || [];

  const per = new Set(pos.map((x) => String(x.period || '').trim()).filter(Boolean));
  console.log('позиций:', pos.length);
  console.log('уникальных периодов:', per.size);

  const cc = new Map();
  for (const x of pos) {
    const k = String(x.clean_count == null ? 'null' : x.clean_count);
    cc.set(k, (cc.get(k) || 0) + 1);
  }
  console.log('кратность:', JSON.stringify([...cc.entries()].sort()));

  const tot = pos.reduce((s, x) => s + (Number(x.clean_count) || 1), 0);
  console.log('проходов с учётом кратности:', tot);

  // Сколько строк в исходных файлах (все листы, все файлы без дедупа)
  console.log('\nбез нормы: ', pos.filter((x) => !(Number(x.mh) > 0)).length);
  const noNorm = pos.filter((x) => !(Number(x.mh) > 0));
  const byCat = new Map();
  for (const x of noNorm) {
    const k = String(x.category_code || 'нет') + '.' + String(x.method_code || 'нет');
    byCat.set(k, (byCat.get(k) || 0) + 1);
  }
  console.log('без нормы по категориям:', JSON.stringify([...byCat.entries()].sort((a, b) => b[1] - a[1])));

  await p.end();
})().catch(async (e) => {
  console.log('FAIL', e.message);
  try { await p.end(); } catch (_) {}
  process.exit(1);
});
