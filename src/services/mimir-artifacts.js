'use strict';
/**
 * mimir-artifacts.js — единый контракт «готовый файл для чата».
 *
 * ── Зачем этот модуль ────────────────────────────────────────────────────────
 * До 01.12.2026 инструменты Мимира файлы СОЗДАВАЛИ, но чат их не показывал.
 * Причина была в расколе: сервер возвращал разные формы ответа
 * (`{url}`, `{preview_url}`, `{document_id}`, `{file}`), а фронт угадывал по
 * трём маркерам (`preview_url`, `tkp_id`, `letter_id`) и на остальных сдавался.
 * Модель, не видя карточки, пересказывала путь словами: «сохранил в карточку».
 *
 * Здесь одна точка правды: ЛЮБОЙ ответ инструмента превращается в список
 * артефактов одинаковой формы. Фронт больше не угадывает — он получает
 * готовое событие `{type:'file'}` и рисует карточку.
 *
 * Форма артефакта:
 *   {
 *     name,      // имя файла для скачивания
 *     mime,
 *     size,      // байт, если известен
 *     url,       // GET-адрес: /uploads/... либо /api/...
 *     kind,      // mimir_smeta | mimir_report | tkp | letter | image | form | file
 *     preview,   // 'pdf' | 'image' | 'excel' | 'doc' | 'none'
 *     meta       // {label: value} — то, что показываем строками в карточке
 *   }
 */

