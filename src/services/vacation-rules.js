'use strict';

/**
 * vacation-rules.js — ЕДИНЫЙ ИСТОЧНИК ПРАВДЫ по правилам графика отпусков (офис).
 *
 * Заказчик (17–18.10.2026), сверено с ТЗ и уточнениями в переписке:
 *   • основной отпуск — 14 календарных дней РАЗОМ, один раз в год;
 *   • остальные отпуска — не более 7 календарных дней; не более 6 периодов за год;
 *   • дни считаются КАЛЕНДАРНЫМИ, но нерабочие праздничные дни (ст. 112 ТК РФ)
 *     в отпуск НЕ входят и ПРОДЛЕВАЮТ его (ст. 120 ТК РФ);
 *   • сотрудник правит только свои дни, чужие видит (для планирования без пересечений);
 *   • пересечение с коллегой — предупреждение, НЕ запрет (можно ровно 1-в-1);
 *   • согласовывают ВСЕ директора: период «согласован», когда «за» все;
 *   • при отклонении комментарий обязателен, снятые дни повторно поставить нельзя;
 *   • график вносится с 1 ноября, закрывается до 1 декабря;
 *   • только офис, не полевые рабочие.
 *
 * Модуль НЕ ходит в БД напрямую: календарь и данные передаются аргументами.
 * Это позволяет тестировать правила без базы (см. tests/unit/vacation-rules.test.js)
 * и гарантирует, что UI и сервер говорят одинаковыми текстами ошибок.
 */

const RULES = {
  SINGLE_MAX: 14,         // разом максимум (основной отпуск)
  OTHER_MAX: 7,           // остальные отпуска
  SINGLE_PER_YEAR: 1,     // сколько «длинных» отпусков в год
  MAX_PARTS: 6,           // максимум периодов за год
  NOTICE_DAYS: 15,        // за сколько дней директору уходит письмо
  REMIND_MAX: 3,          // сколько писем-напоминаний
  AUTO_CANCEL_AFTER: 3,   // после какого письма — автоснятие
  CARRY_OVER_MAX: 12,     // ст. 124 ТК РФ: перенос не более 12 дней
  PLAN_START: '11-01',    // с 1 ноября вносим
  PLAN_DEADLINE: '12-01', // до 1 декабря закрываем
  // Норма основного отпуска, если бухгалтерия ещё не заполнила строку за год.
  // 28 календарных дней — ст. 115 ТК РФ. Раньше отсутствие строки давало 0 дней,
  // и человек физически не мог поставить отпуск («дни закончились 0 из 0»).
  DEFAULT_AVAILABLE: 28,
  // Начисление по стажу (ст. 122, 115 ТК РФ): 28/12 = 2,333… дня за каждый
  // ПОЛНЫЙ отработанный месяц. Бухгалтерия считает именно так — «каждый месяц
  // открывается лимит 2,33 дня», а не «28 дней с 1 января» (07.12.2026).
  ACCRUAL_PER_MONTH: 28 / 12,
  // Сколько знаков после запятой держим в расчётах. В БД numeric(8,3);
  // больше трёх не нужно — бухгалтерия присылает 44,678.
  DAYS_PRECISION: 3,
};

// ── Коды ответов валидатора (UI показывает те же смыслы) ───────────────────
const CODES = {
  OK: 'ok',
  EMPTY: 'empty',
  ORDER: 'order',
  OUT_OF_YEAR: 'year',
  ALL_HOLIDAYS: 'all_holidays',
  TOO_LONG: 'too_long',
  OTHER_MAX: 'other_max',
  SINGLE_USED: 'single_used',
  NO_DAYS: 'no_days',
  BLOCKED: 'blocked',
  PARTS: 'parts',
  OVERLAP_OWN: 'overlap',
  WINDOW_CLOSED: 'window_closed',
};

// ── Дата-хелперы (строки 'YYYY-MM-DD', UTC — без сдвигов часового пояса) ───
function pad(n) { return String(n).padStart(2, '0'); }
function parseIso(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return { y, m, d };
}
function toIso(dt) { return dt.toISOString().slice(0, 10); }
function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }

/** Каждый день диапазона включительно. */
function rangeDays(a, b) {
  const A = parseIso(a), B = parseIso(b);
  const out = [];
  for (let t = Date.UTC(A.y, A.m - 1, A.d), end = Date.UTC(B.y, B.m - 1, B.d); t <= end; t += 86400000) {
    out.push(toIso(new Date(t)));
  }
  return out;
}

