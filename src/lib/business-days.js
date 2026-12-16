'use strict';

/**
 * D-559 (01.12.2026, заказчик): цветовые сроки оплаты ПО РАБОЧИМ ДНЯМ.
 *
 * «счета которые ещё не подошла оплата зелёные. если менее 3х дней жёлтые,
 *  если просрочена то красные. Счета без оплаты после согласования зелёные,
 *  если в течении 24 часов не оплатили то жёлтые, если в течении 72 часов
 *  не нажали оплачено, то красные. выходные не в счет, только рабочие дни
 *  за вычетом праздников».
 *
 * ИСТОЧНИК КАЛЕНДАРЯ — уже существующий производственный календарь:
 * таблица `work_calendar` (date, is_working, kind, title). Её заполняет график
 * офиса и читает `/api/vacations/calendar`. Отдельный справочник праздников не
 * заводим: два источника правды неизбежно разъедутся.
 *
 * ПОЧЕМУ СЕРВЕР, А НЕ КЛИЕНТ. Календарь читается одним запросом и кэшируется,
 * а клиенту остаётся раскрасить готовый тон. Иначе каждый фронт тянул бы
 * календарь сам и считал по-своему.
 */

const TZ = 'Europe/Moscow';
const WORK_START_HOUR = 9;
const WORK_END_HOUR = 18;

let _cache = new Map();   // year -> { at, days: Map<'YYYY-MM-DD', boolean> }

/**
 * D-574 (14.12.2026): привести дату к 'YYYY-MM-DD' — ЕДИНАЯ точка.
 *
 * Драйвер отдаёт `date` как JS Date (тип-парсер 1082 в services/db.js добавляет
 * 'T12:00:00.000Z'). Тогда `String(d).slice(0,10)` даёт «Thu Jan 28» — не дату.
 * Дальше `toUtcDate` не парсит, `businessDaysBetween` возвращает 0, и счёт со
 * сроком 28.01.2027 показывается как «оплатить сегодня» / «просрочено».
 * Ровно этот дефект заказчик увидел 14.12.2026: «12 780 ₽ · до 28.01.2027 ·
 * просрочено (сразу, >24ч)».
 *
 * @param {string|Date|null|undefined} value
 * @returns {string|null} 'YYYY-MM-DD' или null
 */
function ymdOf(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(value);
  }
  const s = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * D-574: срок оплаты строки — с учётом «эффективного» поля.
 *
 * Очередь директора отдаёт `due_date_eff = COALESCE(pi.due_date,
 * d.payment_due_at)`, но рядом лежит и «сырой» `due_date`, который у счетов из
 * письма равен NULL. Расчёт тона читал сырое поле → «срок не указан», а карточка
 * печатала дату из eff. Один вход для расчёта и показа.
 */
function rowDue(row) {
  const r = row || {};
  return ymdOf(r.due_date_eff || r.due_date || r.payment_due_at);
}

/** Сегодняшняя дата в МСК как 'YYYY-MM-DD'. */
function todayMsk(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now);
}

