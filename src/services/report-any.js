'use strict';
/**
 * Произвольные отчёты по любым данным CRM (этап 0н, 23.11.2026).
 *
 * ── Зачем ────────────────────────────────────────────────────────────────
 * «Сделай отчёт в Excel по всем тендерам за полгода: которые подали, которые
 * проиграли. Красиво и информативно». До этого `make_excel` умел ровно три
 * вида (смета, ДВ, МТР), а `make_report` — три шаблона. Произвольную выборку
 * положить было некуда, и агент отвечал «такого инструмента нет».
 *
 * ── Согласование формата ─────────────────────────────────────────────────
 * Требование заказчика: сначала показать структуру («4 колонки, 284 строки,
 * подытоги по статусу»), и только по кнопке «Создать» делать файл. Поэтому
 * сервис разделён на `planReport()` (ничего не пишет) и `buildReport()`
 * (создаёт файл). Инструмент сначала отдаёт план, файл — после подтверждения.
 *
 * ── Почему отдельный модуль ──────────────────────────────────────────────
 * `mimir-agent-tools.js` — 8500 строк. Генерация xlsx/docx/pdf с формулами и
 * подытогами — это ещё 400, и правка любого инструмента требовала бы держать
 * в голове весь файл.
 */

const path = require('path');
const fs = require('fs');
const fsp = require('fs').promises;

const af = require('./agent-files');

/** Подписи для денежных колонок — чтобы в файле было «1 234 567,89 ₽». */
const MONEY_HINT = /сумм|цена|стоим|amount|price|cost|итог|выручк|прибыл|фот|ндс/i;

/** Человеческие названия статусов тендера. */
const STATUS_RU = {
  submitted: 'Подали',
  won: 'Выиграли',
  lost: 'Проиграли',
  open: 'Открыт',
  draft: 'Черновик',
  cancelled: 'Отменён',
  in_work: 'В работе',
  closed: 'Закрыт'
};

/** Валюта с копейками и разрядами. */
function money(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '';
  return n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** Число без лишних нулей. */
function num(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v == null ? '' : v);
  return Number.isInteger(n) ? String(n) : n.toLocaleString('ru-RU', { maximumFractionDigits: 2 });
}

// ── PNG / диаграммы без тяжёлых зависимостей (пакет E) ─────────────────────
// На проде нет sharp/canvas/chartjs. Рисуем пиксели сами и пишем PNG через
// zlib (в Node есть). ExcelJS принимает только jpeg/png/gif — SVG в xlsx
// не встраивается как картинка, поэтому итоговый буфер всегда PNG.

const zlib = require('zlib');

const _CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = _CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Сырой RGBA → PNG buffer. */
function encodePngRGBA(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dst = y * (stride + 1);
    raw[dst] = 0;
    rgba.copy(raw, dst + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

const CHART_COLORS = [
  [74, 144, 217], [80, 180, 120], [230, 140, 60],
  [180, 90, 160], [220, 80, 80], [90, 180, 200], [150, 150, 70]
];

function fillRect(rgba, w, x0, y0, rw, rh, rgb, a) {
  const alpha = a == null ? 255 : a;
  const x1 = Math.max(0, Math.floor(x0));
  const y1 = Math.max(0, Math.floor(y0));
  const x2 = Math.min(w, Math.ceil(x0 + rw));
  const y2 = Math.min(rgba.length / (w * 4), Math.ceil(y0 + rh));
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = rgb[0]; rgba[i + 1] = rgb[1]; rgba[i + 2] = rgb[2]; rgba[i + 3] = alpha;
    }
  }
}

function setPx(rgba, w, h, x, y, rgb, a) {
  const xi = Math.round(x); const yi = Math.round(y);
  if (xi < 0 || yi < 0 || xi >= w || yi >= h) return;
  const i = (yi * w + xi) * 4;
  rgba[i] = rgb[0]; rgba[i + 1] = rgb[1]; rgba[i + 2] = rgb[2]; rgba[i + 3] = a == null ? 255 : a;
}

function drawLine(rgba, w, h, x0, y0, x1, y1, rgb, thick) {
  const t = Math.max(1, thick || 2);
  const dx = x1 - x0; const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  for (let s = 0; s <= steps; s++) {
    const x = x0 + (dx * s) / steps;
    const y = y0 + (dy * s) / steps;
    for (let oy = -t; oy <= t; oy++) {
      for (let ox = -t; ox <= t; ox++) {
        if (ox * ox + oy * oy <= t * t) setPx(rgba, w, h, x + ox, y + oy, rgb);
      }
    }
  }
}

function escXml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Минимальный SVG-бэкап (если PNG по какой-то причине не нужен снаружи).
 * В ExcelJS не вставляем — только как вспомогательный буфер.
 */
