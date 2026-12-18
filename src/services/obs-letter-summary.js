'use strict';

/**
 * src/services/obs-letter-summary.js
 *
 * Обобщение перечня позиций для письма ОБС, когда в счёте БОЛЕЕ 20 позиций.
 *
 * Зачем (жалоба Д. Путкова 18.12.2026): программа перечисляла в письме все
 * 80 позиций счёта ИП Купцов (пофамильно проживание + прачечная) и 36 позиций
 * спецодежды. Банку нужен не реестр строк, а обоснование: что закупается и
 * зачем. Эталон — «Исх. № АС-2026-12-07 от 17.12.2026» по ИП Купцов М.В.:
 * «размещение рабочего персонала ... в период с ... по ... в количестве 78
 * человек (с учётом корректировки по позиции 38), а также оказание услуг
 * прачечной (стирка)».
 *
 * Правила:
 *   • до 20 позиций включительно — перечень печатается как раньше;
 *   • больше 20 — позиции НЕ перечисляются, строится сводка по категориям;
 *   • переменные данные (число людей, период, номер/дата счёта, сумма, НДС,
 *     договор, контрагент, ИНН, закрывающий документ) берутся из счёта и
 *     карточки, а не из эталонного письма.
 *
 * Модуль чистый (без БД в основной логике). Файл счёта читается только
 * лениво — ради периода проживания и реквизитов, которых нет в parsed_json.
 */

const fs = require('fs');
const path = require('path');

const SUMMARY_THRESHOLD = 20;

const UPLOAD_ROOT = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');

function plural(n, one, few, many) {
  const a = Math.abs(Number(n) || 0) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  if (b >= 2 && b <= 4) return few;
  return many;
}

