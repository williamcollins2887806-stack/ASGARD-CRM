'use strict';
/**
 * visit-plan.js — график заездов из данных анализа. БЕЗ ДЕНЕГ.
 *
 * Задача: одна и та же работа в сентябре и декабре — это ДВЕ позиции и ДВА
 * заезда. Нужно понять, едет бригада на объект один раз на весь объём или
 * приезжает 2–10+ раз, и показать это РП как график (Гант): кто, когда,
 * сколько дней и человеко-часов в каждом заезде.
 *
 * ВАЖНО: здесь НЕ считаются рубли. Деньги (дорога, проживание, пайковые,
 * мобилизация) появляются только в просчёте — там `trip_count` умножает
 * соответствующие строки. Анализ отвечает на вопрос «сколько и когда едем»,
 * просчёт — «сколько это стоит».
 *
 * Источники режима, по приоритету:
 *   1. Модель (`PROMPT-dv-v1.md`) — она читает график в любом виде:
 *      ВОР, отдельный файл «График работ», приложение к ТЗ, таблица, фраза.
 *   2. Детерминированный `schedule-extract.extractVisitPeriods` — подсказка
 *      и страховка, если модель промолчала.
 *   3. Периоды самих позиций ДВ (`period`, `period_start`, `visit_id`).
 * Сомнение или конфликт — `unconfirmed: true` и пробел `schedule_mode`,
 * а не молчаливая догадка.
 */

const scheduleExtract = require('./schedule-extract');

const LUNCH_SHIFT_HOURS = 12;
/**
 * Разрыв между заездами, при котором это ОДИН заезд, а не два.
 *
 * ── Почему 25 дней ────────────────────────────────────────────────────────
 * Правило заказчика (12.11.2026): если между работами меньше трёх с половиной
 * недель, бригада НЕ едет домой. Она ждёт на объекте, и это дешевле, чем
 * гонять людей туда-обратно (дорога × 2 + мобилизация на каждый приезд).
 * Больше 25 дней — демобилизация и новый заезд.
 *
 * Было: 3 дня. Это склеивало только стык смен и выходные, а «май» и «июнь»
 * считались двумя заездами с полной логистикой на каждый — при том что
 * люди никуда не уезжали.
 *
 * ВАЖНО: это про КАЛЕНДАРНЫЙ разрыв между работами, а не про длину работ.
 * Простой внутри заезда оплачивается отдельно (ставка ожидания).
 */
const STAY_GAP_DAYS = 25;
/** Доля заполнения календаря, при которой демобилизация бессмысленна. */
const STAY_FILL_RATIO = 0.6;

/**
 * Ключ месяца YYYY-MM из даты или ярлыка периода.
 * Универсально: мойка/сварка/стройка — без привязки к заказчику.
 */
function periodMonthKey(v) {
  const start = String((v && (v.period_start || v.start)) || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(start)) return start;
  const end = String((v && (v.period_end || v.end)) || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(end)) return end;
  const label = String((v && (v.label || v.period)) || '').toLowerCase();
  const months = [
    ['январ', '01'], ['феврал', '02'], ['март', '03'], ['апрел', '04'],
    ['ма[йяею]', '05'], ['июн', '06'], ['июл', '07'], ['август', '08'],
    ['сентябр', '09'], ['октябр', '10'], ['ноябр', '11'], ['декабр', '12']
  ];
  let mm = null;
  for (const [stem, num] of months) {
    if (new RegExp(stem, 'i').test(label)) { mm = num; break; }
  }
  const y = label.match(/(20\d{2})/);
  if (mm && y) return y[1] + '-' + mm;
  if (mm) return 'xxxx-' + mm;
  return null;
}

