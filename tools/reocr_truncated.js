#!/usr/bin/env node
'use strict';
/**
 * Переобработка OCR-текстов, обрезанных старым лимитом 100 000.
 *
 * ── Почему ────────────────────────────────────────────────────────────────
 * До 10.11.2026 `tkp-parser` резал извлечённый текст на 100 000 символов.
 * Дефектная ведомость тендера 2138 — 187 987 символов и 673 позиции — в базу
 * записалась как 99 998 и 353 позиции. Из-за этого:
 *   • анализ видел половину ведомости;
 *   • ориентир (expected_rows) считался по обрезку, нарезка не включалась,
 *     ответ модели молча обрывался — и `stage/analyze` отдавал 0 позиций.
 *
 * Лимит давно поднят до 500 000, но уже сохранённые тексты никто не
 * перечитал. Этот скрипт читает ОРИГИНАЛ файла заново и обновляет ocr_text,
 * ocr_model, table_positions, table_source.
 *
 * ── Режимы ────────────────────────────────────────────────────────────────
 *   --dry-run   показать, что изменится (по умолчанию)
 *   --apply     записать в БД
 *   --tender=N  только один тендер
 *   --limit=N   не больше N документов за прогон
 *
 * Идемпотентен: документы, где файл даёт не больше текста, не трогаются.
 */
require('/var/www/asgard-crm/node_modules/dotenv').config({ path: '/var/www/asgard-crm/.env' });
const APP = '/var/www/asgard-crm';
const fs = require('fs');
const path = require('path');
const { Client } = require(APP + '/node_modules/pg');
const parser = require(APP + '/src/services/tkp-parser');

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith('--' + name));
  if (!hit) return null;
  const eq = hit.indexOf('=');
  return eq >= 0 ? hit.slice(eq + 1) : true;
};

const APPLY = arg('apply') === true || arg('apply') === 'true';
const TENDER = Number(arg('tender')) || null;
const LIMIT = Number(arg('limit')) || 100;
// Старый лимит: ровно 100 000 и чуть меньше — признак обрезки.
const TRUNC_MIN = 99990;
const TRUNC_MAX = 100000;
// Расти должно заметно, иначе это шум округления, а не потеря данных.
const GROWTH_RATIO = 1.02;

(async () => {
  const db = new Client({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 5432,
    user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME || 'asgard_crm'
  });
  await db.connect();

  const params = [TRUNC_MIN, TRUNC_MAX];
  let where = `WHERE LENGTH(ocr_text) BETWEEN $1 AND $2 AND ocr_model = 'text-extract'`;
  if (TENDER) { params.push(TENDER); where += ` AND tender_id = $${params.length}`; }
  params.push(LIMIT);

  const q = await db.query(`
    SELECT id, tender_id, original_name, download_url, LENGTH(ocr_text) AS chars
      FROM documents
      ${where}
     ORDER BY tender_id DESC, id DESC
     LIMIT $${params.length}`, params);

  console.log('режим: ' + (APPLY ? 'APPLY (пишу в БД)' : 'DRY-RUN (только показываю)'));
  console.log('кандидатов: ' + q.rows.length + (TENDER ? ' (тендер ' + TENDER + ')' : '') + '\n');

  let updated = 0, skipped = 0, noFile = 0, gained = 0;

  for (const d of q.rows) {
    const raw = String(d.download_url || '');
    // Два формата пути:
    //   /uploads/<...>              — архив тендера или прямая загрузка;
    //   /api/files/download/<uuid>  — файловое хранилище, физически uploads/<uuid>.<ext>.
    const rel = raw.replace(/^\//, '');
    const candidates = [
      path.join(APP, rel),
      // Хранилище: берём имя из URL и ищем в uploads с тем же расширением.
      path.join(APP, 'uploads', raw.replace(/^.*\//, ''))
    ];
    const abs = candidates.find((p) => fs.existsSync(p));
    if (!raw || !abs) {
      noFile += 1;
      console.log('  НЕТ ФАЙЛА  t' + d.tender_id + ' ' + d.original_name.slice(0, 50) + '  (' + raw.slice(0, 60) + ')');
      continue;
    }

    let res;
    try {
      const buf = fs.readFileSync(abs);
      res = await parser.extractTextOnly({ buf, originalName: d.original_name, allowOcr: false });
    } catch (e) {
      skipped += 1;
      console.log('  ОШИБКА    t' + d.tender_id + ' ' + d.original_name.slice(0, 44) + ' — ' + e.message);
      continue;
    }

    const text = String((res && res.text) || '');
    const grew = text.length > d.chars * GROWTH_RATIO;
    if (!grew) {
      skipped += 1;
      continue;
    }

    gained += text.length - d.chars;
    console.log('  t' + d.tender_id + ' id' + d.id + ' ' + d.original_name.slice(0, 44)
      + ' | ' + d.chars + ' → ' + text.length + ' (+' + (text.length - d.chars) + ')'
      + ' | позиций ' + (res.table_positions || 0));

    if (APPLY) {
      await db.query(`
        UPDATE documents
           SET ocr_text = $1,
               ocr_model = 'text-extract',
               table_positions = $2,
               table_source = $3,
               table_per_sheet = $4,
               ocr_status = 'done',
               ocr_error = NULL,
               updated_at = NOW()
         WHERE id = $5`,
        [text, Number(res.table_positions) || 0, res.table_source || null,
          res.table_per_sheet ? JSON.stringify(res.table_per_sheet) : null, d.id]);
    }
    updated += 1;
  }

  await db.end();

  console.log('\nитог: обновлено ' + updated + ', пропущено ' + skipped
    + ', без файла ' + noFile + ', прирост ' + gained + ' симв');
  if (!APPLY) console.log('это был dry-run — для записи добавьте --apply');
})();