function parseNum(v) {
  if (v == null || v === '') return 0;
  const n = Number(String(v).replace(/\s+/g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

/** Строка позиции (из buildItems) или объект строки счёта → нормализованный вид. */
function normalizeLine(x) {
  if (typeof x === 'string') {
    const s = String(x).trim();
    const m = s.match(/^(.*?)\s+—\s+(\d+(?:[.,]\d+)?)\s*(.*)$/);
    if (m) {
      return {
        name: m[1].trim(),
        quantity: parseNum(m[2]),
        unit: String(m[3] || '').trim(),
        sum: 0,
        unit_price: 0,
        raw: s,
      };
    }
    return { name: s, quantity: 0, unit: '', sum: 0, unit_price: 0, raw: s };
  }
  if (x && typeof x === 'object') {
    const name = String(x.name || x.title || x.description || '').trim();
    return {
      name,
      quantity: parseNum(x.quantity != null ? x.quantity : x.qty),
      unit: String(x.unit || '').trim(),
      sum: parseNum(x.sum != null ? x.sum : (x.amount != null ? x.amount : x.total)),
      unit_price: parseNum(x.unit_price != null ? x.unit_price : x.price),
      raw: name,
    };
  }
  return { name: '', quantity: 0, unit: '', sum: 0, unit_price: 0, raw: '' };
}

function isCorrectionLine(l) {
  return /корректировк/i.test(String(l.name || ''))
    || Number(l.sum) < 0
    || Number(l.unit_price) < 0;
}

function isAccommodationLine(l) {
  return /(стандарт|одноместн|прожив|отел|гостиниц|койко-?мест)/i.test(String(l.name || ''));
}

function isLaundryLine(l) {
  return /(прачечн|стирк)/i.test(String(l.name || ''));
}

// ─── Категории для не-гостиничных счетов ──────────────────────────────────
// Порядок важен: первое совпадение выигрывает (СИЗ раньше «прочего»).
const CATEGORY_DEFS = [
  {
    id: 'ppe',
    re: /(спецодежд|спецобув|средств[ао]?\s+индивидуальн|сиз\b|подшлемник|термобель|кальсон|фуфайк|перчатк|термоноск|куртк|брюки|полуботин|ботинк|сапог|костюм|каск|очк|респиратор|жилет|наколенник|беруш|страховочн|карабин)/i,
    phrase: 'средства индивидуальной защиты, спецодежду и спецобувь',
    action: 'поставки средств индивидуальной защиты, спецодежды и спецобуви',
  },
  {
    id: 'office',
    re: /(канц|бумаг|ручк|маркер|папк|скоб|калькулятор|ластик|линейк|степлер|клемм|лоток|пленк|коробк|мешк|мыло|полотенц|указк|сумк[аи]\s+для\s+ноутбук|мундштук|алкотестер|конверт|блокнот|ежедневник|клей|ножниц)/i,
    phrase: 'канцелярские и хозяйственные товары',
    action: 'поставки канцелярских и хозяйственных товаров',
  },
  {
    id: 'tools',
    re: /(инструмент|дрел|шуруповерт|шуруповёрт|перфоратор|болгарк|ушм\b|сверл|фрез|напильник|отвертк|отвёртк|пассатиж|плоскогубц|бокорез|струбцин|тиск|молоток|кувалд|лобзик|шлифмашин|рулетк|штангенцирк|микрометр|оснастк|приспособлени|упор|отбортовк|зенкер|развертк|метчик|плашк|вороток|трещотк|саморез|болт|гайк|шайб|анкер|провод|кабел|выключател|розетк|вилк|автоматическ|батарейк|фонар|замок|нож\b)/i,
    phrase: 'инструмент, электротехнические товары и расходные материалы',
    action: 'поставки инструмента, электротехнических товаров и расходных материалов',
  },
  {
    id: 'materials',
    re: /(материал|утеплител|минват|изоляц|труб[аы]\s+(стальн|полиэтилен|пнд)|фланец|отвод|тройник|задвижк|затвор|клапан|кран\s+шаров|прокладк|паронит|техпластин|рукав\s+напорн|рти\b|металлопрокат|лист\s+(стальн|нержав)|уголок|швеллер|арматур|цемент|песок|бетон|краск|грунтовк|растворител|эмал|герметик)/i,
    phrase: 'строительные и расходные материалы',
    action: 'поставки строительных и расходных материалов',
  },
  {
    id: 'food',
    re: /(питани|обед|столов|кейтеринг|продукт|кофе|чай\b|молоко|сливк|конфет|шоколад|торт|вода\b|сок\b|печень|драже)/i,
    phrase: 'продукты питания',
    action: 'поставки продуктов питания',
  },
  {
    id: 'fuel',
    re: /(бензин|дизел|топлив|горюч|смазочн|масло\s+(моторн|индустриал))/i,
    phrase: 'горюче-смазочные материалы',
    action: 'поставки горюче-смазочных материалов',
  },
  {
    id: 'transport',
    re: /(перевозк|доставк[аи]?\s+(персонал|груз|товар|материал)|транспортн|фрахтован|автобус|трансфер|экспедиц|логистик)/i,
    phrase: 'транспортные услуги',
    action: 'оказания транспортных услуг',
  },
];

function detectCategory(line) {
  const name = String(line.name || '');
  for (const c of CATEGORY_DEFS) {
    if (c.re.test(name)) return c;
  }
  return null;
}

/** Сводка по категориям для обычного (не гостиничного) счёта. */
function buildGenericSummary(lines, total) {
  const counts = new Map();
  for (const l of lines) {
    const c = detectCategory(l);
    const id = c ? c.id : 'other';
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const cats = ordered.map(([id, count]) => {
    const def = CATEGORY_DEFS.find((c) => c.id === id);
    return {
      id,
      count,
      phrase: def ? def.phrase : 'товары и услуги по счёту',
      action: def ? def.action : 'поставки товаров и услуг по счёту',
    };
  });

  // Доминирующая категория (>=70% строк) — одна фраза; иначе перечисляем
  // верхние категории. Сами позиции не перечисляем.
  const top = cats[0];
  let action;
  let phrase;
  if (top && top.count / Math.max(1, total) >= 0.7) {
    action = top.action;
    phrase = top.phrase;
  } else {
    const picked = cats.slice(0, 3);
    const actions = picked.map((c) => c.action).filter(Boolean);
    const phrases = picked.map((c) => c.phrase).filter(Boolean);
    action = actions.length > 1
      ? actions.slice(0, -1).join(', ') + ' и ' + actions[actions.length - 1]
      : (actions[0] || 'поставки товаров и услуг по счёту');
    phrase = phrases.length > 1
      ? phrases.slice(0, -1).join(', ') + ' и ' + phrases[phrases.length - 1]
      : (phrases[0] || 'товары и услуги по счёту');
  }
  const countTail = `всего ${total} ${plural(total, 'позиция', 'позиции', 'позиций')} по счёту`;
  return {
    kind: 'generic',
    categories: cats,
    itemsPhrase: `${phrase} (${countTail})`,
    actionPhrase: action,
    countTail,
  };
}

// ─── Метаданные счёта (период, гостиница, закрывающий документ) ────────────

function pad2(n) { return String(n).padStart(2, '0'); }

function toDdMmYyyy(v) {
  if (!v) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    return `${pad2(v.getDate())}.${pad2(v.getMonth() + 1)}.${v.getFullYear()}`;
  }
  const s = String(v).trim();
  if (/^\d{2}\.\d{2}\.\d{4}$/.test(s)) return s;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}`;
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return `${pad2(d.getDate())}.${pad2(d.getMonth() + 1)}.${d.getFullYear()}`;
  return '';
}

function parseDdMmYyyy(s) {
  const m = String(s || '').match(/^(\d{2})\.(\d{2})\.(\d{4})$/);
  if (!m) return null;
  return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), 12, 0, 0);
}

function parsePeriodFromText(text) {
  let src = String(text || '');
  // Строки корректировок в PDF разбиты переносами:
  // «38 ОРЕШКИН Р.В. \n(КОРРЕКТИРОВКА \n"не проживал с \n22.11.2026-\n30.11.2026) ...
  // -10800,00 \n39 БЛАЗУЦКИЙ ...» — их период 22.11–30.11 не должен
  // растягивать период проживания назад. Вырезаем блок до следующей строки
  // таблицы (номер + фамилия) или до конца текста.
  src = src.replace(/КОРРЕКТИРОВКА[\s\S]*?(?=\n\s*\d+\s+[А-ЯЁ]|\n\s*\d+\s*$|$)/gi, ' ');
  // Строки таблицы проживания: «30.11.2026 15.12.2026». Берём пары дат;
  // дата самого счёта (одиночная) сюда не попадает.
  const pairs = [];
  const re = /(\d{2}\.\d{2}\.\d{4})\s+(\d{2}\.\d{2}\.\d{4})/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const a = parseDdMmYyyy(m[1]);
    const b = parseDdMmYyyy(m[2]);
    if (a && b && b > a) pairs.push([a, b]);
  }
  if (!pairs.length) return { periodFrom: '', periodTo: '' };
  let minA = pairs[0][0];
  let maxB = pairs[0][1];
  for (const [a, b] of pairs) {
    if (a < minA) minA = a;
    if (b > maxB) maxB = b;
  }
  return { periodFrom: toDdMmYyyy(minA), periodTo: toDdMmYyyy(maxB) };
}

function parsePeriodFromRequestPeriod(v) {
  const s = String(v || '').trim();
  if (!s) return { periodFrom: '', periodTo: '' };
  const m = s.match(/(\d{2}\.\d{2}\.\d{4})\s*(?:[-–—]|по)\s*(\d{2}\.\d{2}\.\d{4})/i);
  if (m) return { periodFrom: m[1], periodTo: m[2] };
  return { periodFrom: '', periodTo: '' };
}

function parseHotelFromText(text) {
  const src = String(text || '');
  let hotelName = '';
  let hotelCity = '';
  const nm = src.match(/(?:гостиниц[аеы]?|отел[еяь]?|отель)\s*[«"']([^»"']+)[»"']/i);
  if (nm) hotelName = nm[1].trim();
  const cm = src.match(/(?:г\.\s*|город\s+)([А-ЯЁ][а-яё-]+)/);
  if (cm) hotelCity = cm[1].trim();
  return { hotelName, hotelCity };
}

function parseActFromText(text) {
  const m = String(text || '').match(/(акт[а-яё]*)\s*(?:№|N)?\s*([0-9A-Za-zА-Яа-яЁё/-]+)\s+от\s+(\d{2}\.\d{2}\.\d{4})/i);
  if (!m) return null;
  return { kind: 'Акт', no: m[2], date: m[3] };
}

function closingFromDoc(doc) {
  let arr = doc && doc.closing_json;
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr); } catch (_) { arr = []; }
  }
  if (!Array.isArray(arr) || !arr.length) return null;
  const pick = arr.find((e) => e && /акт/i.test(String(e.kind || e.type || '')))
    || arr.find((e) => e && (e.no || e.number || e.act_number));
  if (!pick) return null;
  return {
    kind: String(pick.kind || pick.type || 'Акт').trim() || 'Акт',
    no: String(pick.no || pick.number || pick.act_number || '').trim(),
    date: toDdMmYyyy(pick.date || pick.act_date || ''),
  };
}

function buildInvoiceMeta(doc, invoiceText) {
  const d = doc || {};
  const fromText = parsePeriodFromText(invoiceText);
  const fromReq = parsePeriodFromRequestPeriod(d.request_period);
  const periodFrom = fromText.periodFrom || fromReq.periodFrom;
  const periodTo = fromText.periodTo || fromReq.periodTo;
  const hotelFromText = parseHotelFromText(invoiceText);
  const hotelFromComment = parseHotelFromText(d.comment_text);
  const hotelName = hotelFromComment.hotelName || hotelFromText.hotelName;
  const hotelCity = hotelFromComment.hotelCity || hotelFromText.hotelCity;
  const closing = closingFromDoc(d) || parseActFromText(invoiceText);
  return { periodFrom, periodTo, hotelName, hotelCity, closing };
}

/** Безопасно найти файл счёта в uploads (только чтение, без выхода из каталога). */
function resolveInvoiceFile(doc) {
  const urls = [];
  let att = doc && doc.attachments;
  if (typeof att === 'string') {
    try { att = JSON.parse(att); } catch (_) { att = []; }
  }
  if (Array.isArray(att)) {
    for (const a of att) {
      if (a && (a.url || a.path)) urls.push(a.url || a.path);
    }
  }
  if (doc && doc.original_path_url) urls.push(doc.original_path_url);
  for (let u of urls) {
    if (!u) continue;
    try { u = decodeURIComponent(String(u)); } catch (_) { /* оставляем как есть */ }
    u = u.split('#')[0].split('?')[0];
    let rel = '';
    if (u.startsWith('/uploads/')) rel = u.slice('/uploads/'.length);
    else if (u.startsWith('uploads/')) rel = u.slice('uploads/'.length);
    else continue;
    const full = path.resolve(UPLOAD_ROOT, rel);
    if (!full.startsWith(UPLOAD_ROOT + path.sep)) continue;
    try { if (fs.existsSync(full) && fs.statSync(full).isFile()) return full; } catch (_) { /* */ }
  }
  return '';
}

/** Быстрый текстовый слой PDF (без OCR) — только чтобы вытащить период/акт. */
const _textCache = new Map();
async function readInvoiceTextBestEffort(doc) {
  const full = resolveInvoiceFile(doc);
  if (!full) return '';
  let cacheKey = full;
  try {
    const st = fs.statSync(full);
    cacheKey = `${full}|${st.size}|${Math.round(st.mtimeMs)}`;
    const hit = _textCache.get(cacheKey);
    if (hit !== undefined) return hit;
  } catch (_) { /* без кэша */ }
  let out = '';
  const ext = path.extname(full).toLowerCase();
  try {
    if (ext === '.pdf') {
      const ocr = require('./pdf-ocr');
      if (ocr && typeof ocr._tryTextLayer === 'function') {
        const layer = await ocr._tryTextLayer(full);
        if (layer && layer.text) out = String(layer.text);
      }
    } else if (ext === '.txt' || ext === '.csv') {
      out = fs.readFileSync(full, 'utf8').slice(0, 400000);
    }
  } catch (e) {
    console.warn('[obs-letter-summary] текст счёта не прочитан: ' + (e && e.message));
  }
  if (_textCache.size >= 20) {
    const first = _textCache.keys().next().value;
    if (first) _textCache.delete(first);
  }
  _textCache.set(cacheKey, out);
  return out;
}

async function loadInvoiceMeta(doc) {
  const text = await readInvoiceTextBestEffort(doc);
  return buildInvoiceMeta(doc, text);
}

// ─── Главная функция ──────────────────────────────────────────────────────

/**
 * Обобщить позиции, если их больше 20.
 *
 * @param {Array<string|object>} items
 * @param {object} [ctx] — { doc, work, workCtx, invoiceMeta }
 * @returns {object} { enabled:false, total } либо сводка с полями kind,
 *   itemsPhrase, people, periodFrom, periodTo, hotelName, hotelCity, closing...
 */
function summarizeItems(items, ctx = {}) {
  const raw = Array.isArray(items) ? items : [];
  const total = raw.length;
  if (total <= SUMMARY_THRESHOLD) return { enabled: false, total };

  const lines = raw.map(normalizeLine).filter((l) => l.name);
  if (!lines.length) return { enabled: false, total: raw.length };

  const accLines = lines.filter(isAccommodationLine);
  const laundryLines = lines.filter(isLaundryLine);
  const isAccommodation = accLines.length > 0 && accLines.length >= Math.ceil(lines.length / 2);

  const meta = ctx.invoiceMeta || buildInvoiceMeta(ctx.doc || {}, '');

  if (isAccommodation) {
    const corrections = [];
    let people = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const l = lines[i];
      if (!isAccommodationLine(l)) continue;
      if (isCorrectionLine(l)) corrections.push(i + 1);
      else people += 1;
    }
    const hasLaundry = laundryLines.length > 0;
    const city = meta.hotelCity || '';
    const hotelName = meta.hotelName || '';
    return {
      enabled: true,
      total,
      kind: 'accommodation',
      people,
      corrections,
      hasLaundry,
      laundryLines: laundryLines.length,
      hotelName,
      hotelCity: city,
      periodFrom: meta.periodFrom || '',
      periodTo: meta.periodTo || '',
      closing: meta.closing || null,
      // Для ИИ/фолбэка: одна обобщённая строка вместо 80 наименований.
      itemsPhrase: buildAccommodationItemsPhrase({
        people, hasLaundry, hotelName, city,
      }),
    };
  }

  const generic = buildGenericSummary(lines, total);
  return Object.assign({
    enabled: true,
    total,
    periodFrom: meta.periodFrom || '',
    periodTo: meta.periodTo || '',
    closing: meta.closing || null,
  }, generic);
}

function buildAccommodationItemsPhrase({ people, hasLaundry, hotelName, city }) {
  const parts = [];
  if (people > 0) {
    parts.push(`размещение рабочего персонала${city ? ` в г. ${city}` : ''} в количестве ${people} ${plural(people, 'человек', 'человека', 'человек')}`);
  } else {
    parts.push('услуги проживания персонала');
  }
  if (hasLaundry) parts.push('услуги прачечной (стирка)');
  return parts.join(', а также ');
}

module.exports = {
  SUMMARY_THRESHOLD,
  summarizeItems,
  normalizeLine,
  isAccommodationLine,
  isLaundryLine,
  isCorrectionLine,
  buildInvoiceMeta,
  loadInvoiceMeta,
  readInvoiceTextBestEffort,
  resolveInvoiceFile,
  parsePeriodFromText,
  parseHotelFromText,
  parseActFromText,
  plural,
};