function buildChartSvg(type, categories, series) {
  const W = 640; const H = 360;
  const padL = 48; const padR = 16; const padT = 28; const padB = 56;
  const plotW = W - padL - padR; const plotH = H - padT - padB;
  const maxV = Math.max(1e-9, ...series.flatMap((s) => s.values.map((v) => Math.abs(Number(v) || 0))));
  let body = '';
  if (type === 'pie') {
    const vals = (series[0] && series[0].values) || [];
    const sum = vals.reduce((a, v) => a + Math.max(0, Number(v) || 0), 0) || 1;
    let ang = -Math.PI / 2;
    const cx = W / 2; const cy = H / 2 - 10; const R = Math.min(W, H) * 0.32;
    vals.forEach((v, i) => {
      const slice = (Math.max(0, Number(v) || 0) / sum) * Math.PI * 2;
      const x1 = cx + R * Math.cos(ang); const y1 = cy + R * Math.sin(ang);
      ang += slice;
      const x2 = cx + R * Math.cos(ang); const y2 = cy + R * Math.sin(ang);
      const large = slice > Math.PI ? 1 : 0;
      const c = CHART_COLORS[i % CHART_COLORS.length];
      body += '<path d="M' + cx + ',' + cy + ' L' + x1 + ',' + y1
        + ' A' + R + ',' + R + ' 0 ' + large + ' 1 ' + x2 + ',' + y2
        + ' Z" fill="rgb(' + c.join(',') + ')"/>';
    });
  } else {
    const n = Math.max(1, categories.length);
    const groupW = plotW / n;
    series.forEach((ser, si) => {
      const c = CHART_COLORS[si % CHART_COLORS.length];
      const barW = Math.max(4, (groupW * 0.7) / Math.max(1, series.length));
      ser.values.forEach((v, i) => {
        const val = Number(v) || 0;
        const x = padL + i * groupW + groupW * 0.15 + si * barW;
        const h = (Math.abs(val) / maxV) * plotH;
        const y = padT + plotH - h;
        if (type === 'line') {
          if (i > 0) {
            const pv = Number(ser.values[i - 1]) || 0;
            const px = padL + (i - 1) * groupW + groupW / 2;
            const py = padT + plotH - (Math.abs(pv) / maxV) * plotH;
            const cx = padL + i * groupW + groupW / 2;
            const cy = y;
            body += '<line x1="' + px + '" y1="' + py + '" x2="' + cx + '" y2="' + cy
              + '" stroke="rgb(' + c.join(',') + ')" stroke-width="2"/>';
          }
        } else {
          body += '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + h
            + '" fill="rgb(' + c.join(',') + ')"/>';
        }
      });
    });
    categories.forEach((lab, i) => {
      const x = padL + i * groupW + groupW / 2;
      body += '<text x="' + x + '" y="' + (H - 18) + '" text-anchor="middle" font-size="11" fill="#444">'
        + escXml(String(lab).slice(0, 12)) + '</text>';
    });
  }
  const svg = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H
    + '" viewBox="0 0 ' + W + ' ' + H + '">'
    + '<rect width="100%" height="100%" fill="#ffffff"/>'
    + '<text x="' + (W / 2) + '" y="18" text-anchor="middle" font-size="13" font-weight="bold" fill="#222">'
    + escXml((series[0] && series[0].name) || 'Диаграмма') + '</text>'
    + body + '</svg>';
  return Buffer.from(svg, 'utf8');
}

/**
 * Растровая диаграмма → PNG. type: bar | line | pie.
 * @returns {Buffer} PNG
 */
function renderChartPng(type, categories, series) {
  const W = 640; const H = 360;
  const rgba = Buffer.alloc(W * H * 4, 255);
  // фон белый уже; рисуем оси и серии
  const padL = 48; const padR = 16; const padT = 28; const padB = 56;
  const plotW = W - padL - padR; const plotH = H - padT - padB;
  const axis = [100, 100, 100];
  fillRect(rgba, W, padL, padT + plotH, plotW, 1, axis);
  fillRect(rgba, W, padL, padT, 1, plotH, axis);

  const maxV = Math.max(1e-9, ...series.flatMap((s) => s.values.map((v) => Math.abs(Number(v) || 0))));
  const n = Math.max(1, categories.length);

  if (type === 'pie') {
    const vals = (series[0] && series[0].values) || [];
    const sum = vals.reduce((a, v) => a + Math.max(0, Number(v) || 0), 0) || 1;
    const cx = W / 2; const cy = H / 2 - 8; const R = Math.min(W, H) * 0.32;
    const edges = [-Math.PI / 2];
    vals.forEach((v) => {
      edges.push(edges[edges.length - 1]
        + (Math.max(0, Number(v) || 0) / sum) * Math.PI * 2);
    });
    for (let y = Math.floor(cy - R); y <= Math.ceil(cy + R); y++) {
      for (let x = Math.floor(cx - R); x <= Math.ceil(cx + R); x++) {
        const dx = x - cx; const dy = y - cy;
        if (dx * dx + dy * dy > R * R) continue;
        let ang = Math.atan2(dy, dx);
        // Нормализуем в диапазон стартового угла [-π/2 .. 3π/2].
        while (ang < edges[0]) ang += Math.PI * 2;
        while (ang > edges[0] + Math.PI * 2) ang -= Math.PI * 2;
        let si = 0;
        for (let i = 0; i < vals.length; i++) {
          if (ang >= edges[i] && ang < edges[i + 1]) { si = i; break; }
          si = i;
        }
        setPx(rgba, W, H, x, y, CHART_COLORS[si % CHART_COLORS.length]);
      }
    }
  } else {
    const groupW = plotW / n;
    series.forEach((ser, si) => {
      const c = CHART_COLORS[si % CHART_COLORS.length];
      const barW = Math.max(4, (groupW * 0.72) / Math.max(1, series.length));
      let prev = null;
      ser.values.forEach((v, i) => {
        const val = Number(v) || 0;
        const h = (Math.abs(val) / maxV) * (plotH - 2);
        const y = padT + plotH - h;
        const cx = padL + i * groupW + groupW / 2;
        if (type === 'line') {
          if (prev) drawLine(rgba, W, H, prev.x, prev.y, cx, y, c, 2);
          fillRect(rgba, W, cx - 3, y - 3, 6, 6, c);
          prev = { x: cx, y };
        } else {
          const x = padL + i * groupW + groupW * 0.14 + si * barW;
          fillRect(rgba, W, x, y, barW, h, c);
        }
      });
    });
  }
  return encodePngRGBA(W, H, rgba);
}