/** 'YYYY-MM-DD' → Date в UTC-полночь (чтобы сравнения не плыли от TZ). */
function toUtcDate(ymd) {
  const s = ymdOf(ymd);
  if (!s) return null;
  const p = s.split('-');
  if (p.length !== 3) return null;
  // p = [год, месяц, день] — Date.UTC принимает (год, МЕСЯЦ-1, день).
  const y = Number(p[0]);
  const m = Number(p[1]);
  const d = Number(p[2]);
  if (!Number.isFinite(y) || !Number.isFinite(m) || !Number.isFinite(d)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function fmtUtc(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Загрузить производственный календарь за год.
 * @returns {Promise<Map<string, boolean>>} 'YYYY-MM-DD' -> рабочий ли день
 */
async function loadWorkCalendar(db, year, opts = {}) {
  const key = Number(year);
  const cached = _cache.get(key);
  if (!opts.noCache && cached && (Date.now() - cached.at) < 60 * 60 * 1000) {
    return cached.days;
  }
  const days = new Map();
  try {
    const r = await db.query(
      `SELECT to_char(date,'YYYY-MM-DD') AS d, is_working
         FROM work_calendar WHERE date >= $1::date AND date <= $2::date`,
      [`${key}-01-01`, `${key}-12-31`]);
    for (const row of r.rows) days.set(row.d, row.is_working === true);
  } catch (e) {
    // Таблицы может не быть в тестовой базе — работаем по выходным.
    console.warn('[business-days] календарь не прочитан: ' + (e && e.message));
  }
  _cache.set(key, { at: Date.now(), days });
  return days;
}

function clearCache() { _cache = new Map(); }

/**
 * Рабочий ли день. Если календаря на год нет — только сб/вс.
 * @param {Map<string,boolean>} cal
 * @param {Date} dUtc
 */
function isWorkingDay(cal, dUtc) {
  const ymd = fmtUtc(dUtc);
  if (cal && cal.has(ymd)) return cal.get(ymd) === true;
  const wd = dUtc.getUTCDay();     // 0 = вс, 6 = сб
  return wd !== 0 && wd !== 6;
}

/** Прибавить N рабочих дней. */
function addBusinessDays(cal, fromYmd, n) {
  let d = toUtcDate(fromYmd);
  if (!d) return null;
  let left = Math.abs(Number(n) || 0);
  const step = Number(n) < 0 ? -1 : 1;
  let guard = 0;
  while (left > 0 && guard++ < 2000) {
    d = new Date(d.getTime() + step * 86400000);
    if (isWorkingDay(cal, d)) left--;
  }
  return fmtUtc(d);
}

/**
 * Сколько РАБОЧИХ дней между датами (b - a).
 * Работает в обе стороны: если b раньше a — вернёт отрицательное число.
 */
function businessDaysBetween(cal, aYmd, bYmd) {
  const a = toUtcDate(aYmd);
  const b = toUtcDate(bYmd);
  if (!a || !b) return 0;
  const diffDays = Math.round((b.getTime() - a.getTime()) / 86400000);
  if (diffDays === 0) return 0;
  const sign = diffDays > 0 ? 1 : -1;
  const start = sign > 0 ? a : b;
  const end = sign > 0 ? b : a;
  let count = 0;
  let guard = 0;
  // Считаем рабочие дни СТРОГО внутри интервала: день «a» не включаем,
  // день «b» включаем (это и есть «осталось рабочих дней до срока»).
  for (let i = 1; i <= Math.abs(diffDays) && guard++ < 4000; i++) {
    const cur = new Date(start.getTime() + i * 86400000);
    if (cur > end) break;
    if (isWorkingDay(cal, cur)) count++;
  }
  return count * sign;
}

/**
 * Сколько РАБОЧИХ ЧАСОВ прошло между моментами (для правила 24/72 часа).
 *
 * Часы копятся только внутри рабочего окна 9:00–18:00 МСК в рабочие дни.
 * Выходные и праздники не дают ни одного часа — ровно как просил заказчик.
 */
function businessHoursBetween(cal, fromIso, toDate = new Date()) {
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) return 0;
  const to = toDate instanceof Date ? toDate : new Date(toDate);
  if (to <= from) return 0;

  // Приводим к МСК через смещение: Europe/Moscow = UTC+3 без перехода на летнее.
  const MSK_OFFSET_MS = 3 * 3600 * 1000;
  const sh = (d) => new Date(d.getTime() + MSK_OFFSET_MS);   // сдвинутое «московское» время
  const fM = sh(from);
  const tM = sh(to);

  let total = 0;
  let cur = new Date(Date.UTC(fM.getUTCFullYear(), fM.getUTCMonth(), fM.getUTCDate()));
  const last = new Date(Date.UTC(tM.getUTCFullYear(), tM.getUTCMonth(), tM.getUTCDate()));
  let guard = 0;

  while (cur <= last && guard++ < 800) {
    if (isWorkingDay(cal, cur)) {
      const dayY = cur.getUTCFullYear();
      const dayM = cur.getUTCMonth();
      const dayD = cur.getUTCDate();
      // Начало и конец рабочего окна этого дня в «московских» мс.
      const winStart = Date.UTC(dayY, dayM, dayD, WORK_START_HOUR, 0, 0);
      const winEnd = Date.UTC(dayY, dayM, dayD, WORK_END_HOUR, 0, 0);
      const segStart = Math.max(winStart, fM.getTime());
      const segEnd = Math.min(winEnd, tM.getTime());
      if (segEnd > segStart) total += (segEnd - segStart) / 3600000;
    }
    cur = new Date(cur.getTime() + 86400000);
  }
  return Math.round(total * 10) / 10;
}

/**
 * Тон по СРОКУ ОПЛАТЫ.
 *
 *   нет срока            -> 'none'
 *   срок прошёл          -> 'red'
 *   до 3 раб. дней       -> 'yellow'
 *   иначе                -> 'green'
 *
 * @returns {{tone:string, left:number|null, label:string}}
 */
function dueTone(cal, dueYmd, todayYmd) {
  const due = ymdOf(dueYmd);
  const today = todayYmd || todayMsk();
  if (!due) return { tone: 'none', left: null, label: 'срок не указан' };

  const left = businessDaysBetween(cal, today, due);
  if (left < 0) {
    return { tone: 'red', left, label: 'просрочено ' + Math.abs(left) + ' р.д.' };
  }
  if (left === 0) {
    // Срок сегодня: платить надо сегодня — это уже «горит».
    return { tone: 'yellow', left, label: 'оплатить сегодня' };
  }
  if (left <= 3) {
    return { tone: 'yellow', left, label: 'осталось ' + left + ' р.д.' };
  }
  return { tone: 'green', left, label: 'осталось ' + left + ' р.д.' };
}

/**
 * Тон для счёта ПОСЛЕ согласования, ещё не оплаченного.
 *
 *   0–24 раб. часов  -> 'green'
 *   24–72 раб. часов -> 'yellow'
 *   более 72         -> 'red'
 */
function paidTone(cal, approvedIso, now = new Date()) {
  if (!approvedIso) return { tone: 'none', hours: null, label: 'ждёт оплаты' };
  const hours = businessHoursBetween(cal, approvedIso, now);
  if (hours > 72) return { tone: 'red', hours, label: 'не оплачен ' + Math.round(hours) + ' р.ч.' };
  if (hours > 24) return { tone: 'yellow', hours, label: 'не оплачен ' + Math.round(hours) + ' р.ч.' };
  return { tone: 'green', hours, label: 'не оплачен ' + Math.round(hours) + ' р.ч.' };
}

/**
 * 08.12.2026 (заказчик): просрочка оплаты для бух.
 *
 * Два режима:
 *   1) «Оплата сразу» — нет due_date ИЛИ due_date ≤ день согласования.
 *      Просрочка = сейчас ≥ (dir_approved_at + 24 часа), причём дедлайн
 *      обязан лежать в будний день: если +24ч попало на сб/вс/праздник,
 *      сдвигаем на то же время следующего рабочего дня.
 *      Чинит кейс: согласовали 07.12 вечером → утром 08.12 ещё НЕ просрочка.
 *   2) «Срок позже» — due_date строго после дня согласования.
 *      Просрочка только когда due_date < сегодня. Пока срок впереди —
 *      cron и красный цвет молчат.
 *
 * @returns {'immediate'|'later'|null}
 */
function paymentDueMode(row) {
  const due = rowDue(row);
  if (!due) return 'immediate';
  const approvedAt = row.dir_approved_at || null;
  const approvedDay = approvedAt ? todayMsk(new Date(approvedAt)) : null;
  if (approvedDay && due > approvedDay) return 'later';
  /* D-574 (14.12.2026, заказчик): «почему все счета горят красным, хотя они
     ещё не просрочены». Корень — вот здесь. `dir_approved_at` не выбирался в
     SQL очереди бухгалтерии (`getPendingForBuh`), approvedDay выходил null,
     режим падал в «сразу» — и счёт со сроком 28.01.2027 получал
     «просрочено (сразу, >24ч)». На проде так горели 12 счетов из 13.

     Правило, которое обязано держаться при ЛЮБОМ наборе колонок: если срок
     оплаты ещё впереди, счёт не может быть «сразу». Отсутствие метки
     согласования — не повод игнорировать явную будущую дату. */
  if (!approvedDay && due > todayMsk()) return 'later';
  // due в день согласования или раньше / согласования нет — «сразу».
  return 'immediate';
}

/**
 * Момент, с которого «сразу» считается просроченным.
 * Стена 24 часа от согласования; если дата дедлайна нерабочая — +сутки,
 * пока не попадём в рабочий день (календарь / пн–пт).
 */
function immediateOverdueAt(cal, approvedIso) {
  if (!approvedIso) return null;
  const from = new Date(approvedIso);
  if (Number.isNaN(from.getTime())) return null;
  let deadline = new Date(from.getTime() + 24 * 3600 * 1000);
  let guard = 0;
  while (guard++ < 21) {
    const ymd = todayMsk(deadline);
    const dUtc = toUtcDate(ymd);
    if (dUtc && isWorkingDay(cal, dUtc)) return deadline;
    deadline = new Date(deadline.getTime() + 86400000);
  }
  return deadline;
}

/**
 * D-575 (16.12.2026, заказчик): дедлайн-момент дня оплаты для напоминаний
 * инициатору. «Просрочка наступает за час до конца рабочего дня дня оплаты:
 * то есть 17:00 счёт не оплачен — значит он просрочен».
 *
 * Рабочее окно проекта — 9:00–18:00 МСК (WORK_START_HOUR / WORK_END_HOUR).
 * Срок — календарная дата `due_date` (YMD). Если эта дата нерабочая
 * (выходной/праздник по work_calendar), дедлайн переносится на 17:00
 * следующего рабочего дня: иначе напоминание пришлось бы на выходной.
 *
 * @param {Map<string,boolean>|null} cal — производственный календарь
 * @param {string|Date|null|undefined} dueYmd — срок оплаты
 * @param {Date} [now] — для тестов (не влияет на расчёт, оставлен для сигнатуры)
 * @returns {Date|null} момент 17:00 МСК (как UTC-Date) либо null, если срока нет
 */
function dueDeadlineAt(cal, dueYmd, now) {
  const due = ymdOf(dueYmd);
  if (!due) return null;
  let d = toUtcDate(due);
  if (!d) return null;
  let guard = 0;
  while (!isWorkingDay(cal, d) && guard++ < 60) {
    d = new Date(d.getTime() + 86400000);
  }
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  const day = d.getUTCDate();
  // 17:00 МСК = 14:00 UTC (Европа/Москва — UTC+3 без перехода на летнее).
  void now;
  return new Date(Date.UTC(y, m, day, WORK_END_HOUR - 1 - 3, 0, 0));
}

/**
 * Просрочен ли счёт к оплате (единый источник для UI и cron).
 * @returns {boolean}
 */
function isPaymentOverdue(cal, row, now = new Date()) {
  const status = String(row.status || '');
  const paymentStatus = String(row.payment_status || '');
  if (status === 'paid' || paymentStatus === 'paid') return false;
  /* D-560r (тринадцатый L3-аудит 13.12.2026): возвращённый бухгалтерией счёт
     живёт как `status='pending_payment'` + `payment_status='rework'/'question'`.
     Просрочки по нему быть не может: срок оплаты наступит только после
     повторной подачи, а сейчас он ждёт исправления у инициатора. Без этой
     ветки на клоне 12 счетов на 558 873,73 ₽ красились «оплатить сегодня»,
     а крон слал по ним «просрочена оплата». */
  if (paymentStatus === 'rework' || paymentStatus === 'question') return false;
  if (status === 'rework' || status === 'rejected' || status === 'draft'
    || status === 'awaiting_invoice' || status === 'archived' || status === 'expired') return false;
  const pending = status === 'pending_payment' || paymentStatus === 'pending_payment'
    || paymentStatus === 'awaiting_payment';
  if (!pending) return false;

  const today = todayMsk(now);
  const mode = paymentDueMode(row);
  const due = rowDue(row);

  if (mode === 'later') {
    return !!(due && due < today);
  }

  /* D-574 (14.12.2026): «сразу» не может быть просрочено раньше своего срока.
     Даже если метки согласования в строке нет (её не выбрал SQL), явная
     будущая дата оплаты — это «ещё не срок», а не «просрочено». */
  if (due && due >= today) return false;

  // immediate: 24 часа от согласования (с переносом через выходные).
  const approvedAt = row.dir_approved_at || row.updated_at || row.created_at || null;
  if (!approvedAt) {
    // Нет метки согласования — только календарный due, если он уже прошёл.
    return !!(due && due < today);
  }
  const at = immediateOverdueAt(cal, approvedAt);
  if (!at) return false;
  return now.getTime() >= at.getTime();
}

/**
 * Готовый блок для строки: цвет + подпись.
 *
 * 08.12.2026: просрочка («red») — только через isPaymentOverdue.
 * «Срок позже» — зелёный/жёлтый по due_date, пока дата не прошла.
 * «Сразу» — в grace-окне (до +24ч) жёлтый «оплатить», после — red.
 */
async function toneForRow(db, row, now = new Date()) {
  const today = todayMsk(now);
  const year = Number(today.slice(0, 4));
  const cal = await loadWorkCalendar(db, year);
  const status = String(row.status || '');
  const paymentStatus = String(row.payment_status || '');
  const due = rowDue(row);
  const pending = status === 'pending_payment' || paymentStatus === 'pending_payment'
    || paymentStatus === 'awaiting_payment';

  if (status === 'paid' || paymentStatus === 'paid') {
    return { tone: 'done', label: 'оплачен', left: null, hours: null, rule: 'paid' };
  }

  /* D-560r (тринадцатый L3-аудит 13.12.2026): «светофор срока» относится только
     к счетам, которые РЕАЛЬНО ждут оплаты. Возвращённый бухгалтерией счёт
     (`status='pending_payment'` + `payment_status='rework'/'question'`) и
     возвращённый директором (`status='rework'`) оплаты не ждут — иначе карточка
     писала «оплатить сегодня» на счёте, который инициатор ещё не исправил.
     На клоне так выглядели 12 счетов на 558 873,73 ₽. */
  if (paymentStatus === 'rework' || paymentStatus === 'question') {
    return {
      tone: 'returned', left: null, hours: null, rule: 'returned',
      label: paymentStatus === 'rework' ? 'возвращён бухгалтерией' : 'на вопросе',
    };
  }
  if (status === 'rework' || status === 'rejected') {
    return { tone: 'returned', left: null, hours: null, rule: 'returned', label: 'возвращён' };
  }
  if (status === 'awaiting_invoice' || status === 'draft'
    || status === 'archived' || status === 'expired') {
    return { tone: 'none', left: null, hours: null, rule: 'not_payable', label: 'не ждёт оплаты' };
  }

  const mode = paymentDueMode(row);

  // Срок позже дня согласования — классический календарный светофор.
  // Красный только если due реально прошёл (isPaymentOverdue).
  if (mode === 'later' && due) {
    if (isPaymentOverdue(cal, row, now)) {
      const left = businessDaysBetween(cal, today, due);
      return {
        tone: 'red', left, hours: null,
        label: 'просрочено ' + Math.abs(left) + ' р.д.',
        rule: 'due_date_later', immediate: false,
      };
    }
    const t = dueTone(cal, due, today);
    // dueTone мог бы покрасить «сегодня» жёлтым — ок; red не отдаём раньше срока.
    if (t.tone === 'red') {
      return { ...t, tone: 'yellow', label: 'оплатить сегодня', rule: 'due_date_later' };
    }
    return { ...t, rule: 'due_date_later', immediate: false };
  }

  // Оплата сразу (в т.ч. due = день согласования): grace 24ч.
  if (pending) {
    const base = row.dir_approved_at || row.updated_at || row.created_at || null;
    const overdue = isPaymentOverdue(cal, row, now);
    const hours = base ? businessHoursBetween(cal, base, now) : null;
    if (overdue) {
      return {
        tone: 'red', left: null, hours,
        label: 'просрочено (сразу, >24ч)',
        rule: 'immediate_24h', immediate: true,
      };
    }
    // В grace: если due сегодня — «оплатить сегодня», иначе зелёный/нейтральный.
    if (due && due === today) {
      return {
        tone: 'yellow', left: 0, hours,
        label: 'оплатить сегодня',
        rule: 'immediate_grace', immediate: true,
      };
    }
    // Без due — «сразу» внизу списка (D-561): тон нейтральный, чтобы не всплывали.
    if (!due) {
      return {
        tone: 'none', left: null, hours,
        label: hours != null ? ('не оплачен ' + Math.round(hours) + ' р.ч.') : 'ждёт оплаты',
        rule: 'immediate_grace', immediate: true,
      };
    }
    const t = dueTone(cal, due, today);
    if (t.tone === 'red') {
      return { ...t, tone: 'yellow', label: 'оплатить сегодня', rule: 'immediate_grace', immediate: true };
    }
    return { ...t, hours, rule: 'immediate_grace', immediate: true };
  }

  if (due) {
    const t = dueTone(cal, due, today);
    return { ...t, rule: 'due_date' };
  }

  return { tone: 'none', left: null, label: 'срок не указан', rule: 'none' };
}

// ─── Дедлайн анализа тендера (реестр ТО) ───────────────────────────────────
// Канон: internal = docs_deadline − 3 раб.дня (бесплатно) / −5 (платно),
// не раньше даты создания. Считаем Пн–Пт без производственного календаря
// (как было до D-559: реестр не должен зависеть от work_calendar).
// Эти функции выпали при переписке файла под тон счетов (D-559) — без них
// POST /api/tenders/registry падает 500: computeAnalysisDeadline is not a function.

function toDateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(value).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return s;
}

function parseLocalDate(iso) {
  const s = toDateOnly(iso);
  if (!s) return null;
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function formatLocalDate(d) {
  if (!d || Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isWeekendLocal(d) {
  const day = d.getDay();
  return day === 0 || day === 6;
}

function subBusinessDaysLocal(dateValue, n) {
  const start = parseLocalDate(dateValue);
  if (!start) return null;
  const steps = Math.max(0, Math.floor(Number(n) || 0));
  const cur = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  let left = steps;
  while (left > 0) {
    cur.setDate(cur.getDate() - 1);
    if (!isWeekendLocal(cur)) left -= 1;
  }
  return formatLocalDate(cur);
}

/** Внутренний дедлайн анализа = docs_deadline − 3/5 раб.дней, не раньше created_at. */
function computeAnalysisDeadline({ docs_deadline, participation_paid, created_at }) {
  const docs = toDateOnly(docs_deadline);
  if (!docs) return null;
  const n = participation_paid ? 5 : 3;
  let deadline = subBusinessDaysLocal(docs, n);
  const created = toDateOnly(created_at) || toDateOnly(new Date());
  if (deadline && created && deadline < created) deadline = created;
  return deadline;
}

function analysisBufferDays(participation_paid) {
  return participation_paid ? 5 : 3;
}

module.exports = {
  todayMsk,
  loadWorkCalendar,
  clearCache,
  isWorkingDay,
  addBusinessDays,
  businessDaysBetween,
  businessHoursBetween,
  dueTone,
  paidTone,
  paymentDueMode,
  immediateOverdueAt,
  dueDeadlineAt,
  ymdOf,
  isPaymentOverdue,
  toneForRow,
  toDateOnly,
  computeAnalysisDeadline,
  analysisBufferDays,
};