/** Кол-во календарных дней в диапазоне включительно. */
function daysBetween(a, b) {
  const A = parseIso(a), B = parseIso(b);
  return Math.round((Date.UTC(B.y, B.m - 1, B.d) - Date.UTC(A.y, A.m - 1, A.d)) / 86400000) + 1;
}

function fmtDay(iso) {
  const M = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
    'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const p = parseIso(iso);
  return p.d + ' ' + M[p.m - 1];
}
function fmtRange(a, b) { return fmtDay(a) + ' — ' + fmtDay(b); }

/**
 * Календарь (передаётся аргументом): { 'YYYY-MM-DD': { is_working:boolean, kind:'holiday'|'shift'|'working' } }
 * Праздник (kind='holiday', is_working=false) — продлевает отпуск (ст. 120 ТК).
 * Перенос (kind='shift') — нерабочий, но НЕ продлевает.
 * 'working' — выходной, ставший рабочим.
 */
function makeCalendar(rows) {
  const cal = Object.create(null);
  (rows || []).forEach((r) => {
    const key = String(r.date).slice(0, 10);
    cal[key] = {
      is_working: r.is_working !== false,
      kind: r.kind || (r.is_working === false ? 'shift' : 'working'),
      title: r.title || r.note || '',
    };
  });
  return cal;
}

/** Нерабочий праздничный день (ст. 112) — именно он продлевает отпуск. */
function isHoliday(cal, iso) {
  const r = cal[iso];
  return !!r && r.kind === 'holiday' && r.is_working === false;
}
/** Любой нерабочий день (праздник, перенос, выходной). */
function isNonWorking(cal, iso) {
  const r = cal[iso];
  if (r && r.kind === 'working') return false;
  if (r && r.is_working === false) return true;
  const p = parseIso(iso);
  const dow = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
  return dow === 0 || dow === 6;
}
function isWorkingDay(cal, iso) { return !isNonWorking(cal, iso); }

/** Праздники внутри диапазона. */
function holidaysIn(cal, a, b) {
  return rangeDays(a, b).filter((d) => isHoliday(cal, d));
}

/**
 * Оплачиваемые календарные дни отпуска = календарные минус праздники (ст. 120 ТК).
 */
function chargedDays(cal, a, b) {
  return rangeDays(a, b).filter((d) => !isHoliday(cal, d)).length;
}

/** Продлить конец периода так, чтобы оплачиваемых дней стало `need` (праздники продлевают отпуск). */
function extendEnd(cal, start, need) {
  const p = parseIso(start);
  let t = Date.UTC(p.y, p.m - 1, p.d), got = 0;
  // предохранитель от бесконечного цикла
  for (let i = 0; i < 400; i++) {
    const iso = toIso(new Date(t));
    if (!isHoliday(cal, iso)) got++;
    if (got >= need) return iso;
    t += 86400000;
  }
  return toIso(new Date(t));
}

/** Подпись праздников: «1 января — Новогодние каникулы». */
function holidayNote(cal, a, b) {
  return holidaysIn(cal, a, b).map((d) => fmtDay(d) + (cal[d] && cal[d].title ? ' — ' + cal[d].title : ''));
}

// ── Окно внесения графика ──────────────────────────────────────────────────
/** Открыто ли окно внесения: с 1 ноября по 1 декабря года, ПРЕДШЕСТВУЮЩЕГО году графика. */
function windowOpen(year, todayIso) {
  if (!todayIso) return true;
  const today = String(todayIso).slice(0, 10);
  return today >= `${year - 1}-${RULES.PLAN_START}` && today <= `${year - 1}-${RULES.PLAN_DEADLINE}`;
}
function daysToDeadline(year, todayIso) {
  if (!todayIso) return 0;
  return daysBetween(String(todayIso).slice(0, 10), `${year - 1}-${RULES.PLAN_DEADLINE}`) - 1;
}

