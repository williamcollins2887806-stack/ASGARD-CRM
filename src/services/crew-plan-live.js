'use strict';
/**
 * Живая бригада на этапе АНАЛИЗА — до просчёта.
 *
 * ── Зачем отдельный модуль ────────────────────────────────────────────────
 * Раньше состав бригады рождался только в просчёте (`normalizeCalcPlan`
 * → `crew-plan.summarizeCrew`). На анализе РП видел ведомость объёмов, но
 * не видел ни людей, ни срока — и не мог ответить на вопрос «успеем ли».
 * Требование РП 18.11.2026: «бригаду хочу видеть на анализе и до просчёта
 * иметь возможность рядом с ДВ, меняя значения, поправить и бригаду».
 *
 * ── Два правила, которые здесь закреплены ─────────────────────────────────
 *  1. Чел·часы закрывают ТОЛЬКО производящие роли. ИТР, мастер, наблюдающий,
 *     специалист ОТ, ПТО и водитель работают, но объём не увеличивают:
 *     они не в знаменателе срока. Иначе «5 человек» превращаются в бригаду
 *     из 2 слесарей, и срок считается вдвое короче реального.
 *  2. Никаких денег. Ставки, ФОТ, наценка — только в просчёте. Здесь
 *     считаются люди, сутки и предупреждения.
 *
 * ── Почему этот модуль ещё и зеркалится в браузер ─────────────────────────
 * Правка бригады должна пересчитывать срок БЕЗ похода на сервер (иначе
 * поле «дёргается»). Формула живёт здесь и повторяется в
 * `public/assets/js/rp-tech-plan-ui.js`; совпадение проверяет
 * `tests/crew-analysis-mirror.test.js`. Дублирование осознанное: браузер
 * CommonJS не грузит, а `asgard-smeta.js` / `asgard_smeta.js` живут ровно
 * по этой же схеме.
 */

const scheduleModel = require('./schedule-model');

/**
 * Роли, которые ЗАКРЫВАЮТ человеко-часы.
 *
 * Слесарь, сварщик, монтажник, изолировщик, химик — руки на объёме.
 * Химик здесь не «специалист», а исполнитель: промывка реагентами —
 * его работа, без него объём не сдвинется.
 */
const DIRECT_ROLES = ['worker', 'welder', 'assembler', 'insulator', 'chemist'];

/**
 * Роли, которые в ФОТ входят, но часы НЕ закрывают.
 * Наблюдающий (ОЗП), специалист ОТ и ПТО стоят рядом и смотрят; мастер и
 * ИТР организуют; водитель везёт. Работа от их присутствия быстрее не идёт.
 */
const NON_PRODUCTIVE_ROLES = ['itr', 'master', 'observer', 'safety', 'pto', 'driver'];

/** Подписи ролей. Совпадают с `crew-plan.ROLE_LABEL` и `asgard-smeta.CREW_ROLES`. */
const ROLE_LABEL = {
  itr: 'ИТР (РП)',
  master: 'Мастер / бригадир',
  worker: 'Слесарь',
  welder: 'Сварщик (НАКС)',
  insulator: 'Изолировщик',
  assembler: 'Монтажник',
  observer: 'Наблюдающий',
  safety: 'Специалист ОТ / высота',
  driver: 'Водитель',
  chemist: 'Химик',
  pto: 'ПТО / приёмка'
};

/** Порядок в выпадающем списке: сначала исполнители, потом накладные. */
const ROLE_ORDER = ['worker', 'welder', 'chemist', 'assembler', 'insulator',
  'master', 'itr', 'observer', 'safety', 'pto', 'driver'];

const DIRECT_SET = new Set(DIRECT_ROLES);

/** Роль закрывает часы? Неизвестная роль — нет: лучше недосчитать срок. */
function isDirect(code) {
  return DIRECT_SET.has(String(code || '').toLowerCase());
}

