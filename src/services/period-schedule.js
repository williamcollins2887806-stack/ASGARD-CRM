'use strict';
/**
 * Срок по ПЕРИОДАМ — когда заказчик задал график работ.
 *
 * ── Задача (сформулирована РП 14.11.2026) ─────────────────────────────────
 * Раньше весь контракт считался одной цифрой: «18 643 трудосуток / 6 бригад =
 * 3 107 суток». Это бессмысленно для тендера, где работы идут по периодам:
 * в марте чистят один список аппаратов, в августе другой. Заказчик даёт окно
 * на каждый период, и вопрос не «сколько лет на всё», а «сколько бригад нужно
 * в марте, чтобы закрыть мартовский список за 30 дней».
 *
 * Поэтому считаем ПО КАЖДОМУ ПЕРИОДУ отдельно:
 *   1. складываем человеко-часы позиций этого периода;
 *   2. делим на производительность ОДНОЙ бригады → трудодни;
 *   3. проверяем: влезает ли в окно периода при 1 бригаде;
 *   4. не влезает — пробуем 2, 3, 4 бригады;
 *   5. останавливаемся на минимальном числе, которое закрывает период.
 *
 * Ограничители:
 *   • физический: не больше фронтов (аппаратов) в этом периоде — двадцать
 *     бригад не встанут на один теплообменник;
 *   • организационный: `max_crews` (сколько бригад у нас есть вообще).
 *
 * ── Наложение периодов ────────────────────────────────────────────────────
 * Периоды бывают внахлёст («март» и «март–апрель»). Тогда бригады НЕ
 * складываются: пик одновременной работы = сумма бригад по пересекающимся
 * периодам, и именно это число идёт в смету и в МТР. Без этого март и
 * «март–апрель» считались бы дважды.
 */

/**
 * Нормализовать период до стабильного ключа группировки.
 *
 * ── Зачем (тендер 2138, 14.11.2026) ───────────────────────────────────────
 * Модель пишет один период по-разному: «октябрь 2027» и «октябрь»,
 * «Май-Июнь» и «май-июнь 2027», «Март - Апрель» и «Март - апрель».
 * При группировке по сырому тексту получалось 103 периода вместо 49,
 * и объёмы дробились между «разными» периодами. Срок по периодам после
 * этого считался от половинчатых величин.
 *
 * Ключ = месяцы + год: «10-2027», «5-6-2027». Регистр, пробелы, дефисы,
 * «г.» и «год» на ключ не влияют.
 *
 * @param {string} text — период из ДВ
 * @param {number} [year] — год по умолчанию
 * @returns {string}
 */