/** Достать значение ячейки строки по ключу / индексу колонки. */
function cellOf(row, key, columns) {
  if (Array.isArray(row)) {
    const idx = (columns || []).findIndex((c) => c && (c.key === key || c.label === key));
    if (idx >= 0) return row[idx];
    return undefined;
  }
  if (row && typeof row === 'object') {
    if (row[key] != null) return row[key];
    // cells[] + поля name/start/end рядом
    if (Array.isArray(row.cells) && columns) {
      const idx = columns.findIndex((c) => c && (c.key === key || c.label === key));
      if (idx >= 0) return row.cells[idx];
    }
  }
  return undefined;
}

/** Разобрать дату: ISO / Date / DD.MM.YYYY / DD.MM.YY. */
function parseDay(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return new Date(v.getFullYear(), v.getMonth(), v.getDate());
  }
  const s = String(v == null ? '' : v).trim();
  if (!s) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return new Date(+iso[1], +iso[2] - 1, +iso[3]);
  const ru = /^(\d{1,2})[./](\d{1,2})[./](\d{2,4})/.exec(s);
  if (ru) {
    let y = +ru[3];
    if (y < 100) y += 2000;
    return new Date(y, +ru[2] - 1, +ru[1]);
  }
  const t = Date.parse(s);
  if (!Number.isNaN(t)) {
    const d = new Date(t);
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
  return null;
}

function dayKey(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0')
    + '-' + String(d.getDate()).padStart(2, '0');
}

function fmtDayShort(d) {
  return String(d.getDate()).padStart(2, '0') + '.'
    + String(d.getMonth() + 1).padStart(2, '0');
}

function addDays(d, n) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() + n);
  return x;
}

/**
 * Нормализовать chart-спеку. Возвращает null, если диаграммы нет/битая.
 */
function normalizeChart(raw, columns) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || 'bar').toLowerCase();
  if (['bar', 'line', 'pie'].indexOf(type) < 0) return null;
  const categoryKey = String(raw.category_key || raw.categoryKey || '').trim();
  let valueKeys = raw.value_keys || raw.valueKeys || raw.values || [];
  if (typeof valueKeys === 'string') valueKeys = [valueKeys];
  if (!Array.isArray(valueKeys)) valueKeys = [];
  valueKeys = valueKeys.map((k) => String(k || '').trim()).filter(Boolean);
  if (!categoryKey || !valueKeys.length) return null;
  const known = new Set();
  (columns || []).forEach((c) => {
    if (c && c.key) known.add(String(c.key));
    if (c && c.label) known.add(String(c.label));
  });
  // Не режем, если ключей нет в columns: строки могут быть объектами с полями.
  return { type, category_key: categoryKey, value_keys: valueKeys };
}

/** Собрать серии для диаграммы из rows. */
function chartSeriesFromRows(chart, rows, columns) {
  const cats = [];
  const series = chart.value_keys.map((k) => ({ name: k, values: [] }));
  rows.forEach((r) => {
    const cat = cellOf(r, chart.category_key, columns);
    cats.push(cat == null ? '' : String(cat));
    chart.value_keys.forEach((k, si) => {
      const v = Number(cellOf(r, k, columns));
      series[si].values.push(Number.isFinite(v) ? v : 0);
    });
  });
  return { categories: cats, series };
}

/**
 * Построить ПЛАН отчёта — ничего не пишет, только структуру.
 *
 * @param {object} spec — { title, columns[], rows[][], group_by, totals[] }
 * @returns {{ok:true, plan:object}|{ok:false, error:string}}
 */