/** Человеческая подпись роли по коду (с запасным вариантом). */
function roleLabel(code, fallback) {
  const c = String(code || '').toLowerCase();
  return ROLE_LABEL[c] || String(fallback || c || '—');
}

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (dflt == null ? 0 : dflt);
}

/** Сумма людей по ролям с учётом кратности (одна роль может идти строками). */
function countRoles(roles) {
  const list = Array.isArray(roles) ? roles : [];
  const byCode = new Map();
  let direct = 0;
  let nonProductive = 0;
  for (const r of list) {
    if (!r) continue;
    const code = String(r.role_code || r.code || '').toLowerCase();
    const cnt = Math.max(0, Math.round(num(r.count, 0)));
    if (!(cnt > 0)) continue;
    if (code) byCode.set(code, (byCode.get(code) || 0) + cnt);
    if (isDirect(code)) direct += cnt;
    else nonProductive += cnt;
  }
  return { direct, non_productive: nonProductive, all: direct + nonProductive, by_code: byCode };
}

/**
 * Сколько суток займёт объём при таком составе и окно даёт предупреждения.
 *
 * Формула: work_days = ceil(mh / (производящие × смены × h_net)).
 *
 * ── Почему h_net, а не 12 ч ───────────────────────────────────────────────
 * Смена 12 ч — это присутствие, а не работа: обед, ПЗР, перекуры и
 * пересменка съедают 165 мин. Производительных остаётся 9.25 ч. Считать
 * срок по 12 ч значит обещать заказчику на 30 % меньше, чем получится.
 *
 * @param {object} p
 * @param {Array} p.crew — [{ role_code, count, shifts_per_day }]
 * @param {number} p.mh — суммарная трудоёмкость, чел·ч
 * @param {number} [p.shifts_per_day=1] — режим объекта
 * @param {number} [p.shift_hours=12]
 * @param {object} [p.losses] — минуты потерь (по умолчанию 165)
 * @param {number} [p.window_days] — срок по договору/графику, сут
 * @returns {object} превью: люди, сутки, вердикт, предупреждения
 */