/** Расширение → как показывать. */
function previewOf(name, mime) {
  const n = String(name || '').toLowerCase();
  const m = String(mime || '').toLowerCase();
  if (/\.pdf$/.test(n) || /pdf/.test(m)) return 'pdf';
  if (/\.(jpe?g|png|webp|gif|bmp)$/.test(n) || /^image\//.test(m)) return 'image';
  if (/\.xlsx?$/.test(n) || /spreadsheet/.test(m)) return 'excel';
  if (/\.docx?$/.test(n) || /word/.test(m)) return 'doc';
  return 'none';
}

/** Имя из пути, если инструмент не передал имя. */
function nameFromUrl(url) {
  const s = String(url || '').split('?')[0].split('#')[0];
  const last = s.split('/').filter(Boolean).pop() || '';
  try { return decodeURIComponent(last); } catch (_) { return last; }
}

function mimeOf(name) {
  const n = String(name || '').toLowerCase();
  if (/\.pdf$/.test(n)) return 'application/pdf';
  if (/\.docx$/.test(n)) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (/\.xlsx$/.test(n)) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (/\.jpe?g$/.test(n)) return 'image/jpeg';
  if (/\.png$/.test(n)) return 'image/png';
  if (/\.csv$/.test(n)) return 'text/csv';
  if (/\.txt$/.test(n)) return 'text/plain';
  return 'application/octet-stream';
}

function makeArtifact(o) {
  const url = String(o.url || '').trim();
  if (!url) return null;
  const name = String(o.name || '').trim() || nameFromUrl(url);
  const mime = String(o.mime || '').trim() || mimeOf(name);
  const meta = (o.meta && typeof o.meta === 'object') ? o.meta : {};
  const download = String(o.download_url || '').trim();
  return {
    name,
    mime,
    size: Number(o.size) > 0 ? Number(o.size) : null,
    url,
    // ── Превью и скачивание могут быть РАЗНЫМИ файлами ──────────────────
    // DOCX/XLSX браузер не показывает, поэтому в ленте открываем PDF-
    // сиблинг (`preview_url`), а «Скачать» отдаёт настоящий Word/Excel.
    // Если `download_url` не задан — это тот же файл.
    download_url: download && download !== url ? download : null,
    download_name: String(o.download_name || '').trim() || null,
    kind: String(o.kind || 'file'),
    preview: o.preview || previewOf(name, mime),
    meta,
  };
}

/** Безопасный разбор JSON-ответа инструмента. */
function tryParse(s) {
  const t = String(s || '').trim();
  if (!t || (t.charAt(0) !== '{' && t.charAt(0) !== '[')) return null;
  try { return JSON.parse(t); } catch (_) { return null; }
}

/**
 * Собрать артефакты из ответа инструмента.
 *
 * Понимает все формы, которые реально встречаются в mimir-agent-tools.js:
 *   make_excel        { ok, file, url, rows, sheet }
 *   make_report       { ok, document_id, name, url }
 *   send_letter       { ok, letter_id, number, preview_url, word_url }
 *   make_tkp          { ok, tkp_id, total_sum, final_sum }
 *   preview_tkp       { preview:true, url:'/api/tkp/preview-pdf', body, summary }
 *   make_obs_letter   { ok, letter_id, number, preview_url }
 *   attach_*          { ok, document_id, name, url }
 *   generate_image    { ok, file, url, size }
 *
 * @param {string} toolName
 * @param {string} raw — то, что вернул executeTool
 * @returns {Array<object>} артефакты (пустой массив, если показывать нечего)
 */
function extractArtifacts(toolName, raw) {
  const j = tryParse(raw);
  if (!j || typeof j !== 'object') return [];

  const out = [];
  const tool = String(toolName || '').trim();

  // ── 1. Отказы не дают артефактов ─────────────────────────────────────
  // `ok:false` — честный отказ: файла нет, карточку рисовать не из чего.
  const explicitFail = j.ok === false || String(j.status || '').toLowerCase() === 'error';
  if (explicitFail) return [];

  // ── 2. Письмо: PDF для показа, Word для правки ───────────────────────
  if (j.preview_url && (j.letter_id || j.number || tool === 'send_letter' || tool === 'make_obs_letter')) {
    const meta = {};
    if (j.number) meta['Номер'] = String(j.number);
    if (j.to_email) meta['Кому'] = String(j.to_email);
    if (j.sent === true) meta['Отправлено'] = 'да';
    else if (j.sent === false) meta['Отправлено'] = 'нет — черновик';
    if (j.kind) meta['Вид'] = String(j.kind);

    out.push(makeArtifact({
      name: (j.number ? 'Письмо ' + j.number : 'Письмо') + '.pdf',
      url: j.preview_url, mime: 'application/pdf', kind: 'letter', meta,
    }));
    if (j.word_url) {
      out.push(makeArtifact({
        name: (j.number ? 'Письмо ' + j.number : 'Письмо') + '.docx',
        url: j.word_url, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        kind: 'letter', meta: { 'Формат': 'Word для правки' },
      }));
    }
    return out.filter(Boolean);
  }

  // ── 3. ТКП по id ─────────────────────────────────────────────────────
  if (j.tkp_id) {
    const meta = { 'Номер ТКП': '#' + j.tkp_id };
    if (j.total_sum != null) meta['Без НДС'] = String(j.total_sum);
    if (j.final_sum != null) meta['С НДС'] = String(j.final_sum);
    const a = makeArtifact({
      name: 'ТКП_' + j.tkp_id + '.pdf',
      url: '/api/tkp/' + Number(j.tkp_id) + '/pdf',
      mime: 'application/pdf', kind: 'tkp', meta,
    });
    return a ? [a] : [];
  }

  // ── 4. Предпросмотр ТКП до сохранения (POST-рендер) ───────────────────
  if (j.preview === true && j.url) {
    const a = makeArtifact({
      name: 'ТКП_предпросмотр.pdf', url: j.url, mime: 'application/pdf',
      kind: 'tkp_preview', preview: 'pdf',
      meta: j.summary ? { 'Состав': String(j.summary) } : {},
    });
    if (a) a.post = true;   // фронт должен отправить body POST-ом
    if (a) a.body = j.body || {};
    return a ? [a] : [];
  }

  // ── 5. Картинка ──────────────────────────────────────────────────────
  if (j.url && (tool === 'generate_image' || /\.(png|jpe?g|webp)$/i.test(String(j.file || j.url)))) {
    const name = j.file || nameFromUrl(j.url);
    const a = makeArtifact({
      name, url: j.url, mime: j.mime || mimeOf(name), size: j.size,
      kind: 'image', preview: 'image',
      meta: j.prompt ? { 'Запрос': String(j.prompt).slice(0, 160) } : {},
    });
    return a ? [a] : [];
  }

  // ── 6. Общий случай: документ с url ───────────────────────────────────
  // make_excel / make_report / make_obs_letter / attach_* / write_agent_file
  if (j.url) {
    // ── Имя файла агента (02.12.2026) ───────────────────────────────────
    // URL файла агента ведёт на роут `/agent-file?name=<путь>`, поэтому
    // `nameFromUrl` давал бесполезное «agent-file». Настоящее имя лежит в
    // пути (`j.path`) или в `j.download_name` — берём их первыми.
    const agentName = tool === 'write_agent_file' || tool === 'edit_agent_file'
      ? (j.download_name || j.file || j.name
        || (j.path ? String(j.path).replace(/\\/g, '/').split('/').pop() : ''))
      : '';
    const name = agentName || j.file || j.name || j.download_name || nameFromUrl(j.url);
    const meta = {};
    if (j.rows) meta['Строк'] = String(j.rows);
    if (j.sheet) meta['Лист'] = String(j.sheet);
    if (j.formulas === true) meta['Формулы'] = 'живые';
    if (j.document_id) meta['Документ'] = '#' + j.document_id;
    if (j.attached_to_card === true) meta['В карточке'] = 'да';
    if (j.message && String(j.message).length < 120) meta['Статус'] = String(j.message);

    // Превью — PDF-сиблинг, скачивание — оригинал Word/Excel. Иначе
    // «Открыть» показало бы бинарник, а «Скачать» — пересобранный PDF
    // вместо правленого документа.
    const pv = String(j.preview_url || '').trim();
    const usePreview = pv && pv !== j.url;
    // ── Скачивание файла агента (02.12.2026) ────────────────────────────
    // У файлов агента нет PDF-сиблинга: превью нет, и «Скачать» должно вести
    // на `download_url` роута. Без этой ветки кнопка скачивания пропадала.
    const explicitDownload = String(j.download_url || '').trim();
    // Файл агента: url и download_url совпадают — это один и тот же файл.
    // `makeArtifact` такой `download_url` обнуляет (превью не отличается от
    // оригинала), и в ленте пропадала кнопка «Скачать». Ставим `download_name`
    // и оставляем url — фронт по нему и скачивает.
    const downloadUrl = usePreview ? j.url : (explicitDownload || null);
    const a = makeArtifact({
      name,
      url: usePreview ? pv : j.url,
      download_url: downloadUrl,
      mime: usePreview ? 'application/pdf' : (j.mime || mimeOf(name)),
      size: j.size,
      kind: tool || 'file', meta,
    });
    if (a && (usePreview || downloadUrl)) {
      // Имя для сохранения: у превью это исходный файл, у файла агента — он сам.
      a.download_name = String(j.download_name || '').trim() || name;
      a.meta = Object.assign({}, meta, { 'Файл': name });
    }
    return a ? [a] : [];
  }

  // ── 7. Несколько файлов сразу ─────────────────────────────────────────
  if (Array.isArray(j.files)) {
    for (const f of j.files) {
      if (!f || !f.url) continue;
      const a = makeArtifact({
        name: f.name || f.file, url: f.url, mime: f.mime, size: f.size,
        kind: f.kind || tool || 'file', meta: f.meta,
      });
      if (a) out.push(a);
    }
    return out;
  }

  return [];
}

// ═══════════════════════════════════════════════════════════════════════════
// Визуальные блоки в ленте (пакет D): table / diagram / chart / gantt
// ═══════════════════════════════════════════════════════════════════════════
//
// Это НЕ файлы. Файлы идут через extractArtifacts → SSE `file`.
// Блоки — JSON-схема → DOM на клиенте. Сырой HTML от модели запрещён.
//
// Источники (реальные ответы инструментов):
//   preview_calc        { table: { columns, rows } }
//   diff_customer_xlsx  { table: { columns, rows } }
//   make_report_any     { columns, rows } — rows часто число; берём только
//                       массив строк или вложенный .table / .blocks[]
//   query_data          текст; блок появится, если модель/обёртка положит
//                       typed JSON в ответ инструмента
//   плюс явные {type:'table'|'chart'|'gantt'|'diagram'|'mermaid', ...}

const BLOCK_TYPES = new Set(['table', 'diagram', 'mermaid', 'chart', 'gantt']);
const MAX_TABLE_ROWS = 80;
const MAX_TABLE_COLS = 24;
const MAX_CHART_POINTS = 60;
const MAX_GANTT_TASKS = 40;
const MAX_DIAGRAM_CHARS = 20000;

function cellText(v) {
  if (v == null) return '';
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'да' : 'нет';
  return String(v).slice(0, 500);
}

/** Нормализовать одну таблицу. */
function normalizeTable(src) {
  if (!src || typeof src !== 'object') return null;
  let columns = Array.isArray(src.columns) ? src.columns.map(cellText).slice(0, MAX_TABLE_COLS) : [];
  let rows = Array.isArray(src.rows) ? src.rows : null;
  if (!rows) return null;
  // rows как число (счётчик в make_report_any) — это не таблица.
  if (!Array.isArray(rows)) return null;

  const outRows = [];
  for (let i = 0; i < rows.length && outRows.length < MAX_TABLE_ROWS; i += 1) {
    const r = rows[i];
    if (Array.isArray(r)) {
      outRows.push(r.map(cellText).slice(0, MAX_TABLE_COLS));
    } else if (r && typeof r === 'object') {
      if (!columns.length) {
        columns = Object.keys(r).map(cellText).slice(0, MAX_TABLE_COLS);
      }
      outRows.push(columns.map((c) => cellText(r[c])));
    }
  }
  if (!columns.length && outRows.length) {
    columns = outRows[0].map((_, i) => String(i + 1));
  }
  if (!columns.length || !outRows.length) return null;
  const title = String(src.title || src.caption || '').trim().slice(0, 200);
  return { type: 'table', columns, rows: outRows, title: title || undefined };
}

/** Нормализовать мини-график. */
function normalizeChart(src) {
  if (!src || typeof src !== 'object') return null;
  const chartType = String(src.chartType || src.chart_type || src.kind || 'bar')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  const kind = (chartType === 'line' || chartType === 'bar') ? chartType : 'bar';
  const labels = Array.isArray(src.labels)
    ? src.labels.map(cellText).slice(0, MAX_CHART_POINTS)
    : [];
  const seriesIn = Array.isArray(src.series) ? src.series : [];
  const series = [];
  for (let i = 0; i < seriesIn.length && series.length < 6; i += 1) {
    const s = seriesIn[i];
    if (!s || typeof s !== 'object') continue;
    const values = Array.isArray(s.values || s.data)
      ? (s.values || s.data).map((v) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
      }).slice(0, MAX_CHART_POINTS)
      : [];
    if (!values.length) continue;
    series.push({
      name: cellText(s.name || s.label || ('ряд ' + (series.length + 1))).slice(0, 80),
      values,
    });
  }
  if (!labels.length && series[0]) {
    for (let i = 0; i < series[0].values.length; i += 1) labels.push(String(i + 1));
  }
  if (!series.length || !labels.length) return null;
  const title = String(src.title || '').trim().slice(0, 200);
  return { type: 'chart', chartType: kind, labels, series, title: title || undefined };
}