function periodKey(text, year) {
  const s = String(text || '');

  // ── ISO-диапазон дат: «2027-04-20 — 2027-05-30» (дефект 15.11.2026) ────
  // Периоды из графика заказчика (Прил. 3) приходят как даты, а не как
  // месяцы. `parsePeriod` такие строки не понимает и возвращал ключ
  // `raw:2027-04-20 — 2027-05-30`. Следствие: группировка по «сырому»
  // тексту давала 4 «периода» вместо 4 нормальных, и окно каждого считалось
  // по общей длине, а не по своему: апрель–май получал 61 день вместо 41,
  // и срок в смете выходил 117 дней при потребности 123.
  //
  // Ключ такого периода — месяцы + год, как у остальных: «4-5-2027».
  const iso = s.match(/(\d{4})-(\d{2})-(\d{2})\s*[—–-]\s*(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const y1 = Number(iso[1]);
    const m1 = Number(iso[2]);
    const y2 = Number(iso[4]);
    const m2 = Number(iso[5]);
    if (m1 >= 1 && m1 <= 12 && m2 >= 1 && m2 <= 12) {
      const months = [];
      if (y1 === y2) {
        for (let m = m1; m <= m2; m += 1) months.push(m);
      } else {
        for (let m = m1; m <= 12; m += 1) months.push(m);
        for (let m = 1; m <= m2; m += 1) months.push(m);
      }
      const y = y1 === y2 ? String(y1) : String(y1) + '-' + String(y2);
      return [...new Set(months)].sort((a, b) => a - b).join('-') + '-' + y;
    }
  }

  // ── Диапазон дат в формате ДД.ММ.ГГГГ (дефект 15.11.2026, тендер 2161) ──
  // Модель отдаёт период как «15.03.2027 - 01.05.2027», а `parsePeriod`
  // понимает только месяцы. Ключ выходил `raw:15.03.2027 - 01.05.2027`, и
  // группировка не работала: две записи одного этапа («-» и «—») считались
  // РАЗНЫМИ периодами, бригады суммировались дважды.
  //
  // Здесь переводим в тот же вид, что ISO: месяцы + год → «3-4-2027».
  const ruRu = s.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})\s*[—–-]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (ruRu) {
    const m1 = Number(ruRu[2]);
    const y1 = Number(ruRu[3]);
    const m2 = Number(ruRu[5]);
    const y2 = Number(ruRu[6]);
    if (m1 >= 1 && m1 <= 12 && m2 >= 1 && m2 <= 12) {
      const months = [];
      if (y1 === y2) {
        for (let m = m1; m <= m2; m += 1) months.push(m);
      } else {
        for (let m = m1; m <= 12; m += 1) months.push(m);
        for (let m = 1; m <= m2; m += 1) months.push(m);
      }
      const y = y1 === y2 ? String(y1) : String(y1) + '-' + String(y2);
      return [...new Set(months)].sort((a, b) => a - b).join('-') + '-' + y;
    }
  }

  const parsed = parsePeriod(text, year);
  if (!parsed.months.length) {
    return 'raw:' + String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  }
  const y = (String(text || '').match(/(20\d{2})/) || [])[1] || String(year || '');
  const ms = [...new Set(parsed.months)].sort((a, b) => a - b).join('-');
  return ms + (y ? '-' + y : '');
}

/** Часы одной смены по умолчанию (расчётная модель ASGARD). */
const DEFAULT_SHIFT_HOURS = 12;
/** Человек в бригаде: мастер + слесари. */
const DEFAULT_CREW_SIZE = 5;
/** Производительных часов в смене (с обедом, ПЗР, пересменкой). */
const DEFAULT_H_NET = 9.25;
/** Длина месяца для перевода «сутки → период». Не календарный, а рабочий. */
const DEFAULT_PERIOD_DAYS = 30;

/**
 * Разобрать период в границы дат.
 *
 * Периоды приходят из ведомости как текст («март», «апрель 2027»,
 * «март, июль, сентябрь», «май-июнь», «Март - Апрель»). Разбираем в
 * границы, потому что без них нельзя понять, накладываются периоды или нет.
 *
 * «март, июль, сентябрь» — это НЕ один непрерывный период, а три разных
 * месяца. Схлопывать их в один нельзя: тогда бригада «работает» с марта по
 * сентябрь непрерывно, а на самом деле у неё три коротких выезда.
 *
 * @param {string} text — текст периода из ДВ
 * @param {number} [year] — год по умолчанию
 * @returns {{segments:Array<{start:string,end:string,label:string}>, label:string}}
 */
const MONTHS = {
  январ: 1, феврал: 2, март: 3, апрел: 4, ма: 5, июн: 6,
  июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12
};