function planReport(spec) {
  const s = spec || {};
  const title = String(s.title || '').trim();
  if (!title) return { ok: false, error: 'нужно название отчёта (title)' };

  const mode = (String(s.mode || '').toLowerCase() === 'gantt' || s.gantt === true)
    ? 'gantt' : 'table';

  // ── Колонки: только объекты {key, label} (01.12.2026) ───────────────────
  // ДЕФЕКТ по живому логу: модель присылала массив строк вместо объектов
  // (в карточке подтверждения это выглядело как `[object Object]`), а
  // `c.key` у строки даёт undefined — отчёт собирался с пустыми
  // заголовками. Теперь строка принимается как пара «ключ и заголовок»,
  // но пустой ключ — честная ошибка с примером, а не молчаливая пустота.
  const colsRaw = Array.isArray(s.columns) ? s.columns : [];
  const cols = [];
  const badCols = [];
  for (const c of colsRaw) {
    if (typeof c === 'string') {
      const t = c.trim();
      if (t) cols.push({ key: t, label: t });
      else badCols.push('пустая строка');
      continue;
    }
    if (!c || typeof c !== 'object') { badCols.push(String(c).slice(0, 20)); continue; }
    const key = String(c.key != null ? c.key : c.label != null ? c.label : '').trim();
    if (!key) { badCols.push('объект без key'); continue; }
    cols.push({ key, label: String(c.label != null ? c.label : key).trim(), width: c.width });
  }

  // Гант: колонки можно не слать — берём name/start/end из строк.
  if (mode === 'gantt' && !cols.length) {
    cols.push(
      { key: 'name', label: 'Название', width: 28 },
      { key: 'start', label: 'Начало', width: 12 },
      { key: 'end', label: 'Конец', width: 12 }
    );
  }

  if (!cols.length) {
    return {
      ok: false,
      error: 'нужны колонки (columns) как [{key, label}]. Пример: '
        + '[{"key":"date","label":"Дата"},{"key":"amount","label":"Сумма, ₽"}]'
    };
  }
  if (badCols.length) {
    return {
      ok: false,
      error: 'в columns есть записи без имени: ' + badCols.slice(0, 3).join(', ')
        + '. Каждая колонка — {key, label}'
    };
  }
  if (cols.length > 20 && mode !== 'gantt') {
    return { ok: false, error: 'больше 20 колонок читать невозможно — сократите до значимых' };
  }
  const rows = Array.isArray(s.rows) ? s.rows : [];
  if (!rows.length) {
    return {
      ok: false,
      error: 'нет строк (rows) — отчёт получится пустым. '
        + 'Сначала соберите данные через query_data'
    };
  }
  if (rows.length > 5000) {
    return { ok: false, error: 'больше 5000 строк — Excel станет нерабочим, разбейте по периодам' };
  }

  if (mode === 'gantt') {
    let badGantt = 0;
    for (const r of rows) {
      const name = cellOf(r, 'name', cols);
      const start = parseDay(cellOf(r, 'start', cols));
      const end = parseDay(cellOf(r, 'end', cols));
      // Также принимаем поля напрямую на объекте, даже если columns другие.
      const name2 = name != null ? name : (r && r.name);
      const start2 = start || parseDay(r && r.start);
      const end2 = end || parseDay(r && r.end);
      if (name2 == null || name2 === '' || !start2 || !end2) badGantt += 1;
    }
    if (badGantt === rows.length) {
      return {
        ok: false,
        error: 'режим gantt: у строк нужны name, start, end (даты). '
          + 'Пример: [{"name":"Монтаж","start":"2026-03-01","end":"2026-03-10"}]'
      };
    }
  }

  const chart = normalizeChart(s.chart, cols);

  // Подытоги: какие колонки суммировать и по какому полю группировать.
  const totals = Array.isArray(s.totals) ? s.totals.filter(Boolean) : [];
  const groupBy = String(s.group_by || '').trim();

  // Проверяем, что все суммы и группировка есть среди колонок: иначе
  // подытог молча получится пустым, и РП увидит «0» вместо суммы.
  //
  // ── Сравниваем и по key, и по label (01.12.2026) ────────────────────────
  // Живой дефект: модель присылала totals: ['Сумма, ₽'] — то есть ЗАГОЛОВОК
  // колонки, а не её key ('sum'). Проверка сравнивала только с key, отчёт
  // отбивался с «такой колонки нет», хотя колонка есть. Человеку и модели
  // естественно называть колонку заголовком.
  const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();
  const keys = new Set();
  const labelsSet = new Set();
  for (const c of cols) {
    const k = norm(c && c.key);
    const l = norm(c && c.label);
    if (k) keys.add(k);
    if (l) labelsSet.add(l);
    // key без учёта регистра/пробелов тоже считаем заголовком:
    // «Сумма, ₽» и «сумма, ₽» — одно и то же для человека.
  }
  const known = (t) => keys.has(norm(t)) || labelsSet.has(norm(t));
  for (const t of totals) {
    if (!known(t)) {
      return { ok: false, error: 'подытог по «' + t + '»: такой колонки нет в отчёте' };
    }
  }
  if (groupBy && !known(groupBy)) {
    return { ok: false, error: 'группировка по «' + groupBy + '»: такой колонки нет в отчёте' };
  }

  return {
    ok: true,
    plan: {
      title,
      mode,
      chart,
      columns: cols.map((c) => ({
        key: String((c && (c.key || c.label)) || ''),
        label: String((c && (c.label || c.key)) || ''),
        money: MONEY_HINT.test(String((c && (c.label || c.key)) || '')),
        width: Math.min(60, Math.max(10, Number((c && c.width) || 18)))
      })),
      rows_count: rows.length,
      group_by: groupBy || null,
      totals,
      preview: rows.slice(0, 5)
    }
  };
}