/** Нормализовать Гант. */
function normalizeGantt(src) {
  if (!src || typeof src !== 'object') return null;
  const list = Array.isArray(src.tasks) ? src.tasks
    : (Array.isArray(src.items) ? src.items : null);
  if (!list || !list.length) return null;
  const tasks = [];
  for (let i = 0; i < list.length && tasks.length < MAX_GANTT_TASKS; i += 1) {
    const t = list[i];
    if (!t || typeof t !== 'object') continue;
    const name = cellText(t.name || t.label || t.title).slice(0, 120);
    const start = cellText(t.start || t.begin || t.from || t.period_start).slice(0, 32);
    const end = cellText(t.end || t.finish || t.to || t.period_end).slice(0, 32);
    if (!name || (!start && !end)) continue;
    tasks.push({ name, start: start || end, end: end || start });
  }
  if (!tasks.length) return null;
  const title = String(src.title || '').trim().slice(0, 200);
  return { type: 'gantt', tasks, title: title || undefined };
}

/** Нормализовать схему / mermaid (код в <pre>, без CDN и без eval). */
function normalizeDiagram(src, forcedType) {
  if (!src) return null;
  if (typeof src === 'string') {
    const code = src.trim().slice(0, MAX_DIAGRAM_CHARS);
    if (!code) return null;
    return { type: forcedType || 'mermaid', code };
  }
  if (typeof src !== 'object') return null;
  const code = String(src.code || src.mermaid || src.source || src.text || '')
    .trim()
    .slice(0, MAX_DIAGRAM_CHARS);
  if (!code) return null;
  const t = forcedType
    || (String(src.type || '').toLowerCase() === 'diagram' ? 'diagram' : 'mermaid');
  return { type: t === 'diagram' ? 'diagram' : 'mermaid', code };
}

