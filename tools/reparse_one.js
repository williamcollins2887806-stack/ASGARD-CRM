#!/usr/bin/env node
'use strict';
/** Перечитать один документ новым парсером и записать в БД. */
require('/var/www/asgard-crm/node_modules/dotenv').config({ path: '/var/www/asgard-crm/.env' });
const APP = '/var/www/asgard-crm';
const fs = require('fs');
const { Client } = require(APP + '/node_modules/pg');
const parser = require(APP + '/src/services/tkp-parser');

const ID = Number(process.argv[2]);

(async () => {
  const db = new Client({
    host: 'localhost', port: 5432, user: 'asgard',
    password: process.env.DB_PASSWORD || '123456789',
    database: process.env.DB_NAME || 'asgard_crm'
  });
  await db.connect();
  const q = await db.query('SELECT id, original_name, download_url FROM documents WHERE id = $1', [ID]);
  const d = q.rows[0];
  if (!d) { console.log('нет документа'); process.exit(1); }

  const raw = String(d.download_url || '');
  // Два формата пути: /uploads/... и /api/files/download/<uuid> (физически uploads/<uuid>.<ext>).
  const candidates = [
    APP + '/' + raw.replace(/^\//, ''),
    APP + '/uploads/' + raw.replace(/^.*\//, '')
  ];
  const abs = candidates.find((p) => fs.existsSync(p));
  if (!abs) { console.log('нет файла, пробовали:', candidates.join(' | ')); process.exit(1); }

  const buf = fs.readFileSync(abs);
  console.log('файл:', Math.round(buf.length / 1024), 'KB —', d.original_name);

  const r = await parser.extractTextOnly({ buf, originalName: d.original_name, allowOcr: false });
  const text = String(r.text || '');
  console.log('текст:', text.length, 'симв | позиций:', r.table_positions, '| source:', r.table_source);

  const pos = (r.structure && Array.isArray(r.structure.positions)) ? r.structure.positions : [];
  const withPeriod = pos.filter((p) => p.period).length;
  const withLen = pos.filter((p) => Number(p.length_m) > 0).length;
  console.log('позиций в структуре:', pos.length, '| с периодом:', withPeriod, '| с длиной:', withLen);
  if (pos.length) {
    const p0 = pos[0];
    console.log('пример: name=' + String(p0.name || '').slice(0, 34)
      + ' | period=' + JSON.stringify(p0.period)
      + ' | length_m=' + p0.length_m + ' | volume=' + p0.volume);
  }

  await db.query(
    `UPDATE documents SET ocr_text = $1, table_positions = $2, table_source = $3,
            table_per_sheet = $4, updated_at = NOW() WHERE id = $5`,
    [text, r.table_positions || 0, r.table_source || null,
      r.table_per_sheet ? JSON.stringify(r.table_per_sheet) : null, ID]
  );
  console.log('БД обновлена');
  await db.end();
})();