function previewCrew(p) {
  const o = p || {};
  const counts = countRoles(o.crew);

  const shiftHours = Math.max(1, Math.round(num(o.shift_hours, 12)));
  // h_net считает schedule-model — не дублируем формулу потерь.
  const caps = scheduleModel.shiftCapacity({
    shift_hours: shiftHours,
    losses: o.losses
  });
  const hNet = caps.h_net;

  // Режим объекта. Если у роли своя кратность (например, ИТР всегда 1),
  // она не влияет на срок — ИТР и так вне знаменателя.
  const shifts = Math.max(1, Math.round(num(o.shifts_per_day, 1)));
  const mh = Math.max(0, num(o.mh, 0));
  const windowDays = num(o.window_days, 0) > 0 ? Math.round(num(o.window_days)) : null;

  const warnings = [];
  let workDays = null;
  let workDaysRaw = null;

  if (!(mh > 0)) {
    warnings.push('трудоёмкость не собрана — срок не посчитать');
  } else if (!(counts.direct > 0)) {
    warnings.push('нет исполнителей: ИТР, мастер и наблюдающий часы не закрывают');
  } else {
    const capacityDay = counts.direct * shifts * hNet;
    workDaysRaw = mh / capacityDay;
    workDays = Math.max(scheduleModel.MIN_WORK_DAYS, Math.ceil(workDaysRaw));

    if (counts.non_productive > 0) {
      warnings.push('ИТР, мастер и наблюдающий часы не закрывают — они в ФОТ, но не в сроке');
    }
  }

  // ── Окно: влезаем или нет ──────────────────────────────────────────────
  // Базовая проверка по общему окну. Дорога и мобилизация учитываются ниже:
  // они съедают часть окна, не давая объёма.
  let fits0 = null;
  let needed0 = null;
  if (windowDays != null && mh > 0) {
    if (workDays != null) {
      fits0 = workDays <= windowDays;
      if (!fits0) {
        needed0 = Math.max(1, Math.ceil(mh / (windowDays * shifts * hNet)));
        warnings.push('бригада не успевает: ' + workDays + ' сут против окна '
          + windowDays + ' — нужно ' + needed0 + ' чел.');
      }
    } else {
      // Срока нет, потому что нет исполнителей: сколько их нужно, сказать
      // всё равно можно — это и есть подсказка РП.
      needed0 = Math.max(1, Math.ceil(mh / (windowDays * shifts * hNet)));
    }
  }

  // ── Окна по заездам (19.11.2026) ───────────────────────────────────────
  // Требование РП: «а если 2-3 выезда и несколько окон?». Одно число на весь
  // контракт неверно: у 2138 двенадцать заездов, и срок работ надо сверять
  // с КАЖДЫМ окном, а не с суммой.
  //
  // `windows` — массив { id, label, period_start, period_end, work_days,
  // window_days }. Каждое окно проверяется отдельно: у него свой календарь
  // и свои трудосутки. Итог — худший заезд, а не среднее.
  const windows = Array.isArray(o.windows) ? o.windows.filter(Boolean) : [];
  const perVisit = [];
  let worst = null;

  if (windows.length) {
    // ── Часы заезда из его позиций (19.11.2026) ─────────────────────────
    // На реальных данных прода (2138) у заездов `person_hours = null` и
    // `work_days = null`: часы по заездам не считаются. Зато у каждого
    // заезда есть `position_ids` — и часы можно взять из ДВ по ним.
    // Без этого колонка «Работа» была пустой на всех 12 заездах.
    const mhById = new Map();
    if (Array.isArray(o.positions)) {
      o.positions.forEach((p) => {
        if (!p) return;
        const id = p.id != null ? String(p.id) : null;
        if (!id) return;
        const h = num(p.mh, 0) > 0 ? num(p.mh, 0) : num(p.labor_hours, 0);
        if (h > 0) mhById.set(id, h);
      });
    }
    for (const w of windows) {
      const wDays = num(w.window_days, 0) > 0
        ? Math.round(num(w.window_days))
        : calendarDaysOf(w.period_start, w.period_end);
      // Трудосутки окна: явные → из position_ids → доля общего объёма.
      let wMh = num(w.mh, 0) > 0 ? num(w.mh, 0) : null;
      if (!(wMh > 0) && mhById.size) {
        const ids = Array.isArray(w.position_ids) ? w.position_ids
          : (Array.isArray(w.positions) ? w.positions.map((x) => (x && x.id) || x) : []);
        let sum = 0;
        ids.forEach((id) => { const h = mhById.get(String(id)); if (h > 0) sum += h; });
        if (sum > 0) wMh = sum;
      }
      const wWindow = wDays;
      let wWork = null;
      let wNeeded = null;
      let wFits = null;
      if (wMh > 0 && counts.direct > 0 && wWindow) {
        // ── Срок заезда НЕ растягиваем: добавляем людей (19.11.2026) ────
        // Раньше считалось wWork = ceil(mh / (direct × смены × h_net)) —
        // и если объём не влезал в окно, срок «раздувался» за его пределы.
        // На примере РП: 2000 ч за 31 сутки при 4 слесарях давали 55 сут,
        // хотя заезд длится 31. Правильно — оставить срок окна и показать,
        // сколько людей нужно: ceil(2000 / (31 × 9.25)) = 7.
        wWork = wWindow;
        const neededHere = Math.max(1, Math.ceil(wMh / (wWindow * shifts * hNet)));
        wFits = counts.direct >= neededHere;
        if (!wFits) wNeeded = neededHere;
      }
      const item = {
        id: w.id || null,
        label: String(w.label || ''),
        period_start: w.period_start || null,
        period_end: w.period_end || null,
        window_days: wWindow || null,
        mh: wMh != null ? Math.round(wMh * 100) / 100 : null,
        work_days: wWork,
        fits_window: wFits,
        needed_people: wNeeded,
        // Состав этого заезда для раскрытия в карточке (19.11.2026):
        // сколько слесарей, мастеров и ИТР нужно именно здесь.
        crew_hint: (wMh > 0 && wWork > 0)
          ? (() => {
            const workers = Math.max(1, Math.min(
              Math.ceil(wMh / (wWork * shifts * hNet)),
              Math.max(30, 24 * 5)
            ));
            const masters = Math.max(1, Math.ceil(workers / 4));
            const out = [
              { role_code: 'worker', role: ROLE_LABEL.worker, count: workers, shifts_locked: false },
              { role_code: 'master', role: ROLE_LABEL.master, count: masters, shifts_locked: false }
            ];
            // Спецроли — по одной на заезд, если они есть в общем составе.
            counts.by_code && Object.keys(counts.by_code).forEach((code) => {
              const c = String(code).toLowerCase();
              if (['worker', 'master', 'itr'].includes(c)) return;
              const cnt = counts.by_code[code];
              if (cnt > 0) {
                out.push({
                  role_code: c,
                  role: ROLE_LABEL[c] || c,
                  count: cnt,
                  shifts_locked: c === 'itr' || c === 'safety'
                });
              }
            });
            // ИТР — один на объект.
            out.push({ role_code: 'itr', role: ROLE_LABEL.itr, count: 1, shifts_locked: true });
            return out;
          })()
          : null
      };
      perVisit.push(item);
      // Худший заезд задаёт вердикт по всему контракту.
      if (wWindow && wWork != null) {
        if (!worst || (wWork - wWindow) > (worst.work_days - worst.window_days)) worst = item;
      }
    }
  }

  // ── Накладные чел·смены ────────────────────────────────────────────────
  // То, что РП обязан видеть: ИТР и мастер получают ФОТ за ВСЕ сутки
  // работы, хотя срок от них не зависит. Чем дольше срок, тем больше
  // накладных смен — и это НЕ ошибка, а следствие модели оплаты.
  // Показываем числом, чтобы «вырос ФОТ» не стало сюрпризом из счёта.
  const overheadPersonShifts = (workDays != null && counts.non_productive > 0)
    ? Math.round(counts.non_productive * shifts * workDays * 100) / 100
    : 0;

  // ── Дорога и мобилизация (19.11.2026) ─────────────────────────────────
  // Раньше они жили только в просчёте, а превью показывало «успеваем» по
  // чистым часам работы. Но бригада тратит на каждый выезд дорогу туда-обратно
  // и мобилизацию — эти дни съедают окно, не давая объёма. Без них вердикт
  // завышен: на 12 заездах это десятки суток.
  //
  // Дефолты — ТЕ ЖЕ, что в `asgard-smeta` (DEFAULT_PARAMS: дорога 2, моб 4).
  // Иначе превью считало бы без дороги (0), а смета — с ней, и два числа
  // в одной карточке расходились.
  //
  // ВАЖНО: явный 0 — это «дороги нет», а не «не задано». Иначе тест или
  // расчёт с нулевой логистикой молча получал 2+4 дня и врал в строгую
  // сторону. Различаем undefined/null (не задано) и число (задано).
  const hasRoad = o.road_days !== undefined && o.road_days !== null && o.road_days !== '';
  const hasMob = o.mob_days !== undefined && o.mob_days !== null && o.mob_days !== '';
  const roadDays = hasRoad ? Math.max(0, num(o.road_days, 0)) : 2;
  const mobDays = hasMob ? Math.max(0, num(o.mob_days, 0)) : 4;
  const trips = Math.max(1, Math.round(num(o.trips, windows.length || 1)));
  const travelDays = trips * (mobDays + 2 * roadDays);
  // Окно «под работу» после вычета дороги — для честного вердикта.
  const windowWork = windowDays != null
    ? Math.max(0, windowDays - travelDays)
    : null;

  let fits = fits0;
  let neededPeople = needed0;
  if (windows.length && worst) {
    // Вердикт по заездам главнее общего окна: он точнее.
    fits = worst.fits_window;
    neededPeople = worst.needed_people;
    if (worst.fits_window === false) {
      warnings.push('заезд «' + (worst.label || worst.period_start || '—')
        + '» не успеваем: ' + worst.work_days + ' сут против ' + worst.window_days
        + ' — нужно ' + worst.needed_people + ' чел.');
    }
  } else if (fits != null && travelDays > 0 && windowWork != null) {
    // Пересчитываем вердикт с учётом дороги.
    if (workDays != null && workDays > windowWork) {
      fits = false;
      neededPeople = Math.max(1, Math.ceil(mh / (Math.max(1, windowWork) * shifts * hNet)));
      warnings.push('с дорогой и мобилизацией (' + travelDays + ' сут на '
        + trips + ' заезд(ов)) окно под работу — ' + windowWork + ' сут, '
        + 'а нужно ' + workDays + ': не успеваем, требуется ' + neededPeople + ' чел.');
    }
  }

  return {
    mh: Math.round(mh * 100) / 100,
    h_net: hNet,
    shift_hours: shiftHours,
    shifts_per_day: shifts,
    loss_min: caps.loss_min,
    headcount_direct: counts.direct,
    headcount_non_productive: counts.non_productive,
    headcount_all: counts.all,
    by_code: Object.fromEntries(counts.by_code),
    work_days: workDays,
    work_days_raw: workDaysRaw != null ? Math.round(workDaysRaw * 100) / 100 : null,
    window_days: windowDays,
    // Окно под работу после вычета дороги (null — окно не задано).
    window_work_days: windowWork,
    travel_days: travelDays,
    trips,
    road_days: roadDays,
    mob_days: mobDays,
    // Заезды с индивидуальными окнами.
    windows: perVisit,
    worst_window: worst,
    fits_window: fits,
    needed_people: neededPeople,
    overhead_person_shifts: overheadPersonShifts,
    warnings
  };
}