/**
 * Закрыт ли год для начисления дней.
 *
 * «Архив» — это год РАНЬШЕ планируемого, а не просто «раньше текущего».
 * В декабре 2026 уже планируем 2027 (окно с 1 ноября), а остатки бухгалтерии
 * даны на 01.01.2027 — значит все отпуска 2026 уже учтены, и списывать их
 * повторно нельзя. Поэтому 2026 архивный УЖЕ в декабре 2026.
 *
 * Дефект 07.12.2026: стояло `year < new Date().getFullYear()`, и 7 декабря
 * 2026 года для графика 2026 выходило «не архив» — отметку «отпуск как факт»
 * не мог поставить никто: ни РП, ни Путков с Даниловой.
 *
 * @param {number} year
 * @param {string} [todayIso] — для тестов; по умолчанию сегодня
 */
function isArchiveYear(year, todayIso) {
  const today = String(todayIso || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  // Планируем следующий год, когда окно внесения уже близко (окт–дек) — тот же
  // порог, что в графике отпусков (`now.getMonth()+1 >= 10`).
  const planningYear = m >= 10 ? y + 1 : y;
  return Number(year) < planningYear;
}

// ── Баланс ─────────────────────────────────────────────────────────────────
/**
 * Баланс сотрудника.
 * @param {{available_days:number, carry_over_days:number}|null} daysRow — из office_vacation_days
 * @param {Array} periods — его периоды [{date_from,date_to,days,status}]
 */
function balance(daysRow, periods) {
  // Семантика (сверено 07.12.2026): available_days — норма ТЕКУЩЕГО года
  // (обычно 28), carry_over_days — неотгуленные дни прошлого года, перенос
  // (ст. 124 ТК, до 12). Это ДВЕ разные суммы: они складываются.
  // Раньше total = available, и перенос не давал взять ни одного дня —
  // бухгалтерия ставила «не отгулено 10», а человек видел те же 28.
  const noRow = !daysRow;
  // Number(null) === 0 — поэтому проверяем именно null, иначе «строки нет»
  // превращается в «норма 0» и человек не может взять ни дня.
  const rawAvail = daysRow ? daysRow.available_days : null;
  const available = rawAvail == null ? NaN : Number(rawAvail);
  const carry = Number(daysRow && daysRow.carry_over_days) || 0;
  // 0 в available_days — это НЕ «дней не положено»: отпуск по ТК есть у всех,
  // а нулевая строка означает «бухгалтерия не заполнила» (так и появились
  // сотрудники 305/308/309 с 0 дней на 2027). Трактовать как норму по ТК.
  const avail = Number.isFinite(available) && available > 0 ? available : RULES.DEFAULT_AVAILABLE;
  const zeroed = Number.isFinite(available) && available <= 0;
  const total = avail + carry;
  let approved = 0, pending = 0, draft = 0, rejected = 0;
  (periods || []).forEach((r) => {
    const d = Number(r.days) || 0;
    if (r.status === 'approved') approved += d;
    else if (r.status === 'pending') pending += d;
    else if (r.status === 'draft') draft += d;
    else if (r.status === 'rejected') rejected += d;
  });
  // draft тоже резервирует дни — иначе можно набрать черновиков сверх баланса.
  return {
    available_days: avail,
    carry_over_days: carry,
    approved,
    pending,
    draft,
    rejected,
    planned: approved + pending + draft,
    left: total - approved - pending - draft,  // сколько ещё можно взять
    total,
    // Флаг для UI: строки баланса за год нет, показана норма ТК по умолчанию.
    defaulted: noRow || zeroed,
  };
}

/** Сколько «основных» (14-дневных) отпусков уже использовано — по КАЛЕНДАРНОЙ длительности. */
function mainUsed(periods, ignoreId) {
  return (periods || []).filter((r) =>
    r.status !== 'rejected' && r.status !== 'cancelled' &&
    r.id !== ignoreId &&
    (Number(r.cal_days) >= RULES.SINGLE_MAX || (!r.cal_days && Number(r.days) >= RULES.SINGLE_MAX))
  ).length;
}

// ── Начисление по стажу (решение бухгалтерии 07.12.2026) ──────────────────
/**
 * Округление дней до 3 знаков. Отдельная функция, чтобы не ловить
 * 0.30000000000000004 в балансе и в подсказках интерфейса.
 */
function roundDays(v) {
  const n = Number(v) || 0;
  const k = Math.pow(10, RULES.DAYS_PRECISION);
  return Math.round(n * k) / k;
}

/**
 * Полных месяцев, отработанных с начала года до даты (не включая дату).
 *
 * @param {string} dateIso — дата отпуска (день выхода)
 * @param {number} year — год, в котором считаем накопление
 *
 * Считаем календарные месяцы года: январь = 1 месяц к 1 февраля.
 * День месяца не важен — бухгалтерия начисляет 2,33 «за месяц», не за дни.
 */
function monthsAccruedInYear(dateIso, year) {
  const d = parseIso(dateIso);
  if (d.y > year) return 12;         // дата уже в следующем году — весь год прошёл
  if (d.y < year) return 0;
  return Math.max(0, Math.min(12, d.m - 1));
}

/**
 * Сколько дней заработано на дату — ОСНОВНАЯ формула графика отпусков.
 *
 *   доступно = остаток_на_01.01 + 2,33 × полных_месяцев_года − уже_занято
 *
 * Остаток на 01.01 приходит из таблицы бухгалтерии (`carry_over_days`) —
 * это дни, заработанные за прошлые годы и не отгулянные.
 * `available_days` — норма года (28), она нужна только для витрины
 * «положено за год», в проверке не участвует: 28 — это СКОРОСТЬ (2,33/мес),
 * а не стартовый капитал.
 *
 * @param {object} p
 * @param {string} p.dateIso — дата, на которую проверяем (день выхода в отпуск)
 * @param {number} p.year
 * @param {{available_days:number,carry_over_days:number}|null} p.daysRow
 * @param {Array} p.periods — периоды сотрудника (approved/pending/draft учитываются)
 * @param {number} [p.ignoreId] — период, который сейчас правим (не считать дважды)
 * @param {boolean} [p.accrue=true] — false для прошедших лет (2026 — архив)
 */
function availableOn(p) {
  const o = p || {};
  const year = Number(o.year);
  const dateIso = String(o.dateIso || '').slice(0, 10);
  const accrue = o.accrue !== false;

  const noRow = !o.daysRow;
  const rawAvail = o.daysRow ? o.daysRow.available_days : null;
  const available = rawAvail == null ? NaN : Number(rawAvail);
  const norm = Number.isFinite(available) && available > 0 ? available : RULES.DEFAULT_AVAILABLE;
  const carry = roundDays(o.daysRow ? o.daysRow.carry_over_days : 0);

  const months = accrue && dateIso ? monthsAccruedInYear(dateIso, year) : 0;
  const accrued = roundDays(RULES.ACCRUAL_PER_MONTH * months);
  // Стартовый остаток = дни за прошлые годы (carry_over_days).
  // available_days в накопление НЕ входит — это норма за год, а не сальдо.
  const earned = roundDays(carry + accrued);

  let used = 0;
  (o.periods || []).forEach((r) => {
    if (String(r.id) === String(o.ignoreId || '')) return;
    if (r.status !== 'approved' && r.status !== 'pending' && r.status !== 'draft') return;
    used += Number(r.days) || 0;
  });
  used = roundDays(used);

  const left = roundDays(earned - used);
  return {
    norm,                                   // «положено за год» — для витрины
    carry,                                  // остаток на 01.01
    months,                                 // сколько полных месяцев зачтено
    accrued,                                // начислено за месяцы (2,33 × months)
    earned,                                 // carry + accrued
    used,                                   // отгуляно и запланировано
    left,                                   // остаток (дробный)
    floorLeft: Math.floor(left),             // сколько реально можно взять (вниз)
    defaulted: noRow || (Number.isFinite(available) && available <= 0),
    accrue,
  };
}

/**
 * Валидация нового/правимого периода.
 *
 * @param {object} p
 * @param {object} p.calendar — из makeCalendar()
 * @param {number|string} p.year
 * @param {string} p.start,p.end — 'YYYY-MM-DD'
 * @param {Array} p.periods — существующие периоды сотрудника
 * @param {Array<string>} p.blockedDays — снятые директором дни ЭТОГО сотрудника
 * @param {{available_days:number,carry_over_days:number}|null} p.daysRow
 * @param {string} [p.ignoreId] — id правимого периода
 * @returns {{ok:boolean, code:string, msg:string, days:number, calDays:number, holidays:number, isMain:boolean, extendTo:string|null}}
 */
function validatePeriod(p) {
  const cal = p.calendar || {};
  const year = Number(p.year);
  const { start, end } = p;
  const fail = (code, msg, extra) => Object.assign(
    { ok: false, code, msg, days: 0, calDays: 0, holidays: 0, isMain: false, extendTo: null },
    extra || {}
  );

  if (!start || !end) return fail(CODES.EMPTY, 'Выберите дни в календаре.');
  if (String(end) < String(start)) return fail(CODES.ORDER, 'Дата окончания раньше начала.');

  const calDays = daysBetween(start, end);
  const holidays = holidaysIn(cal, start, end).length;
  const days = calDays - holidays;   // оплачиваемые (ст. 120 ТК)

  const base = { calDays, holidays, days };

  if (calDays <= 0) return fail(CODES.EMPTY, 'Период пустой.', base);

  // Границы года — проверяем ОБА конца
  if (String(start) < `${year}-01-01` || String(end) > `${year}-12-31`) {
    return fail(CODES.OUT_OF_YEAR, `График только на ${year} год — период должен целиком укладываться в год.`, base);
  }

  // Период целиком из праздников — отпускных дней нет
  if (days <= 0) {
    return fail(CODES.ALL_HOLIDAYS,
      `В эти дни только праздники (${holidays}) — календарных дней отпуска нет. Выберите другие даты.`, base);
  }

  const bal = balance(p.daysRow, p.periods);

  // Пересечение с собственными периодами
  const clash = (p.periods || []).find((r) =>
    r.id !== p.ignoreId && r.status !== 'rejected' && r.status !== 'cancelled' &&
    !(String(end) < String(r.date_from) || String(start) > String(r.date_to)));
  if (clash) {
    return fail(CODES.OVERLAP_OWN,
      `Пересекается с вашим периодом: ${fmtRange(String(clash.date_from).slice(0, 10), String(clash.date_to).slice(0, 10))}.`, base);
  }

  // Лимиты длительности.
  // ВАЖНО: заказчик ограничивает «14 дней РАЗОМ» и «не больше недели» — это про
  // длительность периода в КАЛЕНДАРНЫХ днях (как человек его себе представляет),
  // а не про оплачиваемые (оплачиваемые минус праздники уходят в баланс).
  // Иначе период 1–22 января (22 календарных дня!) проходил как «14 оплачиваемых».
  if (calDays > RULES.SINGLE_MAX) {
    return fail(CODES.TOO_LONG, `Разом можно не больше ${RULES.SINGLE_MAX} календарных дней (вы выбрали ${calDays}).`, base);
  }
  const isMain = calDays >= RULES.SINGLE_MAX;
  if (calDays > RULES.OTHER_MAX && !isMain) {
    return fail(CODES.OTHER_MAX, `Кроме основного отпуска — не больше ${RULES.OTHER_MAX} дней (вы выбрали ${calDays}).`, base);
  }
  if (isMain && !p.ignoreId && mainUsed(p.periods) >= RULES.SINGLE_PER_YEAR) {
    return fail(CODES.SINGLE_USED, `Отпуск на ${RULES.SINGLE_MAX} дней уже использован в этом году.`, Object.assign({ isMain: true }, base));
  }

  // Снятые директором дни — повторно нельзя
  const blocked = (p.blockedDays || []);
  if (blocked.length) {
    const hit = rangeDays(start, end).filter((d) => blocked.indexOf(d) >= 0);
    if (hit.length) {
      return fail(CODES.BLOCKED,
        `Директор не согласовал ${hit.length} из этих дней — поставьте другие даты.`, base);
    }
  }

  // Остаток дней — ПО СТАЖУ на дату выхода (решение бухгалтерии 07.12.2026).
  //
  // Раньше проверяли «влезает ли в 28 дней за год» — то есть весь лимит
  // доступен с 1 января. Бухгалтерия считает иначе: 28/12 = 2,33 за каждый
  // полный месяц. Человек, вышедший 10 марта, имеет 4,66 дня, а не 28.
  //
  // Смотрим НА ДАТУ НАЧАЛА отпуска: именно тогда наступает право.
  const acc = (typeof p.availableOn === 'function')
    ? p.availableOn({ dateIso: start, year, daysRow: p.daysRow, periods: p.periods, ignoreId: p.ignoreId })
    : null;
  if (acc) {
    // АРХИВНЫЙ ГОД (2026 и раньше): дни этого года уже закрыты бухгалтерией —
    // остаток на 01.01.2027 посчитан и загружен. Задним числом ставим ТОЛЬКО
    // факт «был в отпуске», без списания дней: иначе у Путкова/Даниловой,
    // отгулявших 2026 ещё до внедрения графика, баланс 2027 уменьшился бы
    // на уже учтённый отпуск. Решение 07.12.2026.
    if (isArchiveYear(year)) {
      return {
        ok: true, code: CODES.OK, msg: '',
        days, calDays, holidays, isMain,
        extendTo: holidays ? extendEnd(cal, start, days) : null,
        available: acc,
        archiveNoBalance: true,
        balanceNote: `За ${year} год дни не списываются: остаток на 01.01.2027 уже посчитан бухгалтерией`,
      };
    }
    // floor: взять можно только ЦЕЛОЕ число заработанных дней.
    // 11,66 -> 11; просить 12 нельзя, хотя «дробно» вроде хватает.
    if (acc.floorLeft < days) {
      return fail(CODES.NO_DAYS,
        `На ${fmtDay(start)} ${year} заработано ${acc.left} дн. `
        + `(остаток ${acc.carry} + ${acc.accrued} за ${acc.months} мес.). `
        + `Запрошено ${days} — доступно ${Math.max(0, acc.floorLeft)}. `
        + 'Возьмите меньше дней или передвиньте начало отпуска.', base);
    }
    return {
      ok: true, code: CODES.OK, msg: '',
      days, calDays, holidays, isMain,
      extendTo: holidays ? extendEnd(cal, start, days) : null,
      available: acc,
    };
  }

  // Фолбэк, если availableOn не передан (старые вызовы/тесты).
  // Держим прежнюю проверку по годовому лимиту.
  if (bal.left < days) {
    return fail(CODES.NO_DAYS,
      `Дни закончились: осталось ${Math.max(0, bal.left)} из ${bal.total}.`, base);
  }

  // Количество периодов
  const active = (p.periods || []).filter((r) =>
    r.status !== 'rejected' && r.status !== 'cancelled' && r.id !== p.ignoreId).length;
  if (active >= RULES.MAX_PARTS) {
    return fail(CODES.PARTS, `Не больше ${RULES.MAX_PARTS} периодов за год.`, base);
  }

  return {
    ok: true, code: CODES.OK, msg: '',
    days, calDays, holidays, isMain,
    extendTo: holidays ? extendEnd(cal, start, days) : null,
  };
}

/**
 * Пересечения с коллегами (предупреждение, не запрет).
 * @param {Array} others — [{employee_id, fio, date_from, date_to, days, status}]
 */
function clashesWith(periods, others, start, end, selfEmployeeId) {
  const out = [];
  (others || []).forEach((o) => {
    if (String(o.employee_id) === String(selfEmployeeId)) return;
    if (o.status === 'rejected' || o.status === 'cancelled') return;
    const from = String(o.date_from).slice(0, 10), to = String(o.date_to).slice(0, 10);
    if (String(end) < from || String(start) > to) return;
    const a = String(start) > from ? start : from;
    const b = String(end) < to ? end : to;
    out.push({
      employee_id: o.employee_id, fio: o.fio,
      date_from: from, date_to: to,
      overlap_days: daysBetween(a, b),
    });
  });
  out.sort((x, y) => y.overlap_days - x.overlap_days);
  return out;
}

/** Итог согласования: сколько директоров уже «за». */
function approvalProgress(votes, directorIds) {
  const yes = (votes || []).filter((v) => v.decision === 'approve').map((v) => Number(v.director_user_id));
  const total = (directorIds || []).length;
  const left = (directorIds || []).filter((id) => yes.indexOf(Number(id)) < 0);
  return { done: yes.filter((id) => (directorIds || []).map(Number).indexOf(id) >= 0).length, total, left };
}

module.exports = {
  RULES, CODES,
  pad, parseIso, toIso, daysInMonth, rangeDays, daysBetween, fmtDay, fmtRange,
  makeCalendar, isHoliday, isNonWorking, isWorkingDay,
  holidaysIn, chargedDays, extendEnd, holidayNote,
  windowOpen, daysToDeadline, isArchiveYear,
  balance, mainUsed, validatePeriod, clashesWith, approvalProgress,
  // начисление по стажу (07.12.2026)
  roundDays, monthsAccruedInYear, availableOn,
};
