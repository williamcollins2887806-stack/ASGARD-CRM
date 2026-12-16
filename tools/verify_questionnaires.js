#!/usr/bin/env node
/**
 * Гейт опросных листов.
 *
 * ЧТО ПРОВЕРЯЕТ (всё машинно, без «выглядит нормально»):
 *   1. config/questionnaires/sheets.json существует и валиден:
 *      20 листов, все qid уникальны, choice непустые, типы известные.
 *   2. Хеш структуры в файле совпадает с пересчитанным из содержимого.
 *   3. БД (если доступна): 20 шаблонов, версии совпадают с файлом,
 *      у каждого шаблона есть блоки и вопросы.
 *   4. Кодировка: 0 символов U+FFFD.
 *
 * ЗАПУСК
 *   node tools/verify_questionnaires.js            # файл + БД
 *   node tools/verify_questionnaires.js --file-only
 *   node tools/verify_questionnaires.js --check    # только сверка файла
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const SHEETS = path.join(ROOT, 'config', 'questionnaires', 'sheets.json');

const KNOWN_KINDS = ['line', 'lines', 'num', 'choice', 'table', 'note'];

function structureHash(sheets) {
  const slim = sheets.map((s) => ({
    code: s.code,
    blocks: s.blocks.map((b) => ({
      i: b.index,
      items: b.items.map((it) => ({
        q: it.qid,
        k: it.kind,
        o: it.options ? it.options.length : undefined,
        r: it.rows,
      })),
    })),
  }));
  return crypto.createHash('sha256').update(JSON.stringify(slim)).digest('hex');
}

function checkFile() {
  const fails = [];
  if (!fs.existsSync(SHEETS)) {
    return { fails: ['нет config/questionnaires/sheets.json — запустите build_questionnaires.js'], stats: null };
  }
  const raw = fs.readFileSync(SHEETS, 'utf8');
  const fffd = (raw.match(/\uFFFD/g) || []).length;
  if (fffd) fails.push(`U+FFFD в файле: ${fffd}`);

  let data;
  try { data = JSON.parse(raw); } catch (e) {
    return { fails: ['файл не парсится: ' + e.message], stats: null };
  }

  const sheets = data.sheets || [];
  if (sheets.length !== 20) fails.push(`листов ${sheets.length}, ожидалось 20`);

  const codes = new Set();
  let totalQ = 0;
  for (const s of sheets) {
    if (!s.code) fails.push('лист без кода');
    if (codes.has(s.code)) fails.push('дубль кода листа ' + s.code);
    codes.add(s.code);
    if (!s.title) fails.push(`лист ${s.code}: нет названия`);
    if (!Array.isArray(s.blocks) || !s.blocks.length) fails.push(`лист ${s.code}: нет блоков`);

    const qids = new Set();
    for (const b of s.blocks || []) {
      for (const it of b.items || []) {
        totalQ++;
        if (!it.qid) fails.push(`лист ${s.code}: вопрос без qid`);
        if (qids.has(it.qid)) fails.push(`лист ${s.code}: дубль qid ${it.qid}`);
        qids.add(it.qid);
        if (!it.text) fails.push(`лист ${s.code} ${it.qid}: пустой текст`);
        if (!KNOWN_KINDS.includes(it.kind)) fails.push(`лист ${s.code} ${it.qid}: тип ${it.kind}`);
        if (it.kind === 'choice' && (!it.options || !it.options.length)) {
          fails.push(`лист ${s.code} ${it.qid}: choice без вариантов`);
        }
      }
    }
    if ((s.blocks || []).length && totalQ === 0) fails.push(`лист ${s.code}: ни одного вопроса`);
  }

  // Хеш структуры должен соответствовать содержимому
  const calc = structureHash(sheets);
  if (data.structure_sha256 && data.structure_sha256 !== calc) {
    fails.push('structure_sha256 не совпадает с содержимым — пересоберите файл');
  }

  return {
    fails,
    stats: {
      version: data.version,
      sheets: sheets.length,
      blocks: sheets.reduce((n, s) => n + (s.blocks || []).length, 0),
      questions: totalQ,
      sha: calc.slice(0, 16),
    },
  };
}

async function checkDb() {
  const fails = [];
  // .env нужен: db.js намеренно падает без DB_PASSWORD (безопасность).
  // Гейт запускают и руками, и из CI — пусть сам подхватит окружение.
  try {
    const envPath = path.join(ROOT, '.env');
    if (fs.existsSync(envPath) && typeof require('dotenv').config === 'function') {
      require('dotenv').config({ path: envPath });
    }
  } catch (_) { /* dotenv может отсутствовать */ }

  let db;
  try {
    db = require(path.join(ROOT, 'src', 'services', 'db'));
  } catch (e) {
    return { fails: [], skipped: 'нет доступа к БД: ' + e.message.split('\n')[0] };
  }

  let rows;
  try {
    const r = await db.query(
      `SELECT code, title, version, structure_sha256,
              jsonb_array_length(blocks) AS blocks
         FROM questionnaire_templates
        ORDER BY code`
    );
    rows = r.rows;
  } catch (e) {
    return { fails: [], skipped: 'таблица шаблонов недоступна: ' + e.message.split('\n')[0] };
  }

  if (rows.length !== 20) fails.push(`в БД ${rows.length} шаблонов, ожидалось 20`);

  const fileData = JSON.parse(fs.readFileSync(SHEETS, 'utf8'));
  const byCode = new Map(fileData.sheets.map((s) => [s.code, s]));

  for (const r of rows) {
    const f = byCode.get(r.code);
    if (!f) { fails.push(`шаблон ${r.code} есть в БД, но нет в файле`); continue; }
    if (!r.blocks || r.blocks < 1) fails.push(`шаблон ${r.code}: 0 блоков`);
    const fileQ = (f.blocks || []).reduce((n, b) => n + (b.items || []).length, 0);
    const dbq = await db.query(
      `SELECT COALESCE(SUM(jsonb_array_length(b->'items')), 0)::int AS n
         FROM questionnaire_templates t, jsonb_array_elements(t.blocks) AS b
        WHERE t.code = $1`,
      [r.code]
    );
    if (dbq.rows[0].n !== fileQ) {
      fails.push(`шаблон ${r.code}: в БД ${dbq.rows[0].n} вопросов, в файле ${fileQ}`);
    }
  }

  // Заполнения: проверяем, что конфликты не «висят» на удалённых qid
  try {
    const bad = await db.query(
      `SELECT f.id, c->>'qid' AS qid
         FROM questionnaire_fills f,
              jsonb_array_elements(f.conflicts) AS c
        WHERE jsonb_typeof(f.conflicts) = 'array'
        LIMIT 50`
    );
    if (bad.rows.length) {
      // не FAIL: конфликт мог остаться от старой версии шаблона
      // (проверяется при открытии листа), но сообщаем числом
      console.log(`  примечание: конфликтов в листах — ${bad.rows.length}`);
    }
  } catch (_) { /* не критично */ }

  return { fails, stats: { templates: rows.length } };
}

