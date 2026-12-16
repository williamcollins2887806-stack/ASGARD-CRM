#!/usr/bin/env node
/**
 * Конвертер опросных листов: Python → JSON.
 *
 * ИСТОЧНИК ПРАВДЫ — Python у заказчика на десктопе:
 *   C:\Users\Nikita-ASGARD\Desktop\Опросные листы Асгард-Сервис\_src\
 *     qsheets.py  — 20 листов (sheet → B → Q)
 *     qcommon.py  — общие блоки, наборы вариантов CH, таблицы TABLES
 *
 * ЧТО ДЕЛАЕТ. Импортирует qsheets через python, раскрывает структуру в
 * плоский JSON и присваивает каждому вопросу СТАБИЛЬНЫЙ qid:
 *   b<индекс блока>q<индекс вопроса>   например b2q5
 *
 * Зачем qid: ответы хранятся в JSONB по ключу qid. Если заказчик поправит
 * текст вопроса, ответы не потеряются — ключ не меняется. При изменении
 * СТРУКТУРЫ (добавили/убрали вопрос) меняется sha256 → растёт version.
 *
 * ЗАПУСК
 *   node tools/build_questionnaires.js                 # собрать
 *   node tools/build_questionnaires.js --check         # сверить с файлом (гейт)
 *   node tools/build_questionnaires.js --src "путь"    # другой путь к _src
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const OUT = path.join(__dirname, '..', 'config', 'questionnaires', 'sheets.json');

/**
 * Путь к Python-исходникам. Ищем по списку кандидатов, а не держим один
 * жёсткий: папка переезжала (Desktop → Desktop\Раб. стол), и сборка молча
 * падала. Первый существующий выигрывает; --src переопределяет.
 */
const SRC_CANDIDATES = [
  path.join(process.env.USERPROFILE || '', 'Desktop', 'Раб. стол', 'Опросные листы Асгард-Сервис', '_src'),
  path.join(process.env.USERPROFILE || '', 'Desktop', 'Опросные листы Асгард-Сервис', '_src'),
  path.join(process.cwd(), 'config', 'questionnaires', '_src'),
];

function findSrc() {
  for (const p of SRC_CANDIDATES) {
    if (p && fs.existsSync(path.join(p, 'qsheets.py'))) return p;
  }
  return null;
}

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

/**
 * Вытаскиваем структуру из Python. Скрипт печатает JSON в stdout —
 * ничего не пишем на диск из Python, чтобы не зависеть от кодировки Windows.
 */
const PY_EXTRACT = `
import json, sys
sys.path.insert(0, SRC)
import qsheets
import qcommon

out = []
for sh in qsheets.SHEETS:
    blocks = []
    for bi, blk in enumerate(sh["blocks"]):
        items = []
        for qi, it in enumerate(blk["items"]):
            kind = it.get("k", "line")
            a = it.get("a", 0)
            item = {
                "qid": "b%dq%d" % (bi, qi),
                "text": it.get("t", ""),
                "kind": kind,
            }
            if kind == "choice":
                raw = qcommon.CH.get(a, "") if isinstance(a, str) else ""
                item["options"] = [x.strip() for x in raw.split("|") if x.strip()]
                item["set"] = a if isinstance(a, str) else None
            elif kind == "table":
                item["table"] = a if isinstance(a, str) else None
            elif kind == "lines":
                item["rows"] = int(a) if isinstance(a, int) else 2
            items.append(item)
        blocks.append({
            "index": bi,
            "title": blk.get("title", ""),
            "note": blk.get("note", ""),
            "prio": blk.get("prio", "min"),
            "items": items,
        })
    out.append({
        "code": sh["code"],
        "title": sh["title"],
        "purpose": sh.get("purpose", ""),
        "blocks": blocks,
    })
print(json.dumps(out, ensure_ascii=False))
`;

