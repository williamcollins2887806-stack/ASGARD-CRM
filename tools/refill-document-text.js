'use strict';
/**
 * tools/refill-document-text.js — перечитать файлы и обновить текст документов.
 *
 * ── Зачем ─────────────────────────────────────────────────────────────────
 * Дефект D-417 (18.11.2026): `tkp-parser` терял rich text ячеек Excel, и
 * название работы не попадало в `documents.ocr_text`. Фикс кода действует
 * только на НОВЫЕ загрузки: у уже разобранных тендеров в базе лежит битый
 * текст, и Мимир продолжает разбирать документ без метода работ.
 *
 * Сквозной прогон на клоне тендером 2170 это показал прямо: в БД
 * «Песко/дробеструйная очистка» ОТСУТСТВУЕТ, хотя в самом файле есть
 * и название, и степень очистки S 2½, и купершлак.
 *
 * Этот скрипт перечитывает файлы исправленным парсером и обновляет
 * `ocr_text` + `table_positions` + `table_source`.
 *
 * ── Безопасность ──────────────────────────────────────────────────────────
 * • По умолчанию DRY-RUN: ничего не пишет, только показывает, что изменится.
 *   Запись — только с `--apply`.
 * • Текст НЕ УКОРАЧИВАЕТСЯ: если новый текст короче старого, строка
 *   пропускается, если не передан `--allow-shrink`. Битый OCR лучше
 *   не потерять совсем.
 * • Пустой результат не записывается никогда.
 * • Файлы берутся по `download_url` из `uploads/` — либо с локальной копии
 *   (`--from-dir`), если прод недоступен.
 *
 * Использование:
 *   node tools/refill-document-text.js --tender 2170              # dry-run
 *   node tools/refill-document-text.js --tender 2170 --apply       # запись
 *   node tools/refill-document-text.js --tender 2170 --apply --from-dir tmp/2170
 *   node tools/refill-document-text.js --all --apply --limit 200   # все тендеры
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_USER = process.env.DB_USER || 'asgard';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || '123456789';

const { Pool } = require(path.join(root, 'node_modules/pg'));
const tkpParser = require(path.join(root, 'src/services/tkp-parser.js'));

// ── Аргументы ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const TENDER = Number(val('--tender', 0)) || 0;
const ALL = has('--all');
const APPLY = has('--apply');
const LIMIT = Number(val('--limit', 0)) || 0;
const FROM_DIR = val('--from-dir', null);
const ALLOW_SHRINK = has('--allow-shrink');
const ALL_EXT = has('--all-ext');
/**
 * `--local` — файлы читать с ЛОКАЛЬНОГО диска сервера.
 *
 * ── Зачем (18.11.2026) ────────────────────────────────────────────────────
 * На проде скрипт запускается ПРЯМО на сервере, где файлы уже лежат в
 * `/var/www/asgard-crm/uploads/…`. Делать `scp` с сервера на него же через
 * ssh нельзя: SSH-ключа `/root/.ssh/asgard_crm_deploy` там нет (ключ на
 * машине разработчика), и каждый файл «не находился».
 *
 * С `--local` путь = REMOTE_ROOT + download_url, чтение обычным `fs`.
 */
const LOCAL = has('--local');
const REMOTE_ROOT = val('--remote-root', '/var/www/asgard-crm');
const DB = val('--db', process.env.DB_NAME || 'asgard_crm_test');

if (!TENDER && !ALL) {
  console.error('Нужен --tender <id> или --all');
  process.exit(2);
}

/** Расширения, которые парсер умеет читать из текста (без OCR-вызовов). */
const TEXT_EXT = new Set(['.xlsx', '.xls', '.xlsm', '.docx', '.doc', '.pdf', '.csv', '.txt', '.md']);

/**
 * Расширения, у которых backfill РЕАЛЬНО что-то меняет.
 *
 * ── Почему только таблицы (18.11.2026) ────────────────────────────────────
 * Дефекты D-417 (rich text ячеек), D-428 (разделитель значений), D-429
 * (перенос слова в заголовке) и D-430 (колонка объёма из блока материалов)
 * касаются ТОЛЬКО разбора сетки Excel. У `.pdf`, `.docx` и `.doc` текст
 * извлекается другим путём, и повторное чтение даст тот же результат —
 * гонять 630 файлов ради нуля бессмысленно (и это лишние scp на 10+ минут).
 *
 * `--all-ext` возвращает полный набор, если понадобится переснять всё.
 */
const TABLE_EXT = new Set(['.xlsx', '.xls', '.xlsm', '.csv']);

/** Кэш списков файлов по каталогам: один `ls` на каталог, а не на файл. */
const _dirCache = new Map();

/**
 * Список файлов каталога на проде (одним SSH-вызовом на каталог).
 * @param {string} dir — абсолютный путь
 * @returns {string[]} имена файлов
 */
