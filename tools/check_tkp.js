'use strict';
/** Проверка готовых ТКП: что реально в PDF, можно ли отправлять. */
const APP = '/var/www/asgard-crm';
require(APP + '/node_modules/dotenv').config({ path: APP + '/.env' });
const fs = require('fs');
const path = require('path');
const { Client } = require(APP + '/node_modules/pg');
const pdfParse = require(APP + '/node_modules/pdf-parse');

const IDS = (process.argv[2] || '3124,3125,3126,3127').split(',').map(Number);
const OUT = '/tmp/tkp_check.txt';

(async () => {
  const db = new Client({ host: 'localhost', user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await db.connect();
  const out = [];
  const UP = process.env.UPLOAD_DIR || path.join(APP, 'uploads');

  for (const id of IDS) {
    out.push('');
    out.push('════ ТКП #' + id + ' ════');
    const t = (await db.query(
      `SELECT id, subject, status, total_sum, final_sum, pdf_path,
              jsonb_array_length(COALESCE(items->'items','[]'::jsonb)) n,
              items->'tech' tech
         FROM tkp WHERE id=$1`, [id]
    )).rows[0];
    if (!t) { out.push('  НЕТ'); continue; }
    out.push('  ' + String(t.subject || '').slice(0, 80));
    out.push('  статус=' + t.status + ' | без НДС=' + Math.round(t.total_sum)
      + ' | с НДС=' + Math.round(t.final_sum) + ' | позиций=' + t.n);

    const tech = t.tech || {};
    const crew = Array.isArray(tech.crew) ? tech.crew : [];
    const mtr = Array.isArray(tech.mtr) ? tech.mtr : [];
    out.push('  бригада: ' + (crew.length ? crew.map((c) => c.role + '×' + c.count).join(', ') : '(нет)'));
    out.push('  МТР: ' + mtr.length + ' | срок: ' + (tech.work_days || '—') + ' дн'
      + ' | чел·ч: ' + (tech.man_hours || '—'));

    if (!t.pdf_path) { out.push('  ❌ PDF НЕТ'); continue; }
    const abs = path.join(UP, String(t.pdf_path).replace(/^\/?uploads\//, ''));
    if (!fs.existsSync(abs)) { out.push('  ❌ файл PDF не найден: ' + abs); continue; }
    const d = await pdfParse(fs.readFileSync(abs));
    const txt = String(d.text || '');
    const zero = (txt.match(/0[.,]00/g) || []).length;
    out.push('  PDF: ' + d.numpages + ' стр, ' + txt.length + ' симв, нулей ' + zero
      + (zero === 0 ? ' ✅' : ' ❌'));
    out.push('  «Организация работ»: ' + (/Организация работ/i.test(txt) ? 'есть ✅' : 'НЕТ ⚠'));
    out.push('  НДС: ' + (/22\s*%/.test(txt) ? 'есть ✅' : 'НЕТ ❌'));
    out.push('  заглушек: ' + (txt.match(/TBD|уточнит|пример|TODO/gi) || []).length);
    // Первые работы
    const i = txt.indexOf('1');
    out.push('  фрагмент: ' + txt.slice(0, 180).replace(/\n/g, ' '));
  }
  fs.writeFileSync(OUT, out.join('\n'));
  await db.end();
})().catch((e) => fs.writeFileSync(OUT, 'FATAL ' + e.message + '\n' + e.stack));