function daysBetween(aIso, bIso) {
  if (!aIso || !bIso) return null;
  const a = Date.parse(String(aIso).slice(0, 10));
  const b = Date.parse(String(bIso).slice(0, 10));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

function calendarWorkDaysInRange(start, end) {
  const s = Date.parse(String(start || '').slice(0, 10));
  const e = Date.parse(String(end || '').slice(0, 10));
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return null;
  // Примерно 5/7 календарных суток — рабочие.
  const cal = Math.round((e - s) / 86400000) + 1;
  return Math.max(1, Math.round(cal * 5 / 7));
}

/**
 * Склеить смежные периоды в заезды-пребывания.
 * Период ВОР ≠ автоматически выезд: месяц на 25 суток работ — один заезд.
 *
 * @param {Array} visits — сырые заезды (по периодам)
 * @returns {Array} кластеры
 */
function clusterAdjacentVisits(visits) {
  const list = (Array.isArray(visits) ? visits : [])
    .map((v, i) => Object.assign({}, v, {
      _sort: periodMonthKey(v) || String(v.period_start || '') || ('z' + i)
    }))
    .sort((a, b) => String(a._sort).localeCompare(String(b._sort)));
  if (list.length <= 1) {
    return list.map((v, i) => {
      const out = Object.assign({}, v);
      delete out._sort;
      out.id = out.id || ('v' + (i + 1));
      return out;
    });
  }

  const clusters = [];
  let cur = null;
  for (const v of list) {
    const clean = Object.assign({}, v);
    delete clean._sort;
    if (!cur) {
      cur = Object.assign({}, clean, {
        id: clean.id || 'v1',
        period_labels: [clean.label].filter(Boolean),
        position_ids: Array.isArray(clean.position_ids) ? clean.position_ids.slice() : [],
        // positions — это МАССИВ позиций окна, а не число. Раньше здесь
        // сохранялось `clean.positions.slice()`, но при склейке окна уже
        // свёрнуты в сводку, где `positions` — счётчик. Из-за этого
        // summarizeVisit получал число вместо массива, work_days становился
        // null, и ожидание считалось как весь календарь заезда.
        positions: Array.isArray(clean.positions) ? clean.positions.slice() : [],
        _windows: [{ start: clean.period_start, end: clean.period_end, work_days: Number(clean.work_days) || 0 }]
      });
      clusters.push(cur);
      continue;
    }
    const gap = daysBetween(cur.period_end, clean.period_start);
    // ── Одно правило: разрыв между работами ────────────────────────────────
    // Раньше здесь было ВТОРОЕ условие — «соседние месяцы + календарь заполнен
    // на 60 %». Оно склеивало «май» и «июнь» при разрыве в 30-31 день, то есть
    // обходило порог и превращало разные заезды в один (и наоборот, не
    // склеивало при заполненном календаре).
    //
    // Теперь решение принимается ТОЛЬКО по разрыву: ≤ 25 дней — один заезд
    // (бригада ждёт на объекте, простой оплачивается), больше — разные заезды
    // с демобилизацией. Это правило заказчика от 12.11.2026.
    const shouldMerge = gap != null && gap >= 0 && gap <= STAY_GAP_DAYS;

    if (shouldMerge) {
      cur.period_end = clean.period_end || cur.period_end;
      cur.period_labels = (cur.period_labels || []).concat(clean.label ? [clean.label] : []);
      cur.label = (cur.period_labels || []).filter(Boolean).join(' → ') || cur.label;
      cur.position_ids = (cur.position_ids || []).concat(clean.position_ids || []);
      cur.positions = (cur.positions || []).concat(clean.positions || []);
      // Трудосутки склеенного заезда — сумма его окна и нового.
      const workDays = (Number(cur.work_days) || 0) + (Number(clean.work_days) || 0);
      cur.work_days = workDays > 0 ? Math.round(workDays * 10) / 10 : cur.work_days;
      // Запоминаем окна: из них видно, где внутри заезда был простой.
      cur._windows = (cur._windows || []).concat([{
        start: clean.period_start, end: clean.period_end,
        work_days: Number(clean.work_days) || 0
      }]);
      const ph = (Number(cur.person_hours) || 0) + (Number(clean.person_hours) || 0);
      if (ph > 0) cur.person_hours = ph;
      cur.people_peak = Math.max(Number(cur.people_peak) || 0, Number(clean.people_peak) || 0) || cur.people_peak;
    } else {
      cur = Object.assign({}, clean, {
        id: 'v' + (clusters.length + 1),
        period_labels: [clean.label].filter(Boolean),
        position_ids: Array.isArray(clean.position_ids) ? clean.position_ids.slice() : [],
        positions: Array.isArray(clean.positions) ? clean.positions.slice() : [],
        _windows: [{ start: clean.period_start, end: clean.period_end, work_days: Number(clean.work_days) || 0 }]
      });
      clusters.push(cur);
    }
  }
  return clusters.map((c, i) => {
    c.id = c.id || ('v' + (i + 1));
    if (Array.isArray(c.positions) && c.positions.length) {
      const sum = summarizeVisit(c);
      // ВАЖНО: трудосутки уже посчитаны при склейке окон (cur.work_days).
      // summarizeVisit пересчитывает их из позиций, но у склеенного заезда
      // позиции могут не нести days — тогда он вернёт null и простой
      // превратится в весь календарь заезда. Сохраняем посчитанное.
      if (!(Number(sum.work_days) > 0) && Number(c.work_days) > 0) {
        sum.work_days = c.work_days;
        sum.wait_days = visitWaitDays({
          period_start: sum.period_start, period_end: sum.period_end, work_days: sum.work_days
        });
      }
      return sum;
    }
    return c;
  });
}

/** Группировка позиций по заездам. */
function groupPositionsByVisit(positions) {
  const list = Array.isArray(positions) ? positions : [];
  const groups = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const p = list[i] || {};
    // Ключ заезда: явный visit_id главнее, потом период.
    let key = String(p.visit_id || '').trim();
    if (!key) {
      const label = String(p.period || '').trim();
      const start = String(p.period_start || '').trim();
      key = label || start;
    }
    if (!key) key = '__none__';

    if (!groups.has(key)) {
      groups.set(key, {
        id: p.visit_id || `v${groups.size + 1}`,
        label: String(p.period || '').trim() || null,
        period_start: p.period_start || null,
        period_end: p.period_end || null,
        position_ids: [],
        positions: []
      });
    }
    const g = groups.get(key);
    g.positions.push(p);
    if (p.id != null) g.position_ids.push(String(p.id));
    g.period_start = g.period_start || p.period_start || null;
    g.period_end = g.period_end || p.period_end || null;
    if (!g.label && p.period) g.label = String(p.period).trim();
  }

  return [...groups.values()].map((g, idx) => {
    if (!g.label) {
      g.label = g.period_start
        ? `с ${g.period_start}`
        : 'без указанного срока';
    }
    if (!g.id || g.id === '__none__') g.id = `v${idx + 1}`;
    return g;
  });
}