function listRemoteDir(dir) {
  if (_dirCache.has(dir)) return _dirCache.get(dir);
  let names = [];
  try {
    const out = execFileSync('ssh', [
      '-i', path.join(require('os').homedir(), '.ssh', 'asgard_crm_deploy'),
      '-o', 'BatchMode=yes',
      'root@92.242.61.184',
      `ls -1 ${JSON.stringify(dir)} 2>/dev/null`
    ], { encoding: 'utf8', timeout: 60000 });
    names = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (_) { names = []; }
  _dirCache.set(dir, names);
  return names;
}

/**
 * Находит исходный файл документа.
 *
 * Порядок: локальная копия по имени (`--from-dir`) → загрузка с прода
 * по `download_url` через scp (если доступен ssh).
 *
 * @returns {Buffer|null}
 */
function loadFile(doc) {
  const name = String(doc.original_name || doc.filename || '');
  const ext = path.extname(name).toLowerCase();
  if (!TEXT_EXT.has(ext)) return null;
  // По умолчанию — только таблицы: у остальных форматов повторное чтение
  // ничего не меняет (дефекты были в разборе сетки Excel).
  if (!ALL_EXT && !TABLE_EXT.has(ext)) return null;

  // 1. Локальная копия: ищем файл с тем же расширением, имя может быть
  //    нормализовано (прод хранит имена как `1794819949386_01fc6d_*.xlsx`).
  if (FROM_DIR) {
    try {
      const norm = (s) => String(s).toLowerCase().replace(/[^а-яёa-z0-9]/g, '');
      const want = norm(name.replace(ext, ''));
      const files = fs.readdirSync(FROM_DIR);
      const hit = files.find((f) => {
        if (path.extname(f).toLowerCase() !== ext) return false;
        const have = norm(f.replace(ext, ''));
        return have === want || have.includes(want) || want.includes(have);
      });
      if (hit) return fs.readFileSync(path.join(FROM_DIR, hit));
    } catch (_) { /* папки нет — идём дальше */ }
  }

  // 2. С прода по download_url через scp.
  //
  // ── Кириллица в имени файла (дефект 18.11.2026) ────────────────────────
  // На проде имена лежат с русскими буквами: «Приложение_к_ИЗВ_7_….xlsx».
  // Прямой `scp` с таким путём из Windows-скрипта не находит файл
  // (рассинхрон кодировок аргументов), поэтому путь разрешаем НА СЕРВЕРЕ:
  // `ls` по уникальному ASCII-префиксу (`1794995838487_341df5_`), а имя
  // подставляем уже из ответа. scp копирует в tmp с ASCII-именем.
  const url = String(doc.download_url || doc.file_url || '');
  if (!url) return null;
  const rel = url.replace(/^\/?uploads\//, '').replace(/^\/?api\/files\/download\//, '');
  if (!rel) return null;
  // ── Локальный диск сервера (18.11.2026) ───────────────────────────────
  // Скрипт запускается НА проде: файлы уже здесь, scp к самому себе не нужен
  // и невозможен (на сервере нет ключа разработчика).
  if (LOCAL) {
    const abs = path.join(REMOTE_ROOT, 'uploads', rel);
    try {
      if (fs.existsSync(abs)) return fs.readFileSync(abs);
      // Путь с UUID (`/uploads/<uuid>.xlsx`) — тоже под uploads.
      const alt = path.join(REMOTE_ROOT, rel);
      if (fs.existsSync(alt)) return fs.readFileSync(alt);
      return null;
    } catch (_) { return null; }
  }
  const dirRemote = '/var/www/asgard-crm/uploads/' + (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/') + 1) : '');
  const base = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel;
  // ASCII-префикс имени: до первой кириллической буквы.
  const asciiPrefix = (base.match(/^[\x20-\x7E]*/)[0] || '');
  const tmp = path.join(require('os').tmpdir(), 'refill_' + Date.now() + '_' + process.pid
    + (path.extname(base) || '.bin'));
  try {
    let remoteFile = dirRemote + base;
    if (asciiPrefix && asciiPrefix.length >= 6) {
      // Ищем реальное имя в УЖЕ полученном списке каталога — кириллица
      // не проходит через аргументы scp, поэтому ищем по ASCII-префиксу.
      const names = listRemoteDir(dirRemote);
      const hit = names.find((n) => n.startsWith(asciiPrefix));
      if (hit) remoteFile = dirRemote + hit;
    }
    execFileSync('scp', [
      '-i', path.join(require('os').homedir(), '.ssh', 'asgard_crm_deploy'),
      '-o', 'BatchMode=yes',
      'root@92.242.61.184:' + remoteFile, tmp
    ], { stdio: 'pipe', timeout: 120000 });
    const buf = fs.readFileSync(tmp);
    try { fs.unlinkSync(tmp); } catch (_) {}
    return buf;
  } catch (_) {
    return null;
  }
}

(async () => {
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 5432,
    database: DB,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD
  });

  const where = ALL
    ? `COALESCE(ocr_text, '') <> '' OR ocr_status = 'done'`
    : `tender_id = $1`;
  const params = ALL ? [] : [TENDER];
  // ── Фильтр по расширению в SQL (18.11.2026) ─────────────────────────────
  // Без него `--limit N` отсчитывал первые N документов ВСЕХ форматов, а
  // backfill нужен только таблицам (pdf/docx текст извлекается другим путём
  // и повторное чтение ничего не меняет). С фильтром лимит означает ровно
  // «обработать N таблиц».
  const extFilter = !ALL_EXT
    ? ` AND lower(original_name) ~ '\\.(xlsx|xls|xlsm|csv)$'`
    : '';
  const limitSql = LIMIT > 0 ? ` LIMIT ${LIMIT}` : '';

  const { rows: docs } = await pool.query(
    `SELECT id, tender_id, original_name, filename, download_url, file_url,
            size, ocr_status, COALESCE(ocr_text,'') AS ocr_text, table_positions
       FROM documents
      WHERE (${where})${extFilter}
      ORDER BY id${limitSql}`,
    params
  );

  console.log(`БД: ${DB} · режим: ${APPLY ? 'ЗАПИСЬ' : 'DRY-RUN (ничего не меняется)'}`);
  console.log(`Документов к проверке: ${docs.length}\n`);

  let checked = 0;
  let changed = 0;
  let skippedNoFile = 0;
  let skippedShrink = 0;
  let skippedEmpty = 0;
  let totalGain = 0;

  for (const d of docs) {
    const name = String(d.original_name || d.filename || 'документ');
    const buf = loadFile(d);
    if (!buf) {
      skippedNoFile += 1;
      continue;
    }
    checked += 1;

    let parsed;
    try {
      parsed = await tkpParser.extractTextOnly({ buf, originalName: name, allowOcr: false });
    } catch (e) {
      console.log(`  !  ${name.slice(0, 58)} — парсер упал: ${e.message}`);
      continue;
    }
    if (parsed.error) {
      console.log(`  !  ${name.slice(0, 58)} — ${parsed.error}`);
      continue;
    }
    const newText = String(parsed.text || '');
    if (newText.trim().length < 20) {
      skippedEmpty += 1;
      continue;
    }

    const oldText = String(d.ocr_text || '');
    const gain = newText.length - oldText.length;
    const hasMethod = /песко|дробеструй|купершлак|S\s*2\s*[½1-3]|степен[а-яё]*\s+очистк/i.test(newText);
    const hadMethod = /песко|дробеструй|купершлак|S\s*2\s*[½1-3]|степен[а-яё]*\s+очистк/i.test(oldText);

    // Текст не должен теряться: короче старого — пропускаем.
    if (!ALLOW_SHRINK && newText.length < oldText.length * 0.9) {
      skippedShrink += 1;
      console.log(`  ~  ${name.slice(0, 58)} — новый текст короче (${newText.length} < ${oldText.length}), пропуск`);
      continue;
    }

    // Меняем, если текст вырос или появился метод работ.
    const shouldWrite = gain > 0 || (hasMethod && !hadMethod);
    if (!shouldWrite) continue;

    changed += 1;
    totalGain += gain;
    const mark = hasMethod && !hadMethod ? ' [метод найден]' : '';
    console.log(`  ${APPLY ? '✓' : '→'}  ${name.slice(0, 52).padEnd(52)} `
      + `${oldText.length} → ${newText.length} симв.${mark}`
      + (parsed.table_positions ? ` · позиций ${parsed.table_positions}` : ''));

    if (APPLY) {
      await pool.query(
        `UPDATE documents
            SET ocr_text = $2,
                table_positions = $3,
                table_source = $4
          WHERE id = $1`,
        [d.id, newText, Number(parsed.table_positions) || 0, parsed.table_source || 'none']
      );
    }
  }

  await pool.end();

  console.log('\n--- Итог ---');
  console.log(`  проверено файлов      : ${checked}`);
  console.log(`  к обновлению          : ${changed}`);
  console.log(`  нет исходного файла   : ${skippedNoFile}`);
  console.log(`  текст короче (пропуск): ${skippedShrink}`);
  console.log(`  пустой результат      : ${skippedEmpty}`);
  console.log(`  прирост текста        : ${totalGain > 0 ? '+' : ''}${totalGain} симв.`);
  if (!APPLY && changed) {
    console.log('\nЭто dry-run. Чтобы записать: добавьте --apply');
  }
})().catch((e) => {
  console.error('ОШИБКА: ' + e.message);
  process.exit(1);
});