/**
 * Лист-Гант: колонка имени + дневные столбцы с pattern-заливкой.
 * Даты берутся из name/start/end (поля объекта или колонки plan.columns).
 */
function fillGanttSheet(ws, plan, rows) {
  const tasks = [];
  rows.forEach((r) => {
    const name = cellOf(r, 'name', plan.columns);
    const nameVal = (name != null && name !== '') ? name : (r && r.name);
    let start = parseDay(cellOf(r, 'start', plan.columns)) || parseDay(r && r.start);
    let end = parseDay(cellOf(r, 'end', plan.columns)) || parseDay(r && r.end);
    if (nameVal == null || nameVal === '' || !start || !end) return;
    if (end < start) { const tmp = start; start = end; end = tmp; }
    tasks.push({ name: String(nameVal), start, end });
  });

  let minD = null; let maxD = null;
  tasks.forEach((t) => {
    if (!minD || t.start < minD) minD = t.start;
    if (!maxD || t.end > maxD) maxD = t.end;
  });
  if (!minD || !maxD) {
    ws.getCell(1, 1).value = plan.title;
    ws.getCell(3, 1).value = 'Нет строк с корректными датами start/end';
    return;
  }

  // Ограничение ширины: максимум 180 дневных колонок.
  const MAX_DAYS = 180;
  let span = Math.round((maxD - minD) / 86400000) + 1;
  if (span > MAX_DAYS) {
    maxD = addDays(minD, MAX_DAYS - 1);
    span = MAX_DAYS;
  }
  const days = [];
  for (let i = 0; i < span; i++) days.push(addDays(minD, i));

  const colCount = 1 + days.length;
  ws.mergeCells(1, 1, 1, Math.min(colCount, 20));
  const titleCell = ws.getCell(1, 1);
  titleCell.value = plan.title;
  titleCell.font = { bold: true, size: 14 };
  titleCell.alignment = { horizontal: 'left', vertical: 'middle' };
  ws.getRow(1).height = 26;

  ws.mergeCells(2, 1, 2, Math.min(colCount, 20));
  const sub = ws.getCell(2, 1);
  sub.value = 'Гант · ' + fmtDayShort(minD) + ' — ' + fmtDayShort(maxD)
    + ' · задач: ' + tasks.length
    + ' · сформирован ' + new Date().toLocaleString('ru-RU');
  sub.font = { size: 9, color: { argb: 'FF666666' } };

  const HEAD_ROW = 3;
  const head = ws.getRow(HEAD_ROW);
  head.getCell(1).value = 'Название';
  head.getCell(1).font = { bold: true };
  head.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
  days.forEach((d, i) => {
    const cell = head.getCell(i + 2);
    cell.value = fmtDayShort(d);
    cell.font = { bold: true, size: 8 };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
    cell.alignment = { horizontal: 'center', textRotation: 90 };
    cell.border = {
      top: { style: 'thin' }, bottom: { style: 'thin' },
      left: { style: 'hair' }, right: { style: 'hair' }
    };
  });
  ws.getRow(HEAD_ROW).height = 48;
  ws.getColumn(1).width = 28;
  days.forEach((_, i) => { ws.getColumn(i + 2).width = 3.2; });

  const BAR = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4A90D9' } };
  const BAR_WE = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF7EB6E8' } };
  tasks.forEach((t, ri) => {
    const row = ws.getRow(HEAD_ROW + 1 + ri);
    row.getCell(1).value = t.name;
    row.getCell(1).border = {
      top: { style: 'hair' }, bottom: { style: 'hair' },
      left: { style: 'hair' }, right: { style: 'hair' }
    };
    days.forEach((d, di) => {
      const cell = row.getCell(di + 2);
      cell.border = {
        top: { style: 'hair' }, bottom: { style: 'hair' },
        left: { style: 'hair' }, right: { style: 'hair' }
      };
      if (d >= t.start && d <= t.end) {
        const wd = d.getDay();
        cell.fill = (wd === 0 || wd === 6) ? BAR_WE : BAR;
      }
    });
  });

  ws.views = [{ state: 'frozen', xSplit: 1, ySplit: HEAD_ROW }];
}

/**
 * Собрать Excel: шапка с заливкой, жирным и заморозкой, автоширина,
 * подытоги через ЖИВЫЕ формулы SUBTOTAL (не посчитанные числа) — РП должен
 * видеть, откуда взялась сумма и мочь пересчитать после правки.
 *
 * Опционально: plan.mode === 'gantt' — дневная заливка; plan.chart — PNG
 * через ExcelJS.addImage под таблицей.
 */