/**
 * Трудоёмкость позиции в человеко-часах. Если норма дала work_days и состав
 * бригады — считаем по ним; иначе по объёму, если единица позволяет.
 * Никаких ставок: только часы.
 */
function positionPersonHours(p) {
  const pos = p || {};
  const days = Number(pos.days) || Number(pos.norm && pos.norm.work_days) || null;
  const people = Number(pos.people)
    || Number(pos.norm && pos.norm.crew && (pos.norm.crew.master + pos.norm.crew.exec))
    || null;
  if (days > 0 && people > 0) {
    const shifts = Number(pos.shifts) > 0 ? Number(pos.shifts) : 2;
    return days * people * shifts * LUNCH_SHIFT_HOURS;
  }
  const laborHours = Number(pos.labor_hours) || null;
  if (laborHours > 0) return laborHours;
  return null;
}

function positionWorkDays(p) {
  const pos = p || {};
  const direct = Number(pos.days);
  if (direct > 0) return direct;
  const fromNorm = Number(pos.norm && pos.norm.work_days);
  if (fromNorm > 0) return fromNorm;
  const hours = Number(pos.labor_hours);
  if (hours > 0) {
    const people = Math.max(1, Number(pos.people) || 5);
    const shifts = Number(pos.shifts) > 0 ? Number(pos.shifts) : 2;
    return hours / (people * shifts * LUNCH_SHIFT_HOURS);
  }
  return null;
}

function positionPeoplePeak(p) {
  const pos = p || {};
  const people = Number(pos.people);
  if (people > 0) return people;
  const crew = pos.norm && pos.norm.crew;
  if (crew) {
    const n = (Number(crew.master) || 0) + (Number(crew.exec) || 0);
    if (n > 0) return n;
  }
  return null;
}