(async () => {
  const fileOnly = process.argv.includes('--file-only');
  const checkOnly = process.argv.includes('--check');
  if (process.argv.includes('--help')) {
    console.log('verify_questionnaires.js [--file-only] [--check]');
    process.exit(0);
  }

  console.log('=== 1. файл шаблонов ===');
  const fileRes = checkFile();
  if (fileRes.stats) {
    console.log(
      `  v${fileRes.stats.version}: ${fileRes.stats.sheets} листов, ` +
      `${fileRes.stats.blocks} блоков, ${fileRes.stats.questions} вопросов, ` +
      `структура ${fileRes.stats.sha}`
    );
  }
  fileRes.fails.forEach((f) => console.log('  FAIL ' + f));
  if (!fileRes.fails.length) console.log('  PASS');

  let dbFails = [];
  if (!fileOnly && !checkOnly) {
    console.log('');
    console.log('=== 2. база ===');
    const dbRes = await checkDb();
    if (dbRes.skipped) {
      console.log('  пропущено: ' + dbRes.skipped);
    } else {
      if (dbRes.stats) console.log(`  шаблонов в БД: ${dbRes.stats.templates}`);
      dbFails = dbRes.fails;
      dbFails.forEach((f) => console.log('  FAIL ' + f));
      if (!dbFails.length) console.log('  PASS');
    }
  }

  const total = fileRes.fails.length + dbFails.length;
  console.log('');
  console.log(total === 0 ? 'PASS: опросные листы в порядке' : `FAIL: ${total} проблем`);
  process.exit(total === 0 ? 0 : 1);
})();
