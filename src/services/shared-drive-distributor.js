'use strict';
/**
 * shared-drive-distributor.js — распределение отсканированных документов
 * из папки «СКАНЫ» по связанным папкам.
 *
 * ТРЕБОВАНИЕ ЗАКАЗЧИКА (18.12.2026):
 *   1. Скан лежит в «СКАНЫ» 72 часа, после чего перемещается в подходящую
 *      папку (тендер, папка человека, учредительные, папка контрагента и т.п.).
 *   2. Папку-цель выбираем НЕ только по названию — по СОДЕРЖИМОМУ: что
 *      написано в скане (OCR-текст, уже распознан) и что лежит в папке-
 *      кандидате (имена файлов + OCR-тексты соседних документов).
 *   3. Решение принимает Мимир (LLM): получает текст скана, список
 *      кандидатов и их содержимое, возвращает JSON {dir, confidence, reason}.
 *   4. Переносим ТОЛЬКО если:
 *        - уверенность >= min_confidence (по умолчанию 70);
 *        - папка-цель реально существует (проверка по SMB-листингу);
 *        - имя-коллизия разводится «(1)» как в Проводнике;
 *        - перемещение прошло через SMB2-rename (не FUSE).
 *      Иначе скан остаётся в СКАНЫ со статусом needs_review и повторяется
 *      на следующем тике — молча ничего не двигаем.
 *
 * Почему отдельный сервис, а не правка scan-ocr-worker:
 *   у OCR-воркера одна задача — распознать и переименовать. Распределение
 *   происходит ПОЗЖЕ (через 72 часа) и решается иначе (сравнение с папками),
 *   поэтому живёт отдельным контуром со своей очередью и настройками.
 */

const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');

const smbBridge = require('./smb-bridge');
const aiProvider = require('./ai-provider');
const driveFs = require('./shared-drive-fs');

const ROOT = driveFs.ROOT;
const SCANS_DIR = 'ObshayaAsgard/СКАНЫ';
const INDEX_TABLE = 'shared_drive_index';

/** Сколько кандидатов-папок рассматриваем (топ по близости). */
const MAX_CANDIDATES = 12;
/** Сколько файлов из папки-кандидата показываем модели. */
const CANDIDATE_SAMPLE = 12;
/** Сколько символов OCR-текста скана отдаём модели. */
const SCAN_TEXT_CHARS = 4000;
/** Максимум кандидатов, чьи имена файлов выводим в промпте. */
const MAX_CANDIDATE_NAMES = 20;

function sizeRu(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return n + ' Б';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' КБ';
  return (n / 1024 / 1024).toFixed(1) + ' МБ';
}