/** Сводка по одному заезду: дни, люди, чел·ч, позиции. */
function summarizeVisit(g) {
  const positions = g.positions || [];
  let workDays = 0;
  let personHours = 0;
  let peoplePeak = 0;
  let missingDays = 0;
  let missingHours = 0;

  for (const p of positions) {
    const d = positionWorkDays(p);
    if (d > 0) workDays += d; else missingDays += 1;
    const h = positionPersonHours(p);
    if (h > 0) personHours += h; else missingHours += 1;
    const people = positionPeoplePeak(p);
    if (people > peoplePeak) peoplePeak = people;
  }

  return {
    id: g.id,
    label: g.label,
    period_start: g.period_start || null,
    period_end: g.period_end || null,
    position_ids: g.position_ids,
    // ── Массив позиций, а НЕ их число ──────────────────────────────────────
    // Раньше здесь стояло `positions: positions.length` — число. Смета и
    // карточка ждут МАССИВ: они берут `v.positions.map(...)`, и на числе
    // падало или получало пустоту. Заезды создавались (24 штуки), но
    // `positions: 0` в каждом — и дорога/проживание считались без привязки
    // к работам заезда.
    positions: Array.isArray(g.positions) ? g.positions : positions,
    // Отдельно числом — для тех, кому нужен только счётчик.
    positions_count: positions.length,
    work_days: workDays > 0 ? Math.round(workDays * 10) / 10 : null,
    people_peak: peoplePeak > 0 ? peoplePeak : null,
    person_hours: personHours > 0 ? Math.round(personHours) : null,
    // ── Ожидание (простой) внутри заезда ──────────────────────────────────
    // Заезд склеен из окон с разрывом ≤ 25 дней: бригада не уезжает домой,
    // значит между работами есть оплачиваемые дни простоя (правило 12.11.2026).
    //
    // Простой = календарный размах заезда − его трудосутки. Поясню на примере:
    // работы 1–5 апреля и 20–25 апреля → разрыв 15 дней ≤ 25 ⇒ ОДИН заезд.
    // Календарь 1–25 апреля = 25 дней, трудосуток 11, простой = 14.
    //
    // Почему не «разрыв между окнами»: внутри заезда окна уже склеены, и
    // исходные границы потерь не сохраняют. Размах минус работа даёт ту же
    // величину и не зависит от того, сколько окон было.
    wait_days: visitWaitDays({ period_start: g.period_start, period_end: g.period_end, work_days: workDays }),
    // Сколько позиций без нормы/срока — РП видит, чему верить нельзя.
    incomplete_positions: missingDays || missingHours ? Math.max(missingDays, missingHours) : 0
  };
}

/**
 * Дни простоя внутри заезда.
 *
 * Разрыв между работами ≤ 25 дней ⇒ бригада ждёт на объекте, и эти дни
 * оплачиваются как ожидание. Считаем как «календарь минус работа»:
 * это устойчиво к тому, из скольких окон склеен заезд.
 *
 * @param {{period_start:string, period_end:string, work_days:number}} v
 * @returns {number} дни простоя (0, если данных нет или простой отрицательный)
 */