/** Календарных дней между датами включительно (null, если даты не годны). */
function calendarDaysOf(start, end) {
  const a = String(start || '').slice(0, 10);
  const b = String(end || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b)) return null;
  const t1 = Date.parse(a + 'T00:00:00Z');
  const t2 = Date.parse(b + 'T00:00:00Z');
  if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) return null;
  return Math.round((t2 - t1) / 86400000) + 1;
}

/**
 * Стартовый состав бригады по объёму — то, что Мимир «накидывает» сразу
 * после ДВ, чтобы РП было что править.
 *
 * Логика простая и проверяемая:
 *  - исполнителей столько, чтобы закрыть объём за окно (но не меньше 1);
 *  - мастера — 1 на 5 исполнителей;
 *  - ИТР — 1 на объект;
 *  - химик — если работы с реагентами;
 *  - наблюдающий — если работа внутри аппарата (ОЗП 902н), 1:1;
 *  - специалист ОТ — если газоопасные работы.
 *
 * Ставок здесь нет: только люди.
 *
 * @param {object} p
 * @param {Array} p.positions — позиции ДВ с mh
 * @param {number} [p.window_days]
 * @param {number} [p.shifts_per_day=1]
 * @param {number} [p.shift_hours=12]
 * @param {string[]} [p.hazard] — chem | gas | fire | ozp
 * @param {string} [p.work_scope] — inside | outside | unknown
 * @param {number} [p.crew_span=5] — штатное звено (для мастера)
 * @returns {object} { roles, mh, preview, source }
 */