/**
 * Привести произвольный объект к одному из поддерживаемых блоков.
 * @returns {object|null}
 */
function normalizeBlock(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const type = String(obj.type || '').toLowerCase();

  if (type === 'table' || (!type && Array.isArray(obj.columns) && Array.isArray(obj.rows))) {
    return normalizeTable(obj);
  }
  if (type === 'diagram' || type === 'mermaid') {
    return normalizeDiagram(obj, type);
  }
  if (type === 'chart') return normalizeChart(obj);
  if (type === 'gantt') return normalizeGantt(obj);

  // Без type, но с полями таблицы (не путать со счётчиком rows:number).
  if (Array.isArray(obj.columns) && Array.isArray(obj.rows)
    && obj.rows.length && (Array.isArray(obj.rows[0]) || typeof obj.rows[0] === 'object')) {
    return normalizeTable(obj);
  }
  return null;
}

function blockKey(b) {
  if (!b || !b.type) return '';
  if (b.type === 'table') {
    return 'table|' + (b.columns || []).join(',') + '|' + (b.rows && b.rows.length);
  }
  if (b.type === 'chart') {
    return 'chart|' + b.chartType + '|' + (b.labels || []).join(',') + '|'
      + (b.series || []).map((s) => s.name).join(',');
  }
  if (b.type === 'gantt') {
    return 'gantt|' + (b.tasks || []).map((t) => t.name + t.start + t.end).join(';');
  }
  if (b.type === 'diagram' || b.type === 'mermaid') {
    return b.type + '|' + String(b.code || '').slice(0, 80);
  }
  return b.type;
}