function visitWaitDays(v) {
  const start = String((v && v.period_start) || '').slice(0, 10);
  const end = String((v && v.period_end) || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return 0;
  const a = Date.parse(start + 'T00:00:00Z');
  const b = Date.parse(end + 'T00:00:00Z');
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  const calendarDays = Math.round((b - a) / 86400000) + 1;
  const workDays = Number(v.work_days) || 0;
  const wait = calendarDays - workDays;
  return wait > 0 ? Math.round(wait * 10) / 10 : 0;
}

/**
 * Решение о режиме заездов.
 *
 * @param {object} p
 * @param {Array} p.positions — позиции ДВ
 * @param {string} p.text — ТЗ + документы (для детерминированных подсказок)
 * @param {object} p.modelPlan — ответ модели: { schedule_mode, visits, trip_count }
 * @param {object} p.schedule — результат extractSchedule (срок, режим)
 * @returns {{mode, trip_count, visits, source, unconfirmed, conflicts, basis}}
 */
function buildVisitPlan(p) {
  const o = p || {};
  const positions = Array.isArray(o.positions) ? o.positions : [];
  const modelPlan = o.modelPlan || {};
  const docHints = scheduleExtract.extractVisitPeriods(o.text || '');
  const schedule = o.schedule || {};

  const conflicts = [];

  // ── 1. Что говорит модель ────────────────────────────────────────────────
  const modelMode = ['continuous', 'visits', 'unknown'].includes(String(modelPlan.schedule_mode))
    ? String(modelPlan.schedule_mode)
    : null;
  const modelVisits = Array.isArray(modelPlan.visits) ? modelPlan.visits : [];
  const modelTripCount = Number(modelPlan.trip_count) > 0 ? Math.round(Number(modelPlan.trip_count)) : null;

  // ── 2. Что говорит детерминированный разбор ──────────────────────────────
  const docMode = docHints.mode;
  const docVisits = docHints.visits || [];

  // ── 3. Что говорят сами позиции ──────────────────────────────────────────
  const posGroups = groupPositionsByVisit(positions);
  const posWithPeriod = positions.filter((x) => x && (x.visit_id || x.period || x.period_start));
  const posMode = posGroups.length >= 2 && posWithPeriod.length > 0 ? 'visits'
    : (positions.length > 0 && posWithPeriod.length === 0 ? null : 'unknown');

  // ── Приоритет источников ─────────────────────────────────────────────────
  // Модель главнее: она читает документы любого вида. НО её «unknown» — это
  // не решение, а отказ: если детерминированный разбор или сами позиции ДВ
  // уже нашли график, использовать их. Иначе «не определил» перебивало
  // реальные месяцы из документов, и trip_count падал до 1
  // (дефект D4 верификатора 10.11.2026).
  const modelDecided = modelMode && modelMode !== 'unknown';
  const docsDecided = docMode && docMode !== 'unknown';
  const posDecided = posMode && posMode !== 'unknown';

  // ── Периоды позиций конкретнее «документы сказали непрерывно» ────────────
  // Позиции — это уже разобранная ведомость: в них месяцы по аппаратам.
  // `docs_mode: 'continuous'` — вывод из текста, и он слабее факта.
  // На 2138 docs дали continuous, позиции — 35 групп, и побеждал docs:
  // один заезд вместо графика.
  //
  // ВАЖНО: считаем не сырые группы, а КЛАСТЕРЫ по правилу 25 дней. Два
  // соседних месяца («май» и «июнь») — это ОДИН заезд, бригада ждёт на
  // объекте. Если после склейки заезд всё равно один, спорить с ТЗ не о чем:
  // «остановка» и график говорят одно и то же.
  let posClusterCount = 0;
  try {
    if (posGroups.length > 1) {
      posClusterCount = clusterAdjacentVisits(
        posGroups.map((g) => summarizeVisit(g))
      ).length;
    } else {
      posClusterCount = posGroups.length;
    }
  } catch (_) { posClusterCount = posGroups.length; }
  const positionsHaveSchedule = posMode === 'visits' && posClusterCount > 1;

  let mode;
  let source;
  if (modelDecided) {
    mode = modelMode;
    source = 'model';
  } else if (positionsHaveSchedule) {
    mode = posMode;
    source = 'positions';
  } else if (docsDecided) {
    mode = docMode;
    source = 'docs';
  } else if (posDecided) {
    mode = posMode;
    source = 'positions';
  } else {
    mode = 'unknown';
    source = 'none';
  }
  // Если модель сказала «unknown», а документы дали ответ — это не конфликт
  // источников, а отказ модели; пишем пометку для прозрачности.
  if (modelMode === 'unknown' && mode !== 'unknown') {
    conflicts.push({
      kind: 'model_unknown_docs_resolved',
      message: `Модель не определила режим, но документы дают «${mode}». Принят разбор документов.`
    });
  }

  // ТЗ главнее ВОР: если документы требуют непрерывной остановки, а ВОР
  // разбит по месяцам — едем непрерывно, а разбивку показываем справочно.
  //
  // ── ОГРАНИЧЕНИЕ (найдено на 2138, 14.11.2026) ───────────────────────────
  // Раньше правило срабатывало ВСЕГДА, если в тексте встречалась фраза
  // «во время остановки». На 2138 она есть в 6 документах — и правило
  // схлопнуло 12 выездов модели и 35 периодов позиций в ОДИН заезд.
  // Смета посчитала дорогу и проживание однократно на 673 позиции.
  //
  // Фраза в ТЗ описывает ФОРМАТ работ (в остановку, без вывода в резерв),
  // но не отменяет график: заказчик прямо расписал месяцы по аппаратам.
  // Поэтому перебиваем только когда модель НЕ дала собственного графика.
  // Если модель назвала число выездов или позиции дали периоды — их ответ
  // главнее: он основан на разборе, а не на совпадении подстроки.
  const modelGaveSchedule = modelDecided
    && (modelMode === 'visits')
    && (Number(o.modelPlan && o.modelPlan.trip_count) > 1 || modelVisits.length > 1);
  const positionsGaveSchedule = posDecided && posMode === 'visits' && posGroups.length > 1;
  const continuousInTz = (schedule.mode === 'stop'
    || /остановочн[а-яё]*\s+ремонт|во\s+время\s+остановк/i.test(String(o.text || '')))
    // График уже известен из разбора — фраза ТЗ его не отменяет.
    && !modelGaveSchedule
    && !positionsGaveSchedule;
  if (continuousInTz && positions.length > 0 && mode !== 'continuous') {
    conflicts.push({
      kind: 'tz_vs_vor',
      message: 'ТЗ говорит о работах в остановку (непрерывно), а в документах есть разбивка по периодам. '
        + 'Режим принят «непрерывный», разбивка показана справочно.',
      resolved_as: 'continuous'
    });
    mode = 'continuous';
    source = 'docs_tz';
  }

  // ── Согласование числа заездов ───────────────────────────────────────────
  let visits = [];
  if (mode === 'visits') {
    if (modelVisits.length) {
      visits = modelVisits.map((v, i) => ({
        id: String(v.id || `v${i + 1}`),
        label: String(v.label || v.period || `Заезд ${i + 1}`).slice(0, 80),
        period_start: v.period_start || null,
        period_end: v.period_end || null,
        position_ids: Array.isArray(v.position_ids) ? v.position_ids.map(String) : []
      }));
    } else if (posGroups.length && posWithPeriod.length) {
      // ── Группы по одинаковым датам — ОДИН заезд ────────────────────────
      // Периоды вида «октябрь» и «октябрь 2027», «декабрь» и «Декабрь»
      // дают разные ключи группировки (текст разный), но календарно это
      // один и тот же месяц — и один выезд бригады. На 2138 так вышло
      // три заезда в декабре 2027 и два в октябре: дорога и проживание
      // посчитались бы на каждый отдельно.
      //
      // Склеиваем по СОВПАДЕНИЮ ДАТ (start+end). Если дат нет — по
      // нормализованной подписи (регистр и пунктуация не в счёт).
      const merged = [];
      const bySpan = new Map();
      const keyOf = (v) => {
        if (v.period_start && v.period_end) return 'd:' + v.period_start + '|' + v.period_end;
        const t = String(v.label || '').toLowerCase().replace(/[^а-яёa-z0-9]/g, '');
        return t ? 'l:' + t : null;
      };
      posGroups.forEach((g) => {
        const v = summarizeVisit(g);
        const k = keyOf(v);
        const hit = k ? bySpan.get(k) : null;
        if (!hit) {
          if (k) bySpan.set(k, merged.length);
          merged.push(v);
          return;
        }
        // Тот же календарный промежуток — дописываем работы в существующий.
        const cur = merged[hit];
        cur.position_ids = (cur.position_ids || []).concat(v.position_ids || []);
        if (Array.isArray(cur.positions) && Array.isArray(v.positions)) {
          cur.positions = cur.positions.concat(v.positions);
          cur.positions_count = cur.positions.length;
        }
        cur.work_days = (Number(cur.work_days) || 0) + (Number(v.work_days) || 0) || cur.work_days;
        if (Number(v.people_peak) > Number(cur.people_peak)) cur.people_peak = v.people_peak;
        cur.person_hours = (Number(cur.person_hours) || 0) + (Number(v.person_hours) || 0) || cur.person_hours;
        if (cur.wait_days != null || v.wait_days != null) {
          cur.wait_days = (Number(cur.wait_days) || 0) + (Number(v.wait_days) || 0);
        }
      });
      visits = merged;
      if (merged.length < posGroups.length) {
        conflicts.push({
          kind: 'visits_merged_same_span',
          message: `Заездов по периодам: ${posGroups.length}, после склейки одинаковых дат: ${merged.length}.`
        });
      }
    } else if (docVisits.length) {
      visits = docVisits.map((v, i) => ({
        id: `v${i + 1}`,
        label: v.label || `Заезд ${i + 1}`,
        period_start: v.start || null,
        period_end: v.end || null,
        position_ids: [],
        positions: null,
        work_days: null,
        people_peak: null,
        person_hours: null
      }));
    }

    // mode=visits без содержимого — запрещено: fallback на периоды позиций,
    // иначе unknown + вопрос РП (не пустой visits[]).
    if (!visits.length && posGroups.length && posWithPeriod.length) {
      visits = posGroups.map((g) => summarizeVisit(g));
      conflicts.push({
        kind: 'visits_empty_fallback_periods',
        message: 'Список заездов был пуст — собрали по периодам позиций ДВ.'
      });
    }
    if (!visits.length && positions.length) {
      mode = 'unknown';
      source = source === 'model' ? 'model_empty_visits' : source;
      conflicts.push({
        kind: 'visits_empty',
        message: 'Режим «несколько выездов», но заезды не удалось собрать. Нужен ответ РП.'
      });
      visits = [summarizeVisit({
        id: 'v1',
        label: 'режим не подтверждён',
        position_ids: positions.map((x) => String(x.id)).filter(Boolean),
        positions: positions.slice()
      })];
    } else {
      visits = attachPositionsToVisits(visits, positions);
      // Период ≠ выезд: склеиваем смежные окна в заезды-пребывания.
      visits = clusterAdjacentVisits(visits);
    }
  } else if (mode === 'continuous') {
    // Периоды ВОР остаются подписями внутри одного заезда.
    const periodLabels = [...new Set(
      positions.map((x) => String(x.period || '').trim()).filter(Boolean)
    )].slice(0, 24);
    visits = [summarizeVisit({
      id: 'v1',
      label: periodLabels.length
        ? ('один непрерывный заезд · ' + periodLabels.join(', '))
        : 'один непрерывный заезд',
      period_start: null,
      period_end: null,
      position_ids: positions.map((x) => String(x.id)).filter(Boolean),
      positions: positions.slice(),
      period_labels: periodLabels
    })];
  } else {
    // unknown: показываем одну группу «весь объём», но помечаем вопросом.
    visits = positions.length
      ? [summarizeVisit({
        id: 'v1',
        label: 'режим не подтверждён',
        position_ids: positions.map((x) => String(x.id)).filter(Boolean),
        positions: positions.slice()
      })]
      : [];
  }

  // ── Число выездов: ТОЛЬКО из режима и списка заездов ────────────────────
  // Раньше для режима visits стояло `visits.length || modelTripCount || 1`.
  // На #2138 (12.11.2026) это дало `mode=visits`, `visits` = ОДИН заезд
  // «один непрерывный заезд», а `trip_count` = 5 из ответа модели. Смета
  // умножает дорогу, проживание, пайковые и мобилизацию на trip_count —
  // то есть РП видел график из одного приезда и цену за пять.
  //
  // Правило: число выездов описывает РОВНО то, что в графике.
  //   • continuous — один приезд, без исключений;
  //   • visits — сколько заездов перечислено.
  // Мусорное число от модели не подставляем: оно уходит в conflicts, чтобы
  // расхождение было видно, а не меняло деньги молча.
  const tripCount = mode === 'visits'
    ? Math.max(1, visits.length)
    : 1;

  // ── Конфликты и неопределённость ─────────────────────────────────────────
  if (mode === 'unknown') {
    conflicts.push({
      kind: 'mode_unknown',
      message: 'Режим заездов не определён: в документах нет графика и числа выездов. '
        + 'Нужен ответ РП/заказчика — один непрерывный заезд или несколько.'
    });
  }
  if (docMode !== 'unknown' && modelMode && docMode !== modelMode) {
    conflicts.push({
      kind: 'model_vs_docs',
      message: `Модель определила «${modelMode}», документы — «${docMode}». Принят вариант модели.`
    });
  }
  // Расхождение «модель назвала N, в графике M» — ВСЕГДА в конфликты,
  // в любом режиме. Раньше это писалось только для visits и только когда
  // visits непустой: на #2138 модель назвала 5 при одном заезде, и
  // молчание стоило переплаты/недоплаты по командировочным.
  if (modelTripCount && modelTripCount !== tripCount) {
    conflicts.push({
      kind: 'trip_count_mismatch',
      message: `Модель назвала ${modelTripCount} выезд(ов), по графику ${tripCount}`
        + (mode === 'continuous' ? ' (режим «непрерывный»: работа в одну остановку)' : '')
        + `. Принято ${tripCount} — именно столько в графике; дорога и проживание считаются по нему.`
    });
  }

  // unknown ИЛИ visits_empty (mode=visits без содержимого) — вопрос РП.
  const unconfirmed = mode === 'unknown'
    || conflicts.some((c) => c && (c.kind === 'visits_empty' || c.kind === 'visits_empty_fallback_periods'));

  // Итоговые числа для шапки графика.
  const totalWorkDays = visits.reduce((s, v) => s + (Number(v.work_days) || 0), 0);
  const totalPersonHours = visits.reduce((s, v) => s + (Number(v.person_hours) || 0), 0);

  return {
    mode,
    trip_count: tripCount,
    visits,
    source,
    unconfirmed,
    conflicts,
    basis: {
      model_mode: modelMode,
      docs_mode: docMode,
      positions_mode: posMode,
      tz_continuous: continuousInTz,
      doc_months: docHints.months || [],
      explicit_trip_count: docHints.explicit_trip_count || null,
      schedule_days: schedule.days || null
    },
    totals: {
      visits: visits.length,
      work_days: totalWorkDays > 0 ? Math.round(totalWorkDays * 10) / 10 : null,
      person_hours: totalPersonHours > 0 ? Math.round(totalPersonHours) : null,
      positions: positions.length
    },
    // Цитаты из документов — доказательство, откуда взяты периоды.
    quotes: (docHints.quotes || []).slice(0, 8)
  };
}

/** Привязать позиции к заездам по датам/месяцам, если модель не дала position_ids. */
function attachPositionsToVisits(visits, positions) {
  if (!Array.isArray(visits) || !visits.length) return visits;
  const list = Array.isArray(positions) ? positions : [];
  const free = list.filter((p) => p && p.id != null);
  const assigned = new Set();
  for (const v of visits) {
    for (const id of v.position_ids || []) assigned.add(String(id));
  }

  return visits.map((v) => {
    if (Array.isArray(v.position_ids) && v.position_ids.length) {
      // Уже размечено моделью — добираем сводку из позиций.
      const own = list.filter((p) => p && v.position_ids.includes(String(p.id)));
      const sum = summarizeVisit({
        id: v.id, label: v.label,
        period_start: v.period_start, period_end: v.period_end,
        position_ids: v.position_ids, positions: own
      });
      // ВАЖНО: не теряем уже посчитанные трудосутки. Если позиции не несут
      // days (они пришли из окна, где сутки уже свёрнуты), summarizeVisit
      // вернёт work_days=null и обнулит простой. Берём максимум из двух.
      const merged = Object.assign({}, v, sum, { label: v.label });
      if (!(Number(merged.work_days) > 0) && Number(v.work_days) > 0) {
        merged.work_days = v.work_days;
      }
      return merged;
    }
    // Размечаем по месяцу периода.
    const own = free.filter((p) => {
      if (assigned.has(String(p.id))) return false;
      return sameVisitWindow(p, v);
    });
    own.forEach((p) => assigned.add(String(p.id)));
    const sum = summarizeVisit({
      id: v.id,
      label: v.label,
      period_start: v.period_start,
      period_end: v.period_end,
      position_ids: own.map((p) => String(p.id)),
      positions: own
    });
    const merged = Object.assign({}, v, sum);
    if (!(Number(merged.work_days) > 0) && Number(v.work_days) > 0) {
      merged.work_days = v.work_days;
    }
    return merged;
  });
}

function sameVisitWindow(p, v) {
  const pStart = String(p.period_start || '').slice(0, 7);
  const vStart = String(v.period_start || '').slice(0, 7);
  if (pStart && vStart && pStart === vStart) return true;
  const pLabel = String(p.period || '').toLowerCase();
  const vLabel = String(v.label || '').toLowerCase();
  if (pLabel && vLabel && (pLabel === vLabel || vLabel.includes(pLabel) || pLabel.includes(vLabel))) {
    return true;
  }
  return false;
}

module.exports = {
  buildVisitPlan,
  groupPositionsByVisit,
  summarizeVisit,
  clusterAdjacentVisits,
  periodMonthKey,
  STAY_GAP_DAYS,
  STAY_FILL_RATIO
};
