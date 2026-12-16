/**
 * ASGARD CRM — периоды работ из графика производства работ (Приложение № 3).
 *
 * ── Зачем (дефект 15.11.2026, тендер 2164) ────────────────────────────────
 * В смете заказчика (Прил. 1,2) периодов НЕТ — есть только строки работ.
 * Периоды лежат в отдельном документе «График производства работ»
 * (Прил. 3), причём не колонкой, а ТЕКСТОМ в названии этапа:
 *
 *   «Расшлаковка ... котла П-67 ст.№3: Начало этапа 20.04.2027г.
 *    Окончание этапа - 30.05.2027г.»
 *
 * Парсер excel-structure ищет период в колонке, поэтому находил 0 из 67
 * позиций. Итог: две трети объёма (55 905 чел·ч из 84 260) висели без
 * периода, срок размазывался на «raw::», и план не мог разложить бригады
 * по месяцам.
 *
 * Здесь периоды читаются из текста графика: для каждого этапа берём даты и
 * привязываем к позициям ДВ по совпадению названия (котёл ст.№N, КШ,
 * золоспуски). Привязка не угадывается: нет совпадения — позиция остаётся
 * без периода, и это честно видно в отчёте.
 */

'use strict';

/** «20.04.2027» → ISO «2027-04-20» */
function toIso(dmy) {
  const m = String(dmy || '').match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (!m) return null;
  const d = Number(m[1]);
  const mo = Number(m[2]);
  const y = Number(m[3]);
  if (!(d >= 1 && d <= 31 && mo >= 1 && mo <= 12 && y >= 2000 && y <= 2100)) return null;
  return y + '-' + String(mo).padStart(2, '0') + '-' + String(d).padStart(2, '0');
}

/**
 * Нормализует название для сравнения: нижний регистр, без пунктуации.
 *
 * @param {string} s
 * @returns {string}
 */