function monthOf(word) {
  const w = String(word || '').toLowerCase().replace(/[^а-яё]/g, '');
  if (!w) return null;
  for (const [stem, num] of Object.entries(MONTHS)) {
    if (w.startsWith(stem)) return num;
  }
  return null;
}

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function parsePeriod(text, year) {
  const src = String(text || '').trim();
  const lbl = src || 'без периода';
  if (!src) return { segments: [], label: lbl, months: [] };

  const yFromText = (src.match(/(20\d{2})/) || [])[1];
  const Y = Number(yFromText) || Number(year) || new Date().getUTCFullYear();

  // Разделители полушагов: «март, июль», «март/июль», «март и июль».
  // Дефис НЕ разделяет: «май-июнь» — это диапазон одного периода.
  const parts = src.split(/\s*[,;/]\s*|\s+и\s+/i).map((x) => x.trim()).filter(Boolean);

  const segments = [];
  const months = [];

  for (const part of parts) {
    // Диапазон: «май-июнь», «Март - Апрель».
    const range = part.match(/^([а-яё]+)\s*[-–—]\s*([а-яё]+)/i);
    if (range) {
      const m1 = monthOf(range[1]);
      const m2 = monthOf(range[2]);
      if (m1 && m2) {
        months.push(m1, m2);
        segments.push({
          start: `${Y}-${String(m1).padStart(2, '0')}-01`,
          end: `${Y}-${String(m2).padStart(2, '0')}-${lastDayOfMonth(Y, m2)}`,
          label: part
        });
        continue;
      }
    }
    const m = monthOf(part);
    if (m) {
      months.push(m);
      segments.push({
        start: `${Y}-${String(m).padStart(2, '0')}-01`,
        end: `${Y}-${String(m).padStart(2, '0')}-${lastDayOfMonth(Y, m)}`,
        label: part
      });
      continue;
    }
    // Числовые даты: «01.03.2027–31.03.2027» или «2027-03-01».
    const iso = part.match(/(20\d{2}-\d{2}-\d{2})\s*[–—-]\s*(20\d{2}-\d{2}-\d{2})/);
    if (iso) {
      segments.push({ start: iso[1], end: iso[2], label: part });
      continue;
    }
    const one = part.match(/(20\d{2}-\d{2}-\d{2})/);
    if (one) {
      segments.push({ start: one[1], end: one[1], label: part });
    }
  }

  return { segments, label: lbl, months };
}

/** Пересекаются ли два отрезка дат (включительно). */
function overlaps(a, b) {
  if (!a || !b || !a.start || !b.end || !b.start || !b.end) return false;
  return a.start <= b.end && b.start <= a.end;
}

/** Сутки между датами включительно. */
function spanDays(seg) {
  if (!seg || !seg.start || !seg.end) return null;
  const s = Date.parse(seg.start + 'T00:00:00Z');
  const e = Date.parse(seg.end + 'T00:00:00Z');
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  return Math.round((e - s) / 86400000) + 1;
}

/**
 * Главная функция: срок и бригады ПО КАЖДОМУ ПЕРИОДУ.
 *
 * @param {object} p
 * @param {Array} p.positions — позиции ДВ с mh (чел·ч), objects, period
 * @param {number} [p.shift_hours]
 * @param {number} [p.crew_size]
 * @param {number} [p.h_net]
 * @param {number} [p.shifts_per_day]
 * @param {number} [p.max_crews] — сколько бригад есть вообще
 * @param {number} [p.period_days] — окно по умолчанию, если периода нет
 * @param {number} [p.year] — год для периодов без года
 * @returns {object}
 */