/**
 * Собрать визуальные блоки из ответа инструмента.
 *
 * @param {string} toolName
 * @param {string} raw
 * @returns {Array<object>}
 */
function extractBlocks(toolName, raw) {
  const j = tryParse(raw);
  if (!j || typeof j !== 'object' || Array.isArray(j)) return [];

  const explicitFail = j.ok === false || String(j.status || '').toLowerCase() === 'error';
  if (explicitFail) return [];

  const out = [];
  const seen = Object.create(null);
  function push(candidate) {
    const n = normalizeBlock(candidate);
    if (!n || !BLOCK_TYPES.has(n.type)) return;
    const key = blockKey(n);
    if (!key || seen[key]) return;
    seen[key] = 1;
    out.push(n);
  }

  if (Array.isArray(j.blocks)) {
    for (let i = 0; i < j.blocks.length; i += 1) push(j.blocks[i]);
  }

  if (j.table != null) {
    push(typeof j.table === 'object'
      ? Object.assign({ type: 'table' }, j.table)
      : null);
  }
  if (j.chart != null && typeof j.chart === 'object') {
    push(Object.assign({ type: 'chart' }, j.chart));
  }
  if (j.gantt != null && typeof j.gantt === 'object') {
    push(Object.assign({ type: 'gantt' }, j.gantt));
  }
  if (j.diagram != null) {
    const d = normalizeDiagram(j.diagram, 'diagram');
    if (d) push(d);
  }
  if (j.mermaid != null) {
    const m = normalizeDiagram(j.mermaid, 'mermaid');
    if (m) push(m);
  }

  // Явный typed-объект на корне (модель иногда так отвечает).
  if (j.type && BLOCK_TYPES.has(String(j.type).toLowerCase())) push(j);

  // Top-level columns + rows[][] без обёртки .table
  // (не трогаем make_report_any, где rows — число).
  if (!out.length && Array.isArray(j.columns) && Array.isArray(j.rows)) {
    push({ type: 'table', columns: j.columns, rows: j.rows, title: j.title });
  }

  // Подсказка по имени инструмента не обязательна — форма полей важнее.
  void toolName;
  return out;
}

module.exports = {
  extractArtifacts,
  extractBlocks,
  normalizeBlock,
  makeArtifact,
  previewOf,
  mimeOf,
  nameFromUrl,
};