function norm(s) {
  return String(s || '').toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^а-яa-z0-9№\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Достаёт ключевые признаки объекта из названия этапа/работы.
 *
 * Нужно, чтобы привязать этап к позициям ДВ: в графике этап называется
 * «…котла П-67 ст.№3», а в смете — «…(верхний пакет КПП=4284 м2)» или
 * «…котла П-67 ст.№3». Совпадения по полному тексту не будет никогда,
 * а по «ст.№3» / «КШ» / «золоспуск» — будет.
 *
 * @param {string} text
 * @returns {{station:string|null, kind:string|null, block:string|null}}
 */
function markers(text) {
  const t = norm(text);
  const st = t.match(/ст\s*№?\s*(\d{1,2})/);
  const block = t.match(/бл(?:ок|\.)?\s*№?\s*(\d{1,2})/);
  let kind = null;
  if (/(^|\s)кш(\s|$)|камер\w* шлакоудален|шлакоудален|золоспуск/.test(t)) kind = 'ks';
  else if (/батарей\w* циклон|циклон/.test(t)) kind = 'cyclone';
  else if (/расшлаковк|прорезк|конвективн/.test(t)) kind = 'boiler';
  return {
    station: st ? String(Number(st[1])) : null,
    block: block ? String(Number(block[1])) : null,
    kind
  };
}

/**
 * Разбирает график производства работ в список этапов с датами.
 *
 * Понимает два формата:
 *   1. Текст в названии: «Начало этапа 20.04.2027г. Окончание этапа - 30.05.2027г.»
 *   2. Отдельные колонки «Начало» / «Окончание» с датами.
 *
 * @param {string} text — OCR документа графика
 * @returns {Array<{label:string, start:string, end:string, markers:object, source:string}>}
 */
function parseScheduleStages(text) {
  const src = String(text || '');
  if (!src) return [];

  const stages = [];
  const seen = new Set();

  // ── Формат 1: даты внутри текста этапа ────────────────────────────────
  const DATE = '(\\d{1,2}\\.\\d{1,2}\\.\\d{4})';
  const reStage = new RegExp(
    '(начало\\s+(?:этапа\\s*)?[-–—:]?\\s*' + DATE + ')'
    + '[\\s\\S]{0,120}?'
    + '(окончани\\w*\\s+(?:этапа\\s*)?[-–—:]?\\s*' + DATE + ')',
    'gi'
  );
  let m;
  while ((m = reStage.exec(src)) !== null) {
    const start = toIso(m[2]);
    const end = toIso(m[3]);
    if (!start || !end) continue;
    // Название этапа — текст перед «Начало». Берём до 300 символов назад,
    // отрезая по предыдущей строке-разделителю.
    const before = src.slice(Math.max(0, m.index - 320), m.index);
    const label = before.split(/[\n\r]/).filter((x) => x.trim()).pop() || before;
    const clean = String(label).replace(/^[IVXІ\d]+\.?\s*\|?\s*/i, '').trim().slice(0, 240);
    const key = start + '|' + end + '|' + norm(clean).slice(0, 60);
    if (seen.has(key)) continue;
    seen.add(key);
    stages.push({
      label: clean || ('этап ' + start + '—' + end),
      start, end,
      markers: markers(clean),
      source: 'text_dates'
    });
  }

  // ── Формат 2: колонки «Начало» и «Окончание» ──────────────────────────
  // Строка вида «… | 20.04.2027 | 30.05.2027 |». Берём пары дат в строке.
  if (!stages.length) {
    const lines = src.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const ln = lines[i];
      const dates = (ln.match(/\d{1,2}\.\d{1,2}\.\d{4}/g) || []);
      if (dates.length < 2) continue;
      const start = toIso(dates[0]);
      const end = toIso(dates[1]);
      if (!start || !end) continue;
      const clean = ln.split(/\d{1,2}\.\d{1,2}\.\d{4}/)[0]
        .replace(/[|;]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
      const key = start + '|' + end + '|' + norm(clean).slice(0, 60);
      if (seen.has(key)) continue;
      seen.add(key);
      stages.push({ label: clean || ('этап ' + start + '—' + end), start, end, markers: markers(clean), source: 'date_columns' });
    }
  }

  return stages;
}

/**
 * Ставит `period` позициям ДВ по этапам графика.
 *
 * Привязка по признакам объекта (котёл ст.№N / КШ / циклон). Если у этапа
 * признаков нет — этап единственный, и позиции без периода получают его.
 * Если этапов несколько и совпадения нет, позиция остаётся без периода:
 * выдумывать дату нельзя, она определяет срок и командировочные.
 *
 * @param {Array} positions — позиции ДВ
 * @param {Array} stages — результат parseScheduleStages
 * @returns {{positions:Array, filled:number, unmatched:number, stages:Array, by_stage:object}}
 */
function applySchedulePeriods(positions, stages) {
  const list = Array.isArray(positions) ? positions : [];
  const st = Array.isArray(stages) ? stages : [];
  if (!list.length || !st.length) {
    return {
      positions: list,
      filled: 0,
      unmatched: list.filter((p) => !p.period).length,
      stages: st,
      by_stage: {}
    };
  }

  // Этапы, у которых есть признаки объекта — их можно сопоставить точечно.
  const keyed = st.filter((s) => s.markers && (s.markers.station || s.markers.kind || s.markers.block));
  const onlyOne = st.length === 1 ? st[0] : null;

  let filled = 0;
  const byStage = {};

  const out = list.map((p) => {
    if (!p || typeof p !== 'object') return p;
    // ── Унификация подписи периода (дефект 15.11.2026) ──────────────────
    // Модель пишет «20.04.2027 — 30.05.2027», наши правила — «2027-04-20 —
    // 2027-05-30». Для планировщика это РАЗНЫЕ периоды: он группирует по
    // строке ключа, и один этап разваливается на два, каждый со своим
    // расчётом бригад. Приводим всё к одному виду (ISO через тире) по датам,
    // если они есть.
    if (p.period_start && p.period_end) {
      const label0 = p.period_start + ' — ' + p.period_end;
      filled += 1;
      byStage[label0] = (byStage[label0] || 0) + 1;
      return Object.assign({}, p, {
        period: label0,
        period_source: p.period_source || 'model'
      });
    }
    // Есть только текстовая подпись — даты из неё достаём, чтобы ключ был
    // единым. Не получилось — оставляем как есть.
    if (p.period) {
      const dm = String(p.period).match(/(\d{1,2}\.\d{1,2}\.\d{4})\s*[—–-]\s*(\d{1,2}\.\d{1,2}\.\d{4})/);
      if (dm) {
        const s0 = toIso(dm[1]);
        const e0 = toIso(dm[2]);
        if (s0 && e0) {
          const label0 = s0 + ' — ' + e0;
          byStage[label0] = (byStage[label0] || 0) + 1;
          return Object.assign({}, p, { period: label0, period_start: s0, period_end: e0, period_source: p.period_source || 'model' });
        }
      }
      byStage[p.period] = (byStage[p.period] || 0) + 1;
      return p;
    }
    const pm = markers(p.name);

    // 1. Точное совпадение по станции (ст.№N) и типу работ.
    let hit = keyed.find((s) => {
      const sm = s.markers;
      if (pm.station && sm.station) {
        if (pm.station !== sm.station) return false;
        // Тип работ должен совпасть, если он известен у обоих.
        if (pm.kind && sm.kind && pm.kind !== sm.kind) return false;
        return true;
      }
      // Без станции в позиции — сверяем тип работ.
      if (pm.kind && sm.kind && pm.kind === sm.kind) return true;
      return false;
    });
    // 2. Единственный этап — берём его.
    if (!hit && onlyOne) hit = onlyOne;

    if (!hit) return p;
    filled += 1;
    const label = hit.start + ' — ' + hit.end;
    byStage[label] = (byStage[label] || 0) + 1;
    return Object.assign({}, p, {
      period: label,
      period_start: hit.start,
      period_end: hit.end,
      period_source: 'schedule'
    });
  });

  return {
    positions: out,
    filled,
    unmatched: out.filter((q) => !q.period).length,
    stages: st,
    by_stage: byStage
  };
}

/**
 * Определяет, к какой секции сметы относится каждая строка.
 *
 * ── Зачем (дефект 15.11.2026, тендер 2164) ────────────────────────────────
 * Смета заказчика — это НЕСКОЛЬКО блоков подряд, по одному на котёл:
 *
 *   [стр.16] «Смета филиала № … Зак_B000034968» → Котел П-67 блок 2, ст.№2
 *   [стр.75] «Смета филиала № … Зак_B000034966» → Котел П-67 блок 1, ст.№1
 *   [стр.134] «Смета филиала № … Зак_B000034964» → Котел П-67 блок 3, ст.№3
 *
 * Сами строки работ номер котла НЕ содержат: «Расшлаковка … (верхний пакет
 * КПП=4284 м2)». Поэтому 40 позиций (55 905 чел·ч — две трети объёма)
 * оставались без периода: сопоставить их с этапами графика было нечем.
 *
 * Здесь по позиции строки в листе определяем блок и достаём номер котла из
 * заголовка блока.
 *
 * @param {string} text — OCR листа «Смета для ТЗ»
 * @returns {Array<{from:number, to:number, station:string|null, code:string|null, label:string}>}
 */
function parseSmetaSections(text) {
  const src = String(text || '');
  if (!src) return [];
  const lines = src.split(/\r?\n/);

  // Заголовок блока: «Смета филиала № | Зак_B000034968 ( 1 ) …»
  const heads = [];
  lines.forEach((ln, i) => {
    if (!/Смета филиала/i.test(ln)) return;
    const codeM = ln.match(/Зак_[A-Za-z0-9]+/);
    heads.push({ line: i, code: codeM ? codeM[0] : null });
  });
  if (!heads.length) return [];

  // Для каждого блока номер котла берём из ближайшей строки «bgr_…, Котел
  // П-67 блок N: … ст.№M» ниже заголовка (там он есть в 100 % случаев).
  const sections = [];
  for (let h = 0; h < heads.length; h += 1) {
    const from = heads[h].line;
    const to = h + 1 < heads.length ? heads[h + 1].line - 1 : lines.length - 1;
    let station = null;
    let label = '';
    // Ищем строку «…Котел П-67 … ст.№N» НИЖЕ заголовка. Не ограничиваемся
    // 12 строками: шапка секции (наименование работ/объекта, вид ремонта,
    // сметная стоимость, основание, затем строка таблицы) занимает до 10
    // строк, и жёсткий лимит отрезал её на третьей секции #2164.
    for (let i = from + 1; i <= Math.min(to, from + 30); i += 1) {
      const ln = lines[i] || '';
      if (!/Котел|котёл/i.test(ln)) continue;
      const mk = markers(ln);
      if (mk.station) {
        station = mk.station;
        label = ln.replace(/\s+/g, ' ').slice(0, 100);
        break;
      }
      if (!station && mk.block) {
        station = mk.block;
        label = ln.replace(/\s+/g, ' ').slice(0, 100);
        // Не break: ниже может быть точное «ст.№N», оно точнее блока.
      }
    }
    sections.push({ from, to, station, code: heads[h].code, label });
  }
  return sections;
}

/**
 * Проставляет период позициям по секциям сметы.
 *
 * Работает в паре с `parseSmetaSections`: зная строку позиции в листе и
 * номер котла секции, находим этап графика с тем же номером.
 *
 * @param {Array} positions — позиции ДВ (нужен `source_row_no` с номером строки)
 * @param {Array} sections — из parseSmetaSections
 * @param {Array} stages — из parseScheduleStages
 * @returns {{positions:Array, filled:number, unmatched:number}}
 */
function applySectionPeriods(positions, sections, stages) {
  const list = Array.isArray(positions) ? positions : [];
  const secs = Array.isArray(sections) ? sections : [];
  const stg = Array.isArray(stages) ? stages : [];
  if (!list.length || !secs.length || !stg.length) {
    return { positions: list, filled: 0, unmatched: list.filter((p) => !p.period).length };
  }
  // Этапы по номеру котла.
  const byStation = new Map();
  for (const s of stg) {
    if (s.markers && s.markers.station) {
      if (!byStation.has(s.markers.station)) byStation.set(s.markers.station, s);
    }
  }
  if (!byStation.size) return { positions: list, filled: 0, unmatched: list.filter((p) => !p.period).length };

  let filled = 0;
  const out = list.map((p) => {
    if (!p || typeof p !== 'object') return p;
    if (p.period) return p;
    // Номер строки листа лежит в хвосте source_row_no: «Смета для ТЗ#89».
    const rn = String(p.source_row_no || '').match(/(\d+)\s*$/);
    if (!rn) return p;
    const lineNo = Number(rn[1]);
    const sec = secs.find((s) => lineNo >= s.from && lineNo <= s.to);
    if (!sec || !sec.station) return p;
    const stage = byStation.get(sec.station);
    if (!stage) return p;
    filled += 1;
    return Object.assign({}, p, {
      period: stage.start + ' — ' + stage.end,
      period_start: stage.start,
      period_end: stage.end,
      period_source: 'smeta_section',
      station: sec.station
    });
  });
  return { positions: out, filled, unmatched: out.filter((q) => !q.period).length };
}

/**
 * Полный проход: текст графика → этапы → периоды в позициях.
 *
 * @param {Array} positions
 * @param {string} scheduleText — OCR документа графика (может быть пустым)
 * @param {string} [smetaText] — OCR листа сметы (для привязки по секциям)
 * @returns {{positions:Array, filled:number, unmatched:number, stages:Array, by_stage:object, found_stages:number}}
 */
function applyScheduleFromText(positions, scheduleText, smetaText) {
  const stages = parseScheduleStages(scheduleText);
  if (!stages.length) {
    return {
      positions: Array.isArray(positions) ? positions : [],
      filled: 0,
      unmatched: (Array.isArray(positions) ? positions : []).filter((p) => !p.period).length,
      stages: [],
      by_stage: {},
      found_stages: 0
    };
  }

  // Проход 1: по прямым признакам в названии (ст.№N, КШ).
  const r1 = applySchedulePeriods(positions, stages);
  let pos = r1.positions;
  let filled = r1.filled;

  // Проход 2: по секциям сметы — для строк, где номера котла в названии нет.
  // Две трети объёма на #2164 пришлись именно на них.
  if (smetaText) {
    const sections = parseSmetaSections(smetaText);
    if (sections.length) {
      const r2 = applySectionPeriods(pos, sections, stages);
      pos = r2.positions;
      filled += r2.filled;
    }
  }

  const byStage = {};
  for (const p of pos) {
    if (p && p.period) byStage[p.period] = (byStage[p.period] || 0) + 1;
  }

  return {
    positions: pos,
    filled,
    unmatched: pos.filter((q) => !q.period).length,
    stages,
    by_stage: byStage,
    found_stages: stages.length
  };
}

module.exports = {
  toIso,
  markers,
  parseScheduleStages,
  parseSmetaSections,
  applySchedulePeriods,
  applySectionPeriods,
  applyScheduleFromText
};