async function buildXlsx(plan, rows, sheetName) {
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'ASGARD CRM';
  wb.created = new Date();
  const ws = wb.addWorksheet(String(sheetName || (plan.mode === 'gantt' ? 'Гант' : 'Отчёт')).slice(0, 31));

  if (plan.mode === 'gantt') {
    fillGanttSheet(ws, plan, rows);
    return Buffer.from(await wb.xlsx.writeBuffer());
  }

  // Заголовок отчёта — отдельной строкой, объединённой по ширине таблицы.
  ws.mergeCells(1, 1, 1, plan.columns.length);
  const titleCell = ws.getCell(1, 1);
  titleCell.value = plan.title;
  titleCell.font = { bold: true, size: 14 };
  titleCell.alignment = { horizontal: 'center', vertical: 'middle' };
  ws.getRow(1).height = 26;

  // Подзаголовок: когда сформирован и сколько строк.
  ws.mergeCells(2, 1, 2, plan.columns.length);
  const sub = ws.getCell(2, 1);
  sub.value = 'Сформирован ' + new Date().toLocaleString('ru-RU')
    + ' · строк: ' + rows.length;
  sub.font = { size: 9, color: { argb: 'FF666666' } };
  sub.alignment = { horizontal: 'center' };

  // Шапка таблицы — 3-я строка.
  const HEAD_ROW = 3;
  const head = ws.getRow(HEAD_ROW);
  plan.columns.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.label;
    cell.font = { bold: true };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    cell.border = {
      top: { style: 'thin' }, bottom: { style: 'thin' },
      left: { style: 'thin' }, right: { style: 'thin' }
    };
  });
  ws.getRow(HEAD_ROW).height = 32;

  // Данные.
  const firstData = HEAD_ROW + 1;
  rows.forEach((r, ri) => {
    const row = ws.getRow(firstData + ri);
    plan.columns.forEach((c, ci) => {
      const raw = Array.isArray(r) ? r[ci] : (r && r[c.key]);
      const cell = row.getCell(ci + 1);
      if (c.money) {
        const n = Number(raw);
        if (Number.isFinite(n)) {
          cell.value = n;
          cell.numFmt = '# ##0.00';
        } else cell.value = raw == null ? '' : String(raw);
      } else if (typeof raw === 'number') {
        cell.value = raw;
      } else {
        cell.value = raw == null ? '' : String(raw);
      }
      cell.border = {
        top: { style: 'hair' }, bottom: { style: 'hair' },
        left: { style: 'hair' }, right: { style: 'hair' }
      };
    });
  });
  const lastData = firstData + rows.length - 1;

  // Подытоги — ЖИВЫЕ формулы SUBTOTAL(9;…): они пересчитываются, если РП
  // отфильтрует строки или поправит число. Обычная SUM этого не умеет.
  //
  // Сопоставление колонки с totals — по key И по label (01.12.2026): модель
  // и человек называют колонку заголовком («Сумма, ₽»), а не техническим
  // key. Раньше формула не ставилась, и в итоге молча оказывался пустой
  // столбец — при том что валидация уже пропускала такой отчёт.
  let footerRow = lastData;
  if (plan.totals.length && rows.length) {
    const wantTotal = (c) => {
      const t = plan.totals.map((x) => String(x == null ? '' : x).trim().toLowerCase());
      const k = String(c.key == null ? '' : c.key).trim().toLowerCase();
      const l = String(c.label == null ? '' : c.label).trim().toLowerCase();
      return t.includes(k) || t.includes(l);
    };
    footerRow = lastData + 1;
    const totalRow = ws.getRow(footerRow);
    plan.columns.forEach((c, ci) => {
      const cell = totalRow.getCell(ci + 1);
      if (ci === 0) cell.value = 'ИТОГО';
      else if (wantTotal(c)) {
        const col = ws.getColumn(ci + 1).letter;
        cell.value = { formula: 'SUBTOTAL(9,' + col + firstData + ':' + col + lastData + ')' };
        cell.numFmt = c.money ? '# ##0.00' : 'General';
      }
      cell.font = { bold: true };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF2F6FC' } };
      cell.border = { top: { style: 'thin' } };
    });
  }

  // Автоширина: по содержимому, но не шире 60.
  plan.columns.forEach((c, ci) => {
    let w = c.width;
    ws.getColumn(ci + 1).eachCell({ includeEmpty: false }, (cell) => {
      const len = String(cell.value == null ? '' : (cell.value.formula ? '0000000' : cell.value)).length;
      if (len + 2 > w) w = Math.min(60, len + 2);
    });
    ws.getColumn(ci + 1).width = w;
  });

  // Заморозка шапки: при 300 строках без неё не видно, что за колонка.
  ws.views = [{ state: 'frozen', ySplit: HEAD_ROW }];
  ws.autoFilter = {
    from: { row: HEAD_ROW, column: 1 },
    to: { row: lastData, column: plan.columns.length }
  };

  // Диаграмма: PNG → addImage под таблицей (пакет E).
  if (plan.chart && rows.length) {
    try {
      const packed = chartSeriesFromRows(plan.chart, rows, plan.columns);
      let png = null;
      try {
        png = renderChartPng(plan.chart.type, packed.categories, packed.series);
      } catch (_) {
        // Фолбэк bar, если pie/line упали на краевых данных.
        try { png = renderChartPng('bar', packed.categories, packed.series); }
        catch (__) { png = null; }
      }
      if (!(png && png.length > 100 && png[0] === 0x89)) {
        // Последний резерв — SVG-буфер (не для ExcelJS; сигнал, что растр
        // не собрался). В файл не кладём, чтобы не ломать xlsx.
        buildChartSvg(plan.chart.type, packed.categories, packed.series);
        png = null;
      }
      if (png) {
        const imgId = wb.addImage({ buffer: png, extension: 'png' });
        const imgRow = footerRow + 2;
        ws.addImage(imgId, {
          tl: { col: 0, row: imgRow - 1 },
          ext: { width: 640, height: 360 }
        });
        // Лист с исходными данными диаграммы — чтобы РП мог перестроить график.
        const cs = wb.addWorksheet('Диаграмма-данные'.slice(0, 31));
        cs.getCell(1, 1).value = plan.chart.category_key;
        plan.chart.value_keys.forEach((k, i) => { cs.getCell(1, i + 2).value = k; });
        packed.categories.forEach((cat, ri) => {
          cs.getCell(ri + 2, 1).value = cat;
          packed.series.forEach((ser, si) => {
            cs.getCell(ri + 2, si + 2).value = ser.values[ri];
          });
        });
      }
    } catch (_) {
      // Диаграмма опциональна: таблица и SUBTOTAL важнее.
    }
  }

  return Buffer.from(await wb.xlsx.writeBuffer());
}