function planByPeriods(p) {
  const o = p || {};
  const positions = Array.isArray(o.positions) ? o.positions : [];
  const crewSize = Number(o.crew_size) > 0 ? Number(o.crew_size) : DEFAULT_CREW_SIZE;
  const hNet = Number(o.h_net) > 0 ? Number(o.h_net) : DEFAULT_H_NET;
  const shiftHours = Number(o.shift_hours) > 0 ? Number(o.shift_hours) : DEFAULT_SHIFT_HOURS;
  const shifts = Number(o.shifts_per_day) > 0 ? Number(o.shifts_per_day) : 1;
  const maxCrews = Math.max(1, Number(o.max_crews) || 8);
  const defaultWindow = Number(o.period_days) > 0 ? Number(o.period_days) : DEFAULT_PERIOD_DAYS;
  // Год: из явного параметра → из самих периодов → текущий.
  // Дефект: `new Date()` давал 2026 для тендера 2027 года, и окна периодов
  // уезжали на год назад — «март 2027» становился «март 2026».
  const year = Number(o.year) > 0 ? Number(o.year) : (() => {
    for (const pos of positions) {
      const m = String(pos.period || '').match(/(20\d{2})/);
      if (m) return Number(m[1]);
    }
    return new Date().getUTCFullYear();
  })();

  // Производительность одной бригады: человек × производительные часы.
  const crewCapacity = crewSize * hNet * shifts;

  // ── Группировка по периоду ────────────────────────────────────────────────
  // Ключ — НОРМАЛИЗОВАННЫЙ период (месяцы+год), а не сырой текст: иначе
  // «октябрь» и «октябрь 2027» считались разными периодами, и объём
  // дробился между ними (103 периода вместо 49 на #2138).
  const groups = new Map();
  for (const pos of positions) {
    const mh = Number(pos.mh) || 0;
    if (!(mh > 0)) continue;
    const rawLabel = String(pos.period || '').trim();
    const key = periodKey(rawLabel || pos.period_start || '', year);
    const g = groups.get(key) || {
      key, mh: 0, positions: 0, units: 0,
      labels: new Set(), fromPositions: []
    };
    if (rawLabel) g.labels.add(rawLabel);
    g.mh += mh;
    g.positions += 1;
    const objs = Array.isArray(pos.objects) ? pos.objects : [];
    g.units += objs.reduce((a, x) => a + (Number(x && x.qty) || 0), 0);
    if (pos.period_start && pos.period_end) {
      g.fromPositions.push({ start: pos.period_start, end: pos.period_end });
    }
    groups.set(key, g);
  }

  // ── Периоды: окно, бригады, срок ──────────────────────────────────────────
  const periods = [];
  for (const g of groups.values()) {
    // Метка — самый информативный вариант из встреченных: «октябрь 2027»
    // читаемее, чем «октябрь». Если года нигде нет — берём первый.
    const labels = [...(g.labels || [])];
    const rawLabel = labels.find((x) => /20\d{2}/.test(x)) || labels[0] || g.key;
    const parsed = parsePeriod(rawLabel, year);
    // Окно периода: из дат позиций → из текста периода → по умолчанию.
    let segs = parsed.segments;
    if (!segs.length && g.fromPositions.length) {
      segs = [{ start: g.fromPositions[0].start, end: g.fromPositions[0].end, label: g.key }];
    }
    // Окно на ОДИН сегмент. «март, июль, сентябрь» — три окна по месяцу,
    // работы внутри каждого делятся поровну (заказчик даёт месяц на список).
    const perSeg = segs.length ? segs : [{ start: null, end: null, label: g.key }];
    const windowDays = perSeg.map((s) => spanDays(s)).filter((x) => x > 0);
    // Работа дробится по сегментам пропорционально окну.
    const totalWindow = windowDays.reduce((a, b) => a + b, 0);
    const mhPerSeg = perSeg.length === 1
      ? [g.mh]
      : perSeg.map((s, i) => (totalWindow > 0
        ? g.mh * ((windowDays[i] || 0) / totalWindow)
        : g.mh / perSeg.length));

    const unitsPerSeg = perSeg.length === 1 ? [g.units] : perSeg.map(() => g.units / perSeg.length);

    perSeg.forEach((seg, i) => {
      const mh = mhPerSeg[i];
      if (!(mh > 0)) return;
      const win = windowDays[i] || defaultWindow;
      const crewDays = mh / crewCapacity;

      // ── Подбор бригад: минимальное C, закрывающее окно ──────────────────
      // Ваш алгоритм: «1 установка не справится — берём 2, смотрим снова».
      // Физический потолок — число аппаратов в этом окне: двадцать бригад
      // на один теплообменник не встанут. Но не меньше 1.
      const unitsHere = Number(unitsPerSeg[i]) || 0;
      const physCap = unitsHere > 0 ? Math.max(1, Math.ceil(unitsHere)) : maxCrews;
      const cap = Math.min(physCap, maxCrews);

      let crews = 1;
      while (crews < cap && crewDays / crews > win) crews += 1;

      const workDays = Math.ceil(crewDays / crews);
      const fits = workDays <= win;
      // Если даже на потолке не влезаем — честно говорим, сколько нужно.
      const crewsNeeded = crewDays > 0 ? Math.ceil(crewDays / win) : 1;

      periods.push({
        key: g.key,
        label: seg.label || rawLabel,
        start: seg.start,
        end: seg.end,
        window_days: win,
        mh: Math.round(mh),
        positions: g.positions,
        units: Math.round(unitsHere),
        crew_days: Math.round(crewDays * 10) / 10,
        crews,
        crews_needed: crewsNeeded,
        crews_cap: cap,
        people: crews * crewSize,
        work_days: workDays,
        fits,
        shortfall: !fits && crews >= cap,
        // Сколько людей нужно, чтобы уложиться в окно при потолке бригад.
        people_needed: !fits ? Math.ceil(crewDays / win) * crewSize : null
      });
    });
  }

  periods.sort((a, b) => String(a.start || a.key).localeCompare(String(b.start || b.key)));

  // ── Пик одновременной работы (наложение периодов) ─────────────────────────
  // Бригады НЕ складываем слепо: «март» и «март–апрель» идут параллельно,
  // и в марте нужна сумма их бригад, а не две отдельные смены.
  //
  // Считаем по КАЛЕНДАРНОМУ МЕСЯЦУ, а не по пересечению отрезков: позиции
  // одной группы («март, июль, сентябрь») дают три сегмента, и попарное
  // пересечение завышало пик. Месяц — общая мера: бригада, работающая
  // «март-апрель», занимает март целиком.
  const monthLoad = new Map();
  for (const x of periods) {
    if (!x.start) continue;
    const from = x.start.slice(0, 7);
    const to = (x.end || x.start).slice(0, 7);
    let [fy, fm] = from.split('-').map(Number);
    const [ty, tm] = to.split('-').map(Number);
    // Растягиваем бригады периода по ВСЕМ месяцам его окна: бригада,
    // занятая весь март-апрель, не может параллельно работать в апреле
    // на другом объекте.
    const months = [];
    while (fy < ty || (fy === ty && fm <= tm)) {
      months.push(`${fy}-${String(fm).padStart(2, '0')}`);
      fm += 1;
      if (fm > 12) { fm = 1; fy += 1; }
      if (months.length > 36) break;
    }
    // Бригады периода делятся поровну между месяцами его окна.
    const perMonth = months.length ? x.crews / months.length : x.crews;
    for (const m of months) monthLoad.set(m, (monthLoad.get(m) || 0) + perMonth);
  }
  let peakCrews = 0;
  let peakAt = null;
  for (const [m, c] of monthLoad.entries()) {
    if (c > peakCrews) { peakCrews = c; peakAt = m; }
  }
  peakCrews = Math.ceil(peakCrews);

  const totalMh = periods.reduce((s, x) => s + x.mh, 0);
  const totalCrewDays = periods.reduce((s, x) => s + x.crew_days, 0);

  // Суммы по людям: сколько человеко-смен за весь контракт.
  const peopleShiftTotal = periods.reduce((s, x) => s + x.work_days * x.people, 0);

  // ── КАЛЕНДАРНЫЙ СРОК ПО ГРАФИКУ ЗАКАЗЧИКА ────────────────────────────────
  //
  // ── Почему не «mh / (люди × часы × смены)» ───────────────────────────────
  // Та формула предполагает, что ВСЕ бригады работают непрерывно с первого
  // дня до последнего. На тендере с графиком по месяцам это физически
  // невозможно: в марте заказчик даёт один список аппаратов, в июле другой,
  // между ними объект работает на других подрядчиках.
  //
  // На #2138 формула давала 77 сут «срока», хотя работы идут 12 месяцев:
  // 77 сут — это не срок, а «сколько заняло бы, если всё параллельно».
  // Заказчику в ТКП такое писать нельзя — это неправда.
  //
  // Правильный срок = от первого дня первого периода до последнего дня
  // последнего. Внутри этих окон бригады подобраны так, чтобы каждый период
  // закрывался в своё окно (см. подбор выше).
  const dated = periods.filter((x) => x.start && x.end);
  const calendarDays = (() => {
    if (!dated.length) return null;
    const starts = dated.map((x) => x.start).sort();
    const ends = dated.map((x) => x.end).sort();
    const span = spanDays({ start: starts[0], end: ends[ends.length - 1] });
    return span > 0 ? span : null;
  })();

  // Сумма РАБОЧИХ суток по всем периодам (сколько реально работаем).
  // Это НЕ календарный срок: периоды идут внахлёст, и суммы не складываются.
  const workDaysSum = periods.reduce((s, x) => s + (Number(x.work_days) || 0), 0);

  // Рабочий срок внутри календаря: сколько суток из календаря заняты работой.
  // Нужно, чтобы РП видел разницу «12 месяцев по календарю» vs «сколько из
  // них реально работаем».
  const busyDays = (() => {
    // Объединяем интервалы работы (без пересечений) — это занятые сутки.
    const spans = dated.map((x) => ({ start: x.start, end: x.end }))
      .sort((a, b) => a.start.localeCompare(b.start));
    if (!spans.length) return null;
    let total = 0;
    let cur = null;
    for (const sp of spans) {
      if (!cur) { cur = { start: sp.start, end: sp.end }; continue; }
      // Пересекается или стыкуется — расширяем текущий интервал.
      if (sp.start <= cur.end) {
        if (sp.end > cur.end) cur.end = sp.end;
      } else {
        total += spanDays(cur) || 0;
        cur = { start: sp.start, end: sp.end };
      }
    }
    if (cur) total += spanDays(cur) || 0;
    return total > 0 ? total : null;
  })();

  // ── Предупреждения ────────────────────────────────────────────────────────
  const warnings = [];
  const over = periods.filter((x) => x.shortfall);
  if (over.length) {
    warnings.push(`${over.length} период(ов) не закрывается даже при ${maxCrews} бригадах — `
      + 'нужны доп. люди или сдвиг срока: '
      + over.slice(0, 3).map((x) => `${x.key} (нужно ${x.people_needed} чел.)`).join(', '));
  }
  const noPeriod = periods.filter((x) => !x.start);
  if (noPeriod.length) {
    warnings.push(`${noPeriod.length} период(ов) без дат — окно принято ${defaultWindow} сут`);
  }

  return {
    ok: periods.length > 0,
    periods,
    // Итоги для сметы и МТР.
    total_mh: Math.round(totalMh),
    total_crew_days: Math.round(totalCrewDays * 10) / 10,
    // ── Срок по графику заказчика ────────────────────────────────────────
    // calendar_days — от первого дня первого периода до последнего дня
    // последнего. Это то, что пишется в ТКП как срок выполнения работ.
    calendar_days: calendarDays,
    calendar_start: dated.length ? dated.map((x) => x.start).sort()[0] : null,
    calendar_end: dated.length ? dated.map((x) => x.end).sort().slice(-1)[0] : null,
    // Сумма рабочих суток по периодам (периоды внахлёст — сумма не равна сроку).
    work_days_sum: Math.round(workDaysSum * 10) / 10,
    // Сколько суток из календаря реально занято работой.
    busy_days: busyDays,
    periods_dated: dated.length,
    peaks: {
      crews: peakCrews,
      at: peakAt,
      people: peakCrews > 0 ? peakCrews * crewSize : null
    },
    // Для обратной совместимости с полями плана.
    peak_crews: peakCrews,
    peak_at: peakAt,
    peak_people: peakCrews > 0 ? peakCrews * crewSize : null,
    // Загрузка по месяцам: сколько бригад занято в каждом календарном месяце.
    // Это то, что нужно МТР и смете — не «период», а конкретный месяц.
    month_load: [...monthLoad.entries()]
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
      .map(([month, crews]) => ({ month, crews: Math.ceil(crews) })),
    people_shift_total: Math.round(peopleShiftTotal),
    crew_size: crewSize,
    shift_hours: shiftHours,
    shifts_per_day: shifts,
    h_net: hNet,
    max_crews: maxCrews,
    warnings,
    // Диагностика: сколько периодов реально было в данных.
    periods_count: periods.length
  };
}

module.exports = {
  planByPeriods,
  periodKey,
  parsePeriod,
  spanDays,
  overlaps,
  DEFAULT_PERIOD_DAYS,
  DEFAULT_CREW_SIZE,
  DEFAULT_H_NET
};