/** Нормализация строки для сравнения названий папок/контрагентов. */
function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[«»"'`]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Совпадает ли слово (длина >= 4) из текста с токенами пути папки. */
function tokenOverlap(scanText, dirPath) {
  const textTokens = new Set(norm(scanText).split(' ').filter((t) => t.length >= 4));
  const dirTokens = new Set(norm(dirPath).split(' ').filter((t) => t.length >= 4));
  let hits = 0;
  for (const t of textTokens) if (dirTokens.has(t)) hits += 1;
  return hits;
}

/**
 * Ключевые слова скана для поиска папок-кандидатов.
 * Берём контрагентов, ФИО, номера договоров/лотов, объекты — слова
 * длиной >= 4, без служебных.
 */
function keywordsOf(scan) {
  const STOP = new Set([
    'россия', 'российской', 'федерации', 'общество', 'ограниченной',
    'ответственностью', 'город', 'москва', 'договор', 'контракт', 'акт', 'счет',
    'счёт', 'товарная', 'накладная', 'фактура', 'приложение', 'протокол', 'заявка',
    'заявление', 'письмо', 'справка', 'удостоверение', 'свидетельство',
    'обучение', 'охрана', 'труда', 'оказание', 'услуг', 'работ',
    'выполнение', 'ремонт', 'подряд', 'поставка', 'материалов', 'оборудования',
    'генеральный', 'директор', 'адресу', 'всего', 'итого', 'page', 'фактура',
    'акты', 'работы', 'работ', 'прочие', 'прочее', 'форма', 'номер', 'дата',
    'подтверждение', 'квалификационная', 'часть', 'раздел', 'форме',
    'техническое', 'предложение', 'содержание', 'паспорта', 'сосуда',
    // Название самой компании: встречается в тысячах папок и файлов,
    // поэтому как признак папки бесполезно (18.12.2026: «асгард»/«сервис»
    // из имени файла забивали кандидатов, и папка «406 лот» не попадала).
    'асгард', 'сервис', 'asgard', 'service', 'ооо', 'оао', 'зао', 'пао', 'ип',
  ]);

  const collect = (str) => {
    const out = new Map();
    const rawTokens = String(str || '').match(/[A-Za-zА-Яа-яЁё0-9]{2,}/g) || [];
    for (const t of rawTokens) {
      const k = norm(t);
      if (k.length < 2 || STOP.has(k)) continue;
      // Шум из имён файлов сканера и дат: scan, img, page, 001, 2017…
      if (/^(scan|img|image|page|file|doc|copy|jpeg|jpg|png)$/.test(k)) continue;
      if (/^0\d+$/.test(k)) continue;            // 001, 002, 0062 — номера сканов
      if (/^(19|20)\d{2}$/.test(k)) continue;    // годы
      const hasDigits = /\d/.test(k);
      if (!hasDigits && k.length < 4) continue;
      out.set(k, (out.get(k) || 0) + 1);
    }
    return out;
  };

  // Имя файла (уже переименованного OCR) — самый сильный признак:
  // «КП - Техническое предложение Асгард-Сервис, лот 406» → «лот», «406».
  // Именно эти слова человек ищет в названии папки.
  const titleFreq = collect(`${scan.new_name || ''} ${scan.original_name || ''}`);
  const textFreq = collect(scan.ocr_text || '');

  const titleWords = Array.from(titleFreq.keys())
    .filter((k) => !/^(19|20)\d{2}$/.test(k));

  // Слова из текста — только «имена собственные» (с заглавной буквы) и
  // значимые номера. Обычные слова из OCR («председатель», «требований»)
  // дают сотни ложных папок и забивают топ-12 кандидатов.
  const textWords = [];
  const rawText = String(scan.ocr_text || '');
  const rawSet = new Set((rawText.match(/[A-Za-zА-Яа-яЁё0-9]{2,}/g) || []).map((t) => t));
  for (const k of textFreq.keys()) {
    if (titleFreq.has(k)) continue;
    if (/^(19|20)\d{2}$/.test(k)) continue;
    if (/^\d+$/.test(k)) {
      if (k.length >= 3 && !/^(19|20)/.test(k)) textWords.push(k);
      continue;
    }
    if (k.length < 5 || !/[a-zа-я]/.test(k)) continue;
    // Только если в исходном тексте есть написание с заглавной буквы.
    const capitalized = Array.from(rawSet).some((w) => norm(w) === k && /^[А-ЯЁA-Z]/.test(w));
    if (capitalized) textWords.push(k);
  }
  textWords.sort((a, b) => {
    const aD = /\d/.test(a) ? 0 : 1;
    const bD = /\d/.test(b) ? 0 : 1;
    if (aD !== bD) return aD - bD;
    return b.length - a.length;
  });

  return Array.from(new Set([...titleWords, ...textWords.slice(0, 5)]));
}

/**
 * Кандидаты-папки для скана.
 *
 * Нельзя перебирать 33 000 папок на каждый скан: оценка в три шага.
 *  1. Имена ФАЙЛОВ: ищем файлы (где угодно на шаре, кроме СКАНЫ/scan),
 *     в имени которых есть ключевое слово скана — их родительские папки
 *     становятся кандидатами. Это и есть «что там лежит»: папка, где
 *     уже есть документы того же контрагента/объекта/человека.
 *  2. Пути папок: папки, в названии которых ключевое слово.
 *  3. Якорные разделы по типу документа (УДОСТ → Удостоверения, и т.д.).
 *  4. Ранжируем по совпадению токенов пути.
 *
 * Возвращает массив {dir, score, hits}.
 */
async function findCandidates(db, scan) {
  const text = String(scan.ocr_text || '');
  const docType = String(scan.doc_type || 'ПРОЧЕЕ');
  const title = String(scan.new_name || '');
  const keywords = keywordsOf(scan);

  // Кандидат: dir -> {dir, best, score, hits, words:Map(word->count)}
  //   best  — лучший вес одного слова (редчайшее совпадение),
  //   score — сумма весов (слово учитывается с бонусом за число файлов),
  //           чтобы папка с 3 файлами «Калабухов» обгоняла папку с 1.
  const candidates = new Map();
  const add = (dir, weight, word) => {
    if (!dir) return;
    let c = candidates.get(dir);
    if (!c) {
      c = { dir, best: 0, score: 0, hits: 0, words: new Map() };
      candidates.set(dir, c);
    }
    c.hits += 1;
    if (!word) {
      c.score += weight;
      return;
    }
    const n = (c.words.get(word) || 0) + 1;
    c.words.set(word, n);
    // Бонус за повтор: 1 файл → 1.0, 2 → 1.41, 3 → 1.73, дальше НЕ растёт.
    // Иначе папка с 14 файлами «удостоверение» перебивает папку с 3 файлами
    // нужного человека.
    const eff = weight * Math.sqrt(Math.min(n, 3));
    c.best = Math.max(c.best, weight);
    c.score += eff;
  };
  const parentOf = (relPath) => {
    const i = relPath.lastIndexOf('/');
    return i > 0 ? relPath.slice(0, i) : '';
  };

  // ── Шаг 1. «Что лежит в папке»: поиск по ИМЕНАМ ФАЙЛОВ ────────────────
  // Ищем папки, где УЖЕ лежат файлы с теми же ключевыми словами.
  //
  // Вес слова = 10 / sqrt(число найденных файлов): редкое «калабухов»
  // (306 файлов → 0.57) весомее частого «удост» (1592 → 0.25).
  // Слова из ИМЕНИ файла (new_name) весомее слов из OCR-текста в 3 раза:
  // имя уже отобрано OCR-конвейером («лот 406», «Калабухов»), а текст
  // полон кодов оборудования.
  // Плюс скидка на «коды» (содержат цифры: kmh125, dy100, 467) — они
  // встречаются в чужой документации и дают ложные папки.
  const titleNorm = norm(`${scan.new_name || ''} ${scan.original_name || ''}`);
  const titleSet = new Set(titleNorm.split(' '));
  const isNumKw = (k) => /^\d+$/.test(k);
  for (const kw of keywords.slice(0, 14)) {
    if (!db || typeof db.query !== 'function') break;
    // Числа ищем ТОЛЬКО в названиях папок (шаг 2): номер тендера/лота
    // («406 лот») живёт в названии папки. В именах файлов числа — это
    // зачастую чужие номера документов: «1209» в удостоверении Калабухова
    // совпало с «Алексеев №44-22-1209» и забило кандидатов (18.12.2026).
    if (isNumKw(kw)) continue;
    try {
      const cond = `name ILIKE '%' || $1 || '%'`;
      const r = await db.query(
        `SELECT regexp_replace(rel_path, '/[^/]+$', '') AS dir, count(*)::int AS n
           FROM ${INDEX_TABLE}
          WHERE is_dir = false
            AND rel_path LIKE 'ObshayaAsgard/%'
            AND rel_path NOT LIKE '${SCANS_DIR}/%'
            AND rel_path NOT LIKE 'scan/%'
            AND ${cond}
          GROUP BY 1
          ORDER BY n DESC
          LIMIT 60`,
        [kw]
      );
      let w = 10 / Math.sqrt(Math.max(1, r.rows.reduce((s, x) => s + x.n, 0)));
      if (titleSet.has(kw)) w *= 3;
      if (/\d/.test(kw) && /[a-zа-я]/.test(kw)) w *= 0.25; // код оборудования
      for (const row of r.rows) {
        // Вес папки = вес слова × sqrt(число файлов этого слова в папке):
        // папка с 3 файлами «Калабухов» обгоняет папку с 1 файлом.
        const eff = w * Math.sqrt(Math.min(row.n, 3));
        add(row.dir, eff, kw);
      }
    } catch (_) { /* индекс не готов — пропускаем */ }
  }

  // ── Шаг 2. Папки, в названии которых ключевое слово ───────────────────
  for (const kw of keywords.slice(0, 10)) {
    if (!db || typeof db.query !== 'function') break;
    try {
      const cond = isNumKw(kw)
        ? `rel_path ~ ('(^|[^0-9])' || $1 || '([^0-9]|$)')`
        : `rel_path ILIKE '%' || $1 || '%'`;
      const r = await db.query(
        `SELECT rel_path
           FROM ${INDEX_TABLE}
          WHERE is_dir = true
            AND rel_path LIKE 'ObshayaAsgard/%'
            AND rel_path NOT LIKE '${SCANS_DIR}/%'
            AND rel_path NOT LIKE 'scan/%'
            AND ${cond}
          ORDER BY length(rel_path) ASC
          LIMIT 25`,
        [kw]
      );
      const w = 6 / Math.sqrt(Math.max(1, r.rows.length));
      for (const row of r.rows) add(row.rel_path, w, kw);
    } catch (_) { /* пропускаем */ }
  }

  // ── Шаг 3. Якорные папки по типу документа ───────────────────────────
  const anchors = [];
  if (['УДОСТ', 'ПАСПОРТ', 'ПРОТ'].includes(docType)) {
    anchors.push('ObshayaAsgard/Удостоверения Асгард/0. Уд-ия по ФИО/%');
    anchors.push('ObshayaAsgard/Паспорта работники Асгард/%');
  }
  if (['СПРАВКА', 'ПРОЧЕЕ'].includes(docType) && /егрюл|огрн/i.test(text + ' ' + title)) {
    anchors.push('ObshayaAsgard/Учредительные документы%');
    anchors.push('ObshayaAsgard/Тендеры/Года/%');
  }
  if (['ДОГ', 'СЧЕТ', 'КП', 'АКТ', 'НАКЛАД', 'ЗАЯВ', 'ПИСЬМО', 'ПРИЛ', 'СОГЛ', 'ТЗ', 'СМЕТА'].includes(docType)) {
    anchors.push('ObshayaAsgard/Тендеры/Года/%');
    anchors.push('ObshayaAsgard/Акты выполненных работ%');
    anchors.push('ObshayaAsgard/Архив%');
  }
  for (const pattern of anchors) {
    try {
      const r = await db.query(
        `SELECT rel_path
           FROM ${INDEX_TABLE}
          WHERE is_dir = true
            AND rel_path LIKE $1
            AND rel_path NOT LIKE '${SCANS_DIR}/%'
            AND rel_path NOT LIKE 'scan/%'
          ORDER BY mtime DESC NULLS LAST
          LIMIT 30`,
        [pattern]
      );
      for (const row of r.rows) add(row.rel_path, 1, null);
    } catch (_) { /* пропускаем */ }
  }

  // ── Шаг 4. Поиск по OCR-текстам соседних документов (индекс OCR) ─────
  // «Содержимое» — это не только имена файлов: в папке тендера лежат PDF,
  // чей текст уже распознан и лежит в shared_drive_ocr. Если ключевое слово
  // скана встречается в тексте файла другой папки — его родитель становится
  // сильным кандидатом.
  for (const kw of keywords.slice(0, 5)) {
    if (!db || typeof db.query !== 'function') break;
    try {
      const r = await db.query(
        `SELECT rel_path FROM shared_drive_ocr
          WHERE status = 'done'
            AND rel_path NOT LIKE '${SCANS_DIR}/%'
            AND rel_path NOT LIKE 'scan/%'
            AND ocr_text ILIKE '%' || $1 || '%'
          LIMIT 20`, [kw]
      );
      const w = 8 / Math.sqrt(Math.max(1, r.rows.length));
      for (const row of r.rows) add(parentOf(row.rel_path), w, kw);
    } catch (_) { /* пропускаем */ }
  }

  // ── Ранжирование ──────────────────────────────────────────────────────
  // Балл = 3 × лучший (редчайший) вес + 0.3 × сумма. Счётчик hits НЕ
  // участвует: иначе папка с 14 общими файлами («удостоверения»)
  // перебивает папку с 3 файлами нужного человека («Калабухов»).
  // Поощряем более глубокие пути — точная папка точнее корневого раздела.
  const list = Array.from(candidates.values());
  for (const c of list) {
    const depth = c.dir.split('/').length;
    c.rank = (c.best * 3 + c.score * 0.3) * (1 + Math.min(depth, 7) * 0.08);
  }
  const ranked = list
    .filter((c) => c.dir.split('/').length <= 9)
    .sort((a, b) => b.rank - a.rank)
    .slice(0, MAX_CANDIDATES);
  return ranked;
}

/**
 * Детерминированная сверка вердикта с СОДЕРЖИМЫМ папки-цели.
 *
 * Требование заказчика: «проверить не только по названию папки, а по тому,
 * что там лежит». Поэтому перед переносом проверяем, что в папке (её файлы
 * и подпапки, а также OCR-тексты соседних сканов, если есть) реально есть
 * совпадение с содержимым скана: контрагент, номер договора, ФИО или
 * предмет. Возвращает {support, evidence[]}.
 */
async function verifyContent(db, scan, targetDir) {
  const keywords = keywordsOf(scan).slice(0, 14);
  if (!keywords.length) return { support: 0, evidence: [] };
  let items = [];
  try { items = await smbBridge.list(targetDir); } catch (_) { items = []; }
  const pool = [];
  // ВАЖНО: берём только ФАЙЛЫ папки (имена + OCR-тексты), а НЕ её путь.
  // Требование заказчика — проверять «что там лежит», а не название папки.
  // Раньше путь попадал в пул, и папка «.../Калабухов» подтверждалась
  // собственным названием, хотя её файлы были про другое (18.12.2026).
  for (const it of items) {
    pool.push(it.name);
    if (!it.is_dir) pool.push(`${targetDir}/${it.name}`);
  }
  // OCR соседних файлов папки (если уже есть в таблице OCR).
  const filePaths = items.filter((i) => !i.is_dir).slice(0, 30).map((f) => `${targetDir}/${f.name}`);
  if (filePaths.length && db && typeof db.query === 'function') {
    try {
      const r = await db.query(
        `SELECT left(coalesce(ocr_text, ''), 1500) AS t
           FROM shared_drive_ocr WHERE rel_path = ANY($1)`, [filePaths]
      );
      for (const row of r.rows) if (row.t) pool.push(String(row.t));
    } catch (_) { /* пропускаем */ }
  }
  const hay = norm(pool.join(' '));
  const hayTokens = new Set(hay.split(' '));
  // Слова-«типы документа»: сами по себе не доказывают, что папка та самая
  // (соглашение о конфиденциальности есть у многих контрагентов). Нужен
  // хотя бы один «идентифицирующий» признак: номер, ФИО, контрагент, объект.
  const GENERIC = new Set([
    'удост', 'удостоверение', 'паспорт', 'соглашение', 'согл', 'конфиденциальности',
    'конфиденциальность', 'приказ', 'инструкция', 'охране', 'охрана', 'труда',
    'накладная', 'наклад', 'счет', 'счёт', 'акт', 'письмо', 'протокол', 'прот',
    'справка', 'заявка', 'заяв', 'заявление', 'диплом', 'сертификат', 'сертиф',
    'договор', 'дог', 'приложение', 'прил', 'перечень', 'форму', 'форма',
    'обучение', 'высоте', 'работ', 'работы', 'услуг', 'оказания', 'выполнение',
  ]);
  const evidence = [];
  for (const kw of keywords) {
    if (hayTokens.has(kw) || hay.includes(kw)) {
      evidence.push(kw);
      if (evidence.length >= 8) break;
    }
  }
  // «Идентичность»: номер, латинский код, длинное слово (контрагент/ФИО/объект).
  const isYear = (e) => /^(19|20)\d{2}$/.test(e);
  const meaningful = evidence.filter((e) => !isYear(e));
  const identity = meaningful.filter((e) => !GENERIC.has(e) && (
    /\d/.test(e) || e.length >= 5
  ));
  const strong = identity.length >= 1 && (identity.some((e) => /\d/.test(e)) || meaningful.length >= 2);
  return { support: meaningful.length, evidence: meaningful, identity, strong };
}

/**
 * Что лежит в папке-кандидате: список файлов + их имена + короткие
 * OCR-выжимки (если файлы есть в shared_drive_ocr — по точному пути).
 *
 * Это и есть «проверка по содержимому»: модель видит, какие документы
 * уже лежат в папке, и решает, вписывается ли скан.
 */
async function describeCandidate(db, dir) {
  // 1. Листинг по SMB (реальные имена на диске сейчас).
  let items = [];
  try {
    items = await smbBridge.list(dir);
  } catch (_) {
    items = [];
  }
  const files = items.filter((i) => !i.is_dir);
  const dirs = items.filter((i) => i.is_dir);

  // 2. Имена файлов (до 20) + подпапки (до 10).
  const names = files.slice(0, MAX_CANDIDATE_NAMES).map((f) => f.name);
  const subdirs = dirs.slice(0, 10).map((d) => d.name);

  // 3. OCR-выжимки соседних файлов (по точному пути в индексе OCR).
  let texts = [];
  const filePaths = files.slice(0, CANDIDATE_SAMPLE).map((f) => `${dir}/${f.name}`);
  if (filePaths.length && db && typeof db.query === 'function') {
    try {
      const r = await db.query(
        `SELECT rel_path, left(coalesce(ocr_text, ''), 220) AS snippet
           FROM shared_drive_ocr
          WHERE rel_path = ANY($1) AND status = 'done'`,
        [filePaths]
      );
      texts = r.rows
        .map((row) => String(row.snippet || '').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .slice(0, 6);
    } catch (_) { /* пропускаем */ }
  }

  return {
    dir,
    file_count: files.length,
    names,
    subdirs,
    snippets: texts,
  };
}

/**
 * Спросить Мимира (LLM), куда положить скан.
 *
 * Возвращает {dir, confidence, reason} либо {dir:null, ...} когда уверенности нет.
 * Модель обязана выбрать из списка кандидатов либо сказать «не уверен».
 */
async function askMimir(db, scan, candidates) {
  if (!candidates.length) {
    return { dir: null, confidence: 0, reason: 'Подходящих папок не найдено' };
  }

  const scanText = String(scan.ocr_text || '').slice(0, SCAN_TEXT_CHARS);
  const candBlocks = candidates.map((c, i) => {
    const lines = [
      `[${i + 1}] ${c.dir}`,
      `    файлов: ${c.file_count}`,
    ];
    if (c.subdirs.length) lines.push('    подпапки: ' + c.subdirs.join(' | '));
    if (c.names.length) lines.push('    файлы: ' + c.names.join(' | ').slice(0, 1200));
    if (c.snippets.length) lines.push('    тексты рядом: ' + c.snippets.join(' || ').slice(0, 900));
    return lines.join('\n');
  }).join('\n\n');

  const prompt = `Ты — делопроизводитель компании «АСГАРД-Сервис» (промышленная очистка теплообменников, тендеры, монтаж).
Перед тобой отсканированный документ, который лежал в папке «СКАНЫ». Нужно решить,
в КАКУЮ папку на файловом сервере его переместить.

Документ:
- тип: ${scan.doc_type || 'ПРОЧЕЕ'}
- имя: ${scan.new_name || scan.original_name || ''}
- текст (OCR, до 4000 символов):
${scanText}

Кандидаты-папки (с их содержимым — файлами, подпапками и текстами соседних документов):
${candBlocks}

Как выбирать:
1. Сравнивай СОДЕРЖИМОЕ: контрагента, номер договора/тендера, ФИО человека, дату,
   наименование объекта. Подходящая папка уже содержит похожие документы или
   относится к тому же контрагенту/тендеру/человеку.
2. Название папки — тоже признак, но не единственный. Если в папке те же
   контрагент/объект/люди — это сильный сигнал. Если только слово совпало,
   а содержимое чужое — НЕ выбирай.
3. Если ни одна папка не подходит по СОДЕРЖИМОМУ — не угадывай, верни dir:null.
4. confidence — 0..100: насколько уверенно содержимое папки совпадает со сканом.
   Ниже 70 = «не уверен, надо человеку».

Верни ТОЛЬКО JSON без пояснений и без markdown:
{"dir":"<точный путь из списка кандидатов> или null","confidence":<число 0..100>,"reason":"<1-2 предложения, что совпало>"}`;

  try {
    const res = await aiProvider.complete({
      messages: [
        { role: 'system', content: 'Ты разбираешь документы и раскладываешь их по папкам. Отвечаешь только JSON.' },
        { role: 'user', content: prompt },
      ],
      maxTokens: 400,
      temperature: 0,
    });
    const raw = String(res && res.text || '').trim();
    const json = raw.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    const start = json.indexOf('{');
    const end = json.lastIndexOf('}');
    if (start < 0 || end < start) {
      return { dir: null, confidence: 0, reason: 'Модель вернула не JSON' };
    }
    const obj = JSON.parse(json.slice(start, end + 1));
    let dir = obj && obj.dir ? String(obj.dir).trim() : null;
    const confidence = Math.max(0, Math.min(100, Number(obj.confidence) || 0));
    const reason = String(obj.reason || '').slice(0, 500);
    if (dir) {
      // Модель могла вернуть путь без точного совпадения — сверяем со списком.
      const exact = candidates.find((c) => c.dir === dir || norm(c.dir) === norm(dir));
      if (exact) {
        dir = exact.dir;
      } else {
        // Модель назвала папку, которой нет в списке кандидатов. Не
        // отвергаем сразу: если папка реально существует на шаре И её
        // содержимое подтверждает выбор — принимаем (иначе — отказ).
        const st = await smbBridge.stat(dir).catch(() => null);
        if (!st || !st.exists || !st.is_dir) {
          return { dir: null, confidence: 0, reason: 'Модель назвала папку не из списка: ' + dir };
        }
        const check = await verifyContent(db, scan, dir);
        if (check.support === 0 || !check.strong) {
          return {
            dir: null,
            confidence: 0,
            reason: 'Папка «' + dir + '» не из списка кандидатов и по содержимому не подтверждается.',
            contentCheck: check,
          };
        }
      }
    }
    // ── Проверка по СОДЕРЖИМОМУ папки (требование заказчика) ────────────
    // Название папки — не доказательство. Если модель выбрала папку, а в её
    // файлах/подпапках/OCR-текстах нет ни одного ключевого слова скана —
    // это совпадение «по слову», а не по сути. Тогда не переносим:
    // возвращаем «не уверен» и оставляем человеку.
    let contentCheck = { support: 0, evidence: [], strong: false };
    if (dir) {
      contentCheck = await verifyContent(db, scan, dir);
      if (contentCheck.support === 0 || !contentCheck.strong) {
        return {
          dir: null,
          confidence: 0,
          reason: 'Папка «' + dir + '» выбрана по названию, но её содержимое '
            + 'не подтверждает документ (нет общих номеров/контрагентов/ФИО). '
            + 'нужна проверка человеком.',
          contentCheck,
        };
      }
    }
    return { dir, confidence, reason, contentCheck };
  } catch (e) {
    return { dir: null, confidence: 0, reason: 'Ошибка ИИ: ' + String(e && e.message || e).slice(0, 300) };
  }
}

class SharedDriveDistributor {
  constructor(db, log) {
    this.db = db;
    this.log = log;
    this._stopped = false;
    this._timer = null;
    this._running = false;
    this._state = { processed: 0, moved: 0, review: 0, failed: 0 };
  }

  async _getSettings() {
    const res = await this.db.query('SELECT key, value FROM shared_drive_distribution_settings');
    const s = {};
    for (const row of res.rows) s[row.key] = row.value;
    return s;
  }

  async start() {
    this._stopped = false;
    this._schedule(2000);
    return { ok: true };
  }

  async stop() {
    this._stopped = true;
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    return { ok: true };
  }

  _schedule(ms) {
    if (this._stopped) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._loop().catch(() => {});
    }, ms);
  }

  async _loop() {
    if (this._stopped) return;
    try {
      const s = await this._getSettings();
      if (String(s.enabled || '0') !== '1') {
        this._schedule(60000);
        return;
      }

      const holdHours = Number(s.hold_hours || 72);
      const minConfidence = Number(s.min_confidence || 70);
      const batchSize = Number(s.batch_size || 10);

      // 1. Новые сканы старше hold_hours, ещё не распределённые.
      //
      // «Лежит в СКАНЫ 72 часа»: считаем по processed_at (файл распознан и
      // переименован; после этого сутки его видно человеку в СКАНЫ), а для
      // ещё не обработанных — по created_at самой записи OCR. Файл моложе
      // 72 часов не трогаем.
      await this._enqueueDue(holdHours);

      // 2. Берём пачку.
      const rows = (await this._nextBatch(batchSize)).rows;
      if (!rows.length) {
        await this.db.query(
          `UPDATE shared_drive_distribution_settings SET value = $1 WHERE key = 'last_run_at'`,
          [String(Date.now())]
        ).catch(() => {});
        this._schedule(Number(s.interval_ms || 900000));
        return;
      }

      for (const row of rows) {
        if (this._stopped) break;
        await this._processOne(row, minConfidence);
      }

      await this.db.query(
        `UPDATE shared_drive_distribution_settings SET value = $1 WHERE key = 'last_run_at'`,
        [String(Date.now())]
      ).catch(() => {});

      this._schedule(Number(s.interval_ms || 900000));
    } catch (e) {
      this.log?.warn?.({ err: e && e.message }, '[ScanDist] tick failed');
      this._schedule(60000);
    }
  }

  /**
   * Заполнить очередь shared_drive_distribution: все сканы из СКАНЫ,
   * обработанные OCR (done + новое имя), возраст >= hold_hours, которых
   * ещё нет в очереди распределения.
   */
  async _enqueueDue(holdHours) {
    try {
      await this.db.query(
        `INSERT INTO shared_drive_distribution (ocr_id, rel_path, status, in_scans_since)
         SELECT o.id, o.rel_path, 'pending',
                COALESCE(o.processed_at, o.updated_at, o.created_at)
           FROM shared_drive_ocr o
          WHERE o.rel_path LIKE '${SCANS_DIR}/%'
            AND o.status = 'done'
            AND o.new_name IS NOT NULL AND o.new_name <> ''
            AND COALESCE(o.processed_at, o.updated_at, o.created_at) <= NOW() - ($1 || ' hours')::interval
            AND NOT EXISTS (SELECT 1 FROM shared_drive_distribution d WHERE d.ocr_id = o.id)
         ON CONFLICT (ocr_id) DO NOTHING`,
        [String(holdHours)]
      );
    } catch (e) {
      this.log?.warn?.({ err: e && e.message }, '[ScanDist] enqueue failed');
    }
  }

  async _nextBatch(limit) {
    // В работу берём pending и needs_review (повтор через 6 часов), чтобы
    // «не уверен» тоже со временем переспрашивался.
    return this.db.query(
      `SELECT d.id, d.ocr_id, d.rel_path, d.attempts,
              o.ocr_text, o.doc_type, o.new_name, o.original_name
         FROM shared_drive_distribution d
         JOIN shared_drive_ocr o ON o.id = d.ocr_id
        WHERE d.status IN ('pending', 'needs_review')
          AND (d.status = 'pending' OR d.updated_at < NOW() - INTERVAL '6 hours')
          AND d.attempts < 5
        ORDER BY d.id ASC
        LIMIT $1`,
      [limit]
    );
  }

  async _processOne(row, minConfidence) {
    const relPath = row.rel_path;
    const relName = relPath.split('/').pop();

    await this.db.query(
      `UPDATE shared_drive_distribution
          SET status = 'planned', attempts = attempts + 1, updated_at = NOW()
        WHERE id = $1`, [row.id]
    );

    try {
      // Файл всё ещё в СКАНЫ?
      const st = await smbBridge.stat(relPath);
      if (!st || st.exists === false) {
        await this.db.query(
          `UPDATE shared_drive_distribution
              SET status = 'skipped', last_error = 'файла нет в СКАНЫ', updated_at = NOW()
            WHERE id = $1`, [row.id]
        );
        return;
      }

      // Кандидаты + их содержимое.
      const cands = await findCandidates(this.db, row);
      const described = [];
      for (const c of cands) {
        described.push(await describeCandidate(this.db, c.dir));
      }

      const verdict = await askMimir(this.db, row, described);
      const candsJson = described.map((d) => ({
        dir: d.dir, file_count: d.file_count,
      }));

      if (!verdict.dir || verdict.confidence < minConfidence) {
        await this.db.query(
          `UPDATE shared_drive_distribution
              SET status = 'needs_review', target_dir = $2, reason = $3,
                  confidence = $4, candidates = $5::jsonb,
                  last_error = NULL, updated_at = NOW()
            WHERE id = $1`,
          [row.id, verdict.dir, verdict.reason || null, verdict.confidence, JSON.stringify(candsJson)]
        );
        this._state.review++;
        this.log?.info?.(
          { file: relName, confidence: verdict.confidence, why: verdict.reason },
          '[ScanDist] не уверен — оставил в СКАНЫ'
        );
        return;
      }

      // Целевая папка существует?
      const targetDir = verdict.dir;
      const dirSt = await smbBridge.stat(targetDir);
      if (!dirSt || !dirSt.exists || !dirSt.is_dir) {
        await this.db.query(
          `UPDATE shared_drive_distribution
              SET status = 'needs_review', target_dir = $2, reason = $3,
                  confidence = $4, candidates = $5::jsonb,
                  last_error = 'папка-цель не найдена на шаре', updated_at = NOW()
            WHERE id = $1`,
          [row.id, targetDir, verdict.reason || null, verdict.confidence, JSON.stringify(candsJson)]
        );
        this._state.review++;
        return;
      }

      // Коллизия имени -> «(1)».
      let targetName = relName;
      const existing = await smbBridge.list(targetDir).catch(() => []);
      const existingNames = new Set(existing.map((i) => i.name));
      if (existingNames.has(targetName)) {
        const ext = path.extname(relName);
        const base = relName.slice(0, relName.length - ext.length);
        let n = 1;
        do { targetName = `${base} (${n})${ext}`; n++; }
        while (existingNames.has(targetName) && n < 1000);
      }
      const targetRel = `${targetDir}/${targetName}`;

      // Перемещаем через SMB2 (FUSE-rename падал с EIO).
      await smbBridge.rename(relPath, targetRel);

      // Обновляем все таблицы: распределение, OCR, индекс.
      await this.db.query(
        `UPDATE shared_drive_distribution
            SET status = 'moved', target_dir = $2, reason = $3, confidence = $4,
                candidates = $5::jsonb, moved_at = NOW(), moved_to = $6,
                last_error = NULL, updated_at = NOW()
          WHERE id = $1`,
        [row.id, targetDir, verdict.reason || null, verdict.confidence,
          JSON.stringify(candsJson), targetRel]
      );
      await this.db.query(
        `UPDATE shared_drive_ocr
            SET rel_path = $2, updated_at = NOW()
          WHERE id = $1`, [row.ocr_id, targetRel]
      ).catch(() => {});
      await this.db.query(
        `UPDATE shared_drive_index
            SET rel_path = $2, name = $3
          WHERE rel_path = $1`, [relPath, targetRel, targetName]
      ).catch(() => {});
      // Убираем старую запись индекса, если она осталась (путь изменился).
      await this.db.query(
        `DELETE FROM shared_drive_index WHERE rel_path = $1`, [relPath]
      ).catch(() => {});

      this._state.moved++;
      this._state.processed++;
      this.log?.info?.(
        { from: relPath, to: targetRel, confidence: verdict.confidence, why: verdict.reason },
        '[ScanDist] перемещён в папку'
      );
    } catch (e) {
      await this.db.query(
        `UPDATE shared_drive_distribution
            SET status = 'error', last_error = $2, updated_at = NOW()
          WHERE id = $1`,
        [row.id, String(e && e.message || e).slice(0, 500)]
      );
      this._state.failed++;
      this.log?.warn?.({ path: relPath, err: e && e.message }, '[ScanDist] ошибка');
    }
  }

  /* ── Публичные helpers для тестов и API ────────────────────────────── */

  /**
   * Обработать один скан прямо сейчас (без 72-часовой задержки) и вернуть
   * решение, НЕ перемещая (dry-run), либо переместить (apply=true).
   *
   * Используется для теста: «дай Мимиру задачу найти папки для 10 тестовых
   * файлов, а потом сам проверь».
   *
   * @param {{rel_path:string, apply?:boolean}} p
   */
  async planOne(p, opts) {
    const o = opts || {};
    const relPath = String(p.rel_path || '').trim();
    if (!relPath) return { ok: false, error: 'нужен rel_path' };

    const r = await this.db.query(
      `SELECT id, rel_path, ocr_text, doc_type, new_name, original_name
         FROM shared_drive_ocr WHERE rel_path = $1 AND status = 'done' LIMIT 1`,
      [relPath]
    );
    const row = r.rows[0];
    if (!row) return { ok: false, error: 'файл не найден в OCR (done)' };

    const cands = await findCandidates(this.db, row);
    const described = [];
    for (const c of cands) described.push(await describeCandidate(this.db, c.dir));

    const verdict = await askMimir(this.db, row, described);
    const minConf = Number(o.minConfidence || 70);
    const confident = !!verdict.dir && verdict.confidence >= minConf;

    const result = {
      ok: true,
      rel_path: relPath,
      doc_type: row.doc_type,
      new_name: row.new_name,
      candidates: described.map((d) => ({ dir: d.dir, file_count: d.file_count })),
      verdict,
      contentCheck: verdict.contentCheck || null,
      confident,
      applied: false,
    };

    if (!o.apply) return result;

    if (!confident) {
      result.applied = false;
      result.skipped = 'уверенность ниже порога';
      return result;
    }

    // Применение: та же логика, что в _processOne (вынесена в applyMove).
    const moved = await this.applyMove(row, verdict);
    result.applied = moved.ok;
    result.moved_to = moved.moved_to || null;
    result.error = moved.error || null;
    return result;
  }

  /**
   * Переместить конкретный файл в папку-цель с проверкой коллизии и
   * обновлением OCR/индекса. Возвращает {ok, moved_to, error}.
   */
  async applyMove(row, verdict) {
    const relPath = row.rel_path;
    const relName = relPath.split('/').pop();
    const targetDir = verdict.dir;

    const dirSt = await smbBridge.stat(targetDir);
    if (!dirSt || !dirSt.exists || !dirSt.is_dir) {
      return { ok: false, error: 'папка-цель не найдена на шаре' };
    }

    let targetName = relName;
    const existing = await smbBridge.list(targetDir).catch(() => []);
    const existingNames = new Set(existing.map((i) => i.name));
    if (existingNames.has(targetName)) {
      const ext = path.extname(relName);
      const base = relName.slice(0, relName.length - ext.length);
      let n = 1;
      do { targetName = `${base} (${n})${ext}`; n++; }
      while (existingNames.has(targetName) && n < 1000);
    }
    const targetRel = `${targetDir}/${targetName}`;

    await smbBridge.rename(relPath, targetRel);

    // Журнал распределения: фиксируем факт перемещения (даже если оно было
    // ручным из /distribute/apply, без очереди-72ч). upsert по ocr_id.
    try {
      const ocrId = row.ocr_id || row.id;
      await this.db.query(
        `INSERT INTO shared_drive_distribution
           (ocr_id, rel_path, status, target_dir, reason, confidence, moved_at, moved_to, updated_at)
         VALUES ($1, $2, 'moved', $3, $4, $5, NOW(), $6, NOW())
         ON CONFLICT (ocr_id) DO UPDATE SET
           rel_path = EXCLUDED.rel_path, status = 'moved',
           target_dir = EXCLUDED.target_dir, reason = EXCLUDED.reason,
           confidence = EXCLUDED.confidence, moved_at = NOW(),
           moved_to = EXCLUDED.moved_to, updated_at = NOW()`,
        [ocrId, relPath, targetDir, verdict.reason || null,
          verdict.confidence == null ? null : verdict.confidence, targetRel]
      );
    } catch (e) {
      this.log?.warn?.({ err: e.message }, '[ScanDist] журнал распределения не записан');
    }

    // Обновляем OCR и индекс по новой записи (или создаём, если planOne шёл без очереди).
    await this.db.query(
      `UPDATE shared_drive_ocr SET rel_path = $2, updated_at = NOW() WHERE id = $1`,
      [row.ocr_id || row.id, targetRel]
    ).catch(() => {});
    await this.db.query(
      `UPDATE shared_drive_index SET rel_path = $2, name = $3 WHERE rel_path = $1`,
      [relPath, targetRel, targetName]
    ).catch(() => {});
    return { ok: true, moved_to: targetRel };
  }

  async state() {
    const s = await this._getSettings();
    const counts = await this.db.query(
      `SELECT status, count(*)::int AS n FROM shared_drive_distribution GROUP BY status`
    );
    return { settings: s, counts: counts.rows, live: { ...this._state }, running: !!this._timer };
  }
}

module.exports = { SharedDriveDistributor, findCandidates, describeCandidate, askMimir, verifyContent, keywordsOf };