function extract(srcDir) {
  const script = `SRC = ${JSON.stringify(srcDir)}\n` + PY_EXTRACT;
  // -X utf8 обязателен: иначе Windows-консоль отдаст cp1251 и кириллица
  // превратится в мусор ещё до JSON.parse.
  const out = execFileSync('python', ['-X', 'utf8', '-c', script], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
  const trimmed = String(out).trim();
  if (!trimmed) throw new Error('python вернул пустоту');
  try {
    return JSON.parse(trimmed);
  } catch (e) {
    throw new Error('не разобрал JSON от python: ' + e.message + '\nпервые 300: ' + trimmed.slice(0, 300));
  }
}

/** sha256 только по структуре (коды, qid, типы, варианты) — текст вопроса не влияет. */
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

/** Полный хеш содержимого: меняется и от правки текста вопроса. */
function contentHash(sheets) {
  return crypto.createHash('sha256').update(JSON.stringify(sheets)).digest('hex');
}

function validate(sheets) {
  const errors = [];
  if (!Array.isArray(sheets) || !sheets.length) errors.push('листов нет');
  const codes = new Set();
  for (const s of sheets) {
    if (!s.code) errors.push('лист без кода');
    if (codes.has(s.code)) errors.push('дубль кода листа: ' + s.code);
    codes.add(s.code);
    if (!s.title) errors.push(`лист ${s.code}: нет названия`);
    if (!Array.isArray(s.blocks) || !s.blocks.length) errors.push(`лист ${s.code}: нет блоков`);

    const qids = new Set();
    for (const b of s.blocks || []) {
      if (!b.items || !b.items.length) errors.push(`лист ${s.code} блок ${b.index}: пустой`);
      for (const it of b.items || []) {
        if (!it.qid) errors.push(`лист ${s.code}: вопрос без qid`);
        if (qids.has(it.qid)) errors.push(`лист ${s.code}: дубль qid ${it.qid}`);
        qids.add(it.qid);
        if (!it.text) errors.push(`лист ${s.code} ${it.qid}: пустой текст`);
        if (!['line', 'lines', 'num', 'choice', 'table', 'note'].includes(it.kind)) {
          errors.push(`лист ${s.code} ${it.qid}: неизвестный тип ${it.kind}`);
        }
        if (it.kind === 'choice' && (!it.options || !it.options.length)) {
          errors.push(`лист ${s.code} ${it.qid}: choice без вариантов (набор ${it.set})`);
        }
        if (it.kind === 'table' && !it.table) {
          errors.push(`лист ${s.code} ${it.qid}: table без кода таблицы`);
        }
      }
    }
  }
  return errors;
}

function build(srcDir) {
  const raw = extract(srcDir);
  const errors = validate(raw);
  if (errors.length) {
    console.error('СТРУКТУРА НЕВАЛИДНА:');
    errors.slice(0, 30).forEach((e) => console.error('  - ' + e));
    throw new Error(`${errors.length} ошибок`);
  }

  const totalQ = raw.reduce((n, s) => n + s.blocks.reduce((m, b) => m + b.items.length, 0), 0);
  const shash = structureHash(raw);

  // version растёт только при изменении структуры; текст правится свободно
  let prevVersion = 0;
  if (fs.existsSync(OUT)) {
    try {
      const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
      prevVersion = prev.version || 0;
      if (prev.structure_sha256 === shash) prevVersion = prev.version || 1;
      else prevVersion = (prev.version || 0) + 1;
    } catch (_) { prevVersion = 1; }
  }
  const version = prevVersion || 1;

  return {
    version,
    structure_sha256: shash,
    content_sha256: contentHash(raw),
    generated_at: new Date().toISOString(),
    source: path.basename(srcDir),
    stats: {
      sheets: raw.length,
      blocks: raw.reduce((n, s) => n + s.blocks.length, 0),
      questions: totalQ,
    },
    sheets: raw,
  };
}

function main() {
  if (arg('help')) {
    console.log('build_questionnaires.js [--check] [--src DIR]');
    return 0;
  }
  const srcDir = typeof arg('src', null) === 'string' ? arg('src') : findSrc();
  if (!srcDir) {
    console.error('НЕ НАЙДЕН КАТАЛОГ ИСХОДНИКОВ (_src с qsheets.py).');
    console.error('Проверены:');
    SRC_CANDIDATES.forEach((p) => console.error('  ' + p));
    console.error('Укажите вручную: --src "C:\\...\\_src"');
    return 2;
  }
  if (!fs.existsSync(srcDir)) {
    console.error('НЕТ КАТАЛОГА: ' + srcDir);
    return 2;
  }

  let data;
  try {
    data = build(srcDir);
  } catch (e) {
    console.error('ОШИБКА СБОРКИ: ' + e.message);
    return 1;
  }

  if (arg('check')) {
    if (!fs.existsSync(OUT)) {
      console.error('НЕТ ФАЙЛА ' + OUT + ' — запустите сборку');
      return 1;
    }
    const cur = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    if (cur.structure_sha256 !== data.structure_sha256) {
      console.error('FAIL: структура листов изменилась, файл устарел.');
      console.error('  в файле:  ' + cur.structure_sha256.slice(0, 16));
      console.error('  в python: ' + data.structure_sha256.slice(0, 16));
      console.error('Запустите: node tools/build_questionnaires.js');
      return 1;
    }
    console.log(`PASS: ${cur.stats.sheets} листов, ${cur.stats.questions} вопросов, структура совпадает, v${cur.version}`);
    return 0;
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(data, null, 2) + '\n', 'utf8');

  // Контроль кодировки: без этого кириллица молча станет мусором.
  const check = fs.readFileSync(OUT, 'utf8');
  const bad = (check.match(/\uFFFD/g) || []).length;
  if (bad > 0) {
    console.error(`FAIL: в файле ${bad} символов U+FFFD — испорчена кодировка`);
    return 1;
  }

  console.log(`OK: ${data.stats.sheets} листов, ${data.stats.blocks} блоков, ${data.stats.questions} вопросов`);
  console.log(`    версия ${data.version}, структура ${data.structure_sha256.slice(0, 16)}`);
  console.log(`    файл ${path.relative(process.cwd(), OUT)}`);
  return 0;
}

process.exit(main());