/**
 * Собрать Word-отчёт: заголовок, дата, таблица, итоги.
 *
 * ── Почему docxtemplater, а не библиотека `docx` ────────────────────────
 * Первый вариант был на `docx` (Document/Packer/Table). На проде он упал:
 * `Cannot find module 'docx'` — этой библиотеки нет ни в зависимостях
 * проекта, ни на сервере. Локально она подтянулась транзитивно, поэтому тест
 * был зелёным, а на проде отчёт не создавался вовсе (найдено живым прогоном).
 *
 * `docxtemplater` + `pizzip` в проекте ЕСТЬ и на них сделаны все остальные
 * документы (письма, формы, отчёт директору). Собираем Word тем же путём:
 * берём минимальный DOCX-каркас и подставляем таблицу в XML.
 *
 * ── Почему свой каркас, а не готовый шаблон ─────────────────────────────
 * `templates/director-report-tpl.docx` — фиксированная форма отчёта директору
 * с 29 тегами (смета, бригада, экономика). Для произвольной таблицы «тендеры
 * за полгода» она не подходит: колонок столько, сколько просил РП.
 */
async function buildDocx(plan, rows) {
  const PizZip = require('pizzip');
  // docxtemplater грузим лениво — как это делает document-generator.
  const Docxtemplater = require('docxtemplater');

  const esc = (v) => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  /** Ячейка таблицы: жирность и ширина по роли. */
  const cell = (text, opts) => {
    const o = opts || {};
    const bold = o.bold ? '<w:rPr><w:b/></w:rPr>' : '';
    const shade = o.shade
      ? '<w:shd w:val="clear" w:color="auto" w:fill="' + o.shade + '"/>' : '';
    return '<w:tc><w:tcPr><w:tcW w:w="' + (o.width || 2000) + '" w:type="dxa"/>' + shade
      + '</w:tcPr><w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>'
      + '<w:r>' + bold + '<w:t xml:space="preserve">' + esc(text) + '</w:t></w:r></w:p></w:tc>';
  };

  const width = Math.floor(9000 / plan.columns.length);

  const headRow = '<w:tr>' + plan.columns.map((c) => cell(c.label, {
    bold: true, shade: 'E8EEF7', width
  })).join('') + '</w:tr>';

  const bodyRows = rows.map((r) => '<w:tr>' + plan.columns.map((c, ci) => {
    const raw = Array.isArray(r) ? r[ci] : (r && r[c.key]);
    const text = c.money && Number.isFinite(Number(raw)) ? money(raw) : num(raw);
    return cell(text, { width });
  }).join('') + '</w:tr>').join('');

  const totalsRow = plan.totals.length ? '<w:tr>' + plan.columns.map((c, ci) => {
    let text = '';
    if (ci === 0) text = 'ИТОГО';
    else if (plan.totals.indexOf(c.key) >= 0) {
      const sum = rows.reduce((acc, r) => {
        const v = Number(Array.isArray(r) ? r[ci] : (r && r[c.key]));
        return acc + (Number.isFinite(v) ? v : 0);
      }, 0);
      text = c.money ? money(sum) : num(sum);
    }
    return cell(text, { bold: true, shade: 'F2F6FC', width });
  }).join('') + '</w:tr>' : '';

  const PARA = (text, opts) => {
    const o = opts || {};
    const size = o.size || 22;
    const bold = o.bold ? '<w:b/>' : '';
    const align = o.align ? '<w:jc w:val="' + o.align + '"/>' : '';
    return '<w:p><w:pPr><w:spacing w:before="' + (o.before || 0) + '" w:after="'
      + (o.after || 120) + '"/>' + align + '</w:pPr><w:r><w:rPr>' + bold
      + '<w:sz w:val="' + size + '"/></w:rPr><w:t xml:space="preserve">'
      + esc(text) + '</w:t></w:r></w:p>';
  };

  const body = PARA(plan.title, { size: 32, bold: true, align: 'center', after: 120 })
    + PARA('Сформирован ' + new Date().toLocaleString('ru-RU')
      + ' · строк: ' + rows.length, { size: 16, align: 'center', after: 240 })
    + '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>'
    + '<w:tblW w:w="9000" w:type="dxa"/>'
    + '<w:tblBorders>'
    + '<w:top w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:left w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:bottom w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:right w:val="single" w:sz="4" w:color="BFBFBF"/>'
    + '<w:insideH w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '<w:insideV w:val="single" w:sz="4" w:color="D9D9D9"/>'
    + '</w:tblBorders></w:tblPr>'
    + headRow + bodyRows + totalsRow
    + '</w:tbl>'
    + PARA('', { after: 200 })
    + PARA('Отчёт сформирован агентом ASGARD CRM.', { size: 16, align: 'right' });

  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:body>' + body
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
    + '<w:pgMar w:top="1134" w:right="850" w:bottom="1134" w:left="1134"/></w:sectPr>'
    + '</w:body></w:document>';

  const zip = new PizZip();
  zip.file('[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '</Types>');
  zip.file('_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + '</Relationships>');
  zip.file('word/document.xml', xml);
  zip.file('word/_rels/document.xml.rels',
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>');

  // Прогоняем через docxtemplater без тегов: он проверит валидность DOCX и,
  // если XML собран с ошибкой, честно упадёт здесь, а не у РП при открытии.
  const doc = new Docxtemplater(zip, { paragraphLoop: true });
  doc.render({});
  return doc.getZip().generate({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/**
 * Собрать отчёт и положить в рабочую папку агента.
 *
 * @param {number} uid
 * @param {object} spec — то же, что у planReport, плюс format и path
 * @returns {Promise<object>}
 */
async function buildReport(uid, spec) {
  const s = spec || {};
  const planned = planReport(s);
  if (!planned.ok) return planned;
  const plan = planned.plan;

  const format = String(s.format || 'xlsx').toLowerCase();
  if (['xlsx', 'docx'].indexOf(format) < 0) {
    return { ok: false, error: 'формат «' + format + '» пока не поддержан: xlsx или docx' };
  }
  if (plan.mode === 'gantt' && format !== 'xlsx') {
    return { ok: false, error: 'режим gantt доступен только в xlsx (заливка дней)' };
  }
  if (plan.chart && format !== 'xlsx') {
    return { ok: false, error: 'диаграмма (chart) доступна только в xlsx' };
  }

  const rows = Array.isArray(s.rows) ? s.rows : [];
  let buf = null;
  try {
    buf = format === 'xlsx'
      ? await buildXlsx(plan, rows, s.sheet)
      : await buildDocx(plan, rows);
  } catch (e) {
    return { ok: false, error: 'файл не собран: ' + (e && e.message ? e.message : 'ошибка') };
  }

  // Имя файла: из spec.path, иначе из названия отчёта.
  let rel = String(s.path || '').trim();
  if (!rel) {
    const safe = plan.title.replace(/[\\/:*?"<>|]/g, '-').slice(0, 80).trim() || 'отчёт';
    rel = safe + '.' + format;
  }
  if (path.extname(rel).toLowerCase() !== '.' + format) rel += '.' + format;

  const base = await af.ensureUserDir(uid);
  const safe = await af.safePath(uid, rel);
  if (!safe.ok) return { ok: false, error: safe.error };

  const sizeCheck = af.checkSize(buf.length);
  if (!sizeCheck.ok) return { ok: false, error: sizeCheck.error };

  try {
    await fsp.mkdir(path.dirname(safe.abs), { recursive: true });
    await fsp.writeFile(safe.abs, buf);
  } catch (e) {
    return { ok: false, error: 'файл не записан: ' + (e && e.message ? e.message : 'ошибка') };
  }

  return {
    ok: true,
    path: rel,
    // ── Адрес файла для чата (02.12.2026) ────────────────────────────────
    // ДЕФЕКТ: отчёт писался в `agent_files/{uid}/`, а в ответе НЕ БЫЛО url.
    // Карточка в ленте не собиралась — РП читал «файл готов», и файла не
    // видел. Ровно тот класс, что и `write_agent_file` до 02.12.
    // Отдаём тот же защищённый роут: файл доступен только своему владельцу.
    url: '/api/mimir-chat/agent-file?name=' + encodeURIComponent(rel),
    download_url: '/api/mimir-chat/agent-file?name=' + encodeURIComponent(rel),
    download_name: path.basename(rel),
    file: path.basename(rel),
    ext: path.extname(rel).toLowerCase(),
    mime: format === 'xlsx'
      ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    format,
    size: buf.length,
    rows: rows.length,
    columns: plan.columns.length,
    totals: plan.totals,
    group_by: plan.group_by,
    plan,
    message: 'Отчёт «' + plan.title + '» готов: ' + rows.length + ' строк, '
      + plan.columns.length + ' колонок'
      + (plan.mode === 'gantt' ? ', режим Гант' : '')
      + (plan.chart ? ', с диаграммой ' + plan.chart.type : '')
      + (plan.totals.length ? ', с итогами по: ' + plan.totals.join(', ') : '')
      + '. Файл в чате: ' + path.basename(rel) + '.'
  };
}

module.exports = {
  planReport,
  buildReport,
  buildXlsx,
  buildDocx,
  money,
  num,
  STATUS_RU,
  renderChartPng,
  buildChartSvg,
  encodePngRGBA,
  normalizeChart
};