function suggestForTender(p) {
  const o = p || {};
  const positions = Array.isArray(o.positions) ? o.positions : [];

  // ── Трудоёмкость ────────────────────────────────────────────────────────
  // Суммируем только там, где часы есть. Позиции без `mh` не «додумываем»:
  // выдуманная норма даст выдуманный срок, а РП поверит цифре.
  //
  // Часы могут прийти готовым числом (`mh`): карточка РП уже посчитала их
  // по нормам, и повторный пересчёт из позиций давал бы 0 → срок `null`
  // (дефект 21.11.2026: бригада подобралась, а «Рабочих дней» пусто).
  const withMh = positions.filter((x) => x && num(x.mh, 0) > 0);
  const mhFromPositions = withMh.reduce((s, x) => s + num(x.mh, 0), 0);
  const mh = num(o.mh, 0) > 0 ? num(o.mh, 0) : mhFromPositions;



  const shiftHours = Math.max(1, Math.round(num(o.shift_hours, 12)));
  const shifts = Math.max(1, Math.round(num(o.shifts_per_day, 1)));
  const windowDays = num(o.window_days, 0) > 0 ? Math.round(num(o.window_days)) : null;
  const hNet = scheduleModel.shiftCapacity({ shift_hours: shiftHours }).h_net;

  // ── Люди по позициям (21.11.2026) ──────────────────────────────────────
  // Требование РП: «ввёл позицию 1000 трубок — это сделает бригада 3 чел
  // за N дней». Раньше состав считался одной кучей на тендер, и связи
  // «позиция → люди» не было ни в ручном режиме, ни у Мимира.
  //
  // Здесь раздаём людей КАЖДОЙ позиции: если у неё уже заданы `crew_size`
  // и `crew_days` (РП вписал в карточке) — берём их, иначе считаем так,
  // чтобы позиция закрылась за разумный срок. На тендере итог — МАКСИМУМ
  // по позициям: работы идут параллельно, и бригада одна.
  const perPosition = positions.map((pos) => {
    const posMh = num(pos && pos.mh, 0);
    const givenPeople = Math.round(num(pos && pos.crew_size, 0));
    const givenDays = Math.round(num(pos && pos.crew_days, 0));
    if (!(posMh > 0)) {
      return {
        name: (pos && pos.name) || '',
        mh: 0,
        people: givenPeople > 0 ? givenPeople : 0,
        days: givenDays > 0 ? givenDays : 0,
        source: givenPeople > 0 ? 'rp' : 'none'
      };
    }
    if (givenPeople > 0 && givenDays > 0) {
      return { name: (pos && pos.name) || '', mh: posMh, people: givenPeople, days: givenDays, source: 'rp' };
    }
    // Сколько людей нужно, чтобы позиция закрылась за окно (если оно есть)
    // или за те же 30 суток, что и раньше — но на ОДНУ позицию.
    const spanDays = givenDays > 0
      ? givenDays
      : (windowDays || num(o.default_span_days, 30));
    const need = Math.max(1, Math.ceil(posMh / (Math.max(1, spanDays) * shifts * hNet)));
    return {
      name: (pos && pos.name) || '',
      mh: posMh,
      people: givenPeople > 0 ? givenPeople : need,
      days: givenDays > 0 ? givenDays : spanDays,
      source: givenPeople > 0 ? 'rp' : 'suggest'
    };
  });
  const peopleByPosition = perPosition.reduce(
    (m, x) => (num(x.people, 0) > m ? num(x.people, 0) : m), 0);

  // Сколько исполнителей нужно, чтобы закрыть объём за окно.
  // Если РП задал людей по позициям — берём МАКСИМУМ (работы идут
  // параллельно, бригада одна), иначе считаем от общей трудоёмкости.
  let exec = 1;
  if (peopleByPosition > 0) {
    exec = peopleByPosition;
  } else if (mh > 0 && windowDays) {
    exec = Math.max(1, Math.ceil(mh / (windowDays * shifts * hNet)));
  } else if (mh > 0) {
    // Окна нет: планируем «разумный» срок в 30 суток — это стартовая
    // гипотеза, которую РП поправит. Молча ставить 1 человека на 5000 ч
    // значит показать срок в 540 суток и напугать.
    exec = Math.max(1, Math.ceil(mh / (30 * shifts * hNet)));
  }

  // ── Потолок состава: из числа бригад, а НЕ константа 30 ────────────────
  // Тут стояло жёсткое `Math.min(exec, 30)`, и на реальных данных прода
  // это дало ЛОЖНЫЙ вердикт: тендер 2138 — 169 372 чел·ч за год, нужно
  // 51 человек (≈11 бригад), а состав обрезался до 30 → срок 611 сут и
  // «не успеваем», хотя с 51 человеком выходит 360 сут и «успеваем».
  //
  // Правильный предел — физический: сколько бригад можно поставить
  // одновременно × штатное звено. Он приходит из настроек
  // (`max_crews`, по умолчанию 24) и переопределяется явно.
  const crewSpanEarly = Math.max(2, Math.round(num(o.crew_span, 5)));
  const maxPeople = Number(o.max_people) > 0
    ? Math.round(Number(o.max_people))
    : Math.max(30, (Number(o.max_crews) > 0 ? Number(o.max_crews) : 24) * crewSpanEarly);
  exec = Math.min(exec, maxPeople);

  const crewSpan = crewSpanEarly;
  const masters = Math.max(1, Math.ceil(exec / Math.max(1, crewSpan - 1)));

  const hazard = Array.isArray(o.hazard) ? o.hazard.map((x) => String(x).toLowerCase()) : [];
  const scope = String(o.work_scope || 'unknown');

  const roles = [];
  roles.push({ role_code: 'worker', role: ROLE_LABEL.worker, count: exec, shifts_per_day: null });
  roles.push({ role_code: 'master', role: ROLE_LABEL.master, count: masters, shifts_per_day: null });
  // ИТР — один на объект, независимо от числа бригад и смен.
  roles.push({ role_code: 'itr', role: ROLE_LABEL.itr, count: 1, shifts_per_day: 1, shifts_locked: true });

  if (hazard.includes('chem')) {
    roles.push({ role_code: 'chemist', role: ROLE_LABEL.chemist, count: 1, shifts_per_day: null });
  }
  if (scope === 'inside' || hazard.includes('ozp')) {
    // Наблюдающий 1:1 к исполнителям внутри аппарата — требование 902н.
    roles.push({ role_code: 'observer', role: ROLE_LABEL.observer, count: exec, shifts_per_day: null });
  }
  if (hazard.includes('gas')) {
    roles.push({ role_code: 'safety', role: ROLE_LABEL.safety, count: 1, shifts_per_day: 1, shifts_locked: true });
  }

  // Окна заездов и дорога — в превью, чтобы вердикт считался по каждому
  // заезду, а не по сумме часов (19.11.2026).
  const preview = previewCrew({
    crew: roles,
    mh,
    shifts_per_day: shifts,
    shift_hours: shiftHours,
    window_days: windowDays,
    windows: Array.isArray(o.windows) ? o.windows : null,
    // Часы заездов считаются по position_ids — нужен список позиций ДВ.
    positions,
    trips: Number(o.trips) > 0 ? Number(o.trips) : null,
    road_days: Number(o.road_days) > 0 ? Number(o.road_days) : 0,
    mob_days: Number(o.mob_days) > 0 ? Number(o.mob_days) : 0
  });

  return {
    source: 'analysis',
    mh: Math.round(mh * 100) / 100,
    shifts_per_day: shifts,
    shift_hours: shiftHours,
    roles,
    preview,
    positions_with_mh: withMh.length,
    positions_total: positions.length,
    // Раздача людей по позициям: видно, откуда взялся состав и докуда
    // какая позиция закрывается. Нужно и карточке, и логам Мимира.
    people_by_position: peopleByPosition,
    per_position: perPosition
  };
}

/** Роли в порядке показа: исполнители первыми, накладные после. */
function sortedRoles(roles) {
  const list = Array.isArray(roles) ? roles.slice() : [];
  const rank = (r) => {
    const c = String((r && (r.role_code || r.code)) || '').toLowerCase();
    const i = ROLE_ORDER.indexOf(c);
    return i < 0 ? ROLE_ORDER.length : i;
  };
  return list.sort((a, b) => rank(a) - rank(b));
}

module.exports = {
  DIRECT_ROLES,
  NON_PRODUCTIVE_ROLES,
  ROLE_LABEL,
  ROLE_ORDER,
  isDirect,
  roleLabel,
  countRoles,
  previewCrew,
  suggestForTender,
  sortedRoles
};
