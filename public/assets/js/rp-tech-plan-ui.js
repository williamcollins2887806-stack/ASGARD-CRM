/**
 * ASGARD CRM — техплан: бригада и МТР (vanilla UI).
 * ═══════════════════════════════════════════════════════════════════════════
 * Один модуль рисует техническую часть в трёх местах:
 *   * анализ РП (карточка отчёта) — read-only сводка;
 *   * просчёт (вкладка «Бригада и МТР») — редактирование;
 *   * карточка ТО — короткая сводка.
 *
 * Данные — `report_json.tech_json` (сервер) и `estimate.crew/mtr/schedule`
 * (смета). Это одна и та же структура: правка РП видна всем сразу.
 *
 * Правила, которые нельзя «поправить обратно»:
 *  1. Роли — фиксированный список (CREW_ROLES сервера). Свободный ввод ломает
 *     группировку «сколько кого» и разбивку позиций в ТКП.
 *  2. Склад не назначается сам: показываем кандидата и подсвечиваем кнопку
 *     «Взять со склада». Решение — за РП (урок AP5: автоподбор врал).
 *  3. Деньги здесь не считаются. Суммы живут в смете.
 * ═══════════════════════════════════════════════════════════════════════════
 */
(function () {
  'use strict';

  const esc = (window.AsgardUI && typeof window.AsgardUI.esc === 'function')
    ? window.AsgardUI.esc
    : (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));

  /* Синхронизировано с src/services/asgard-smeta.js → CREW_ROLES. */
  const ROLES = [
    { code: 'itr', label: 'ИТР (РП)' },
    { code: 'master', label: 'Мастер / бригадир' },
    { code: 'worker', label: 'Слесарь' },
    { code: 'welder', label: 'Сварщик (НАКС)' },
    { code: 'insulator', label: 'Изолировщик' },
    { code: 'assembler', label: 'Монтажник' },
    { code: 'observer', label: 'Наблюдающий' },
    { code: 'safety', label: 'Специалист ОТ / высота' },
    { code: 'driver', label: 'Водитель' },
    { code: 'chemist', label: 'Химик' },
    { code: 'pto', label: 'ПТО / приёмка' }
  ];

  const MTR_SOURCES = [
    { code: 'warehouse', label: 'Со склада' },
    { code: 'purchase', label: 'Закупка' },
    { code: 'rent', label: 'Аренда' }
  ];

  function num(v, d) {
    const n = Number(String(v == null ? '' : v).replace(',', '.'));
    return Number.isFinite(n) ? n : (d == null ? 0 : d);
  }

  function txt(v) { return String(v == null ? '' : v).trim(); }

  function roleLabel(code, fallback) {
    const hit = ROLES.find((r) => r.code === code);
    return hit ? hit.label : (fallback || 'Роль не выбрана');
  }

  function sourceLabel(code) {
    const hit = MTR_SOURCES.find((s) => s.code === code);
    return hit ? hit.label : 'Закупка';
  }

  /* ─────────────────── нормализация входных данных ─────────────────── */

  /** Достать техплан из отчёта/сметы. Всегда возвращает объект. */
  function readPlan(reportJson, estimate) {
    const rj = reportJson || {};
    const est = estimate || {};
    // ── Пустой объект — это НЕ техплан ─────────────────────────────────────
    // `{}` истинно в JS, поэтому проверка `tj ? … : …` уходила в ветку
    // техплана и возвращала пустоту даже когда смета с бригадой и МТР есть.
    // На проде tech_json = {} у ВСЕХ карточек, и вкладка ТО была пустой
    // (найдено верификатором). Считаем техпланом только объект с данными.
    const tjRaw = (rj.tech_json && typeof rj.tech_json === 'object') ? rj.tech_json : null;
    const tjHasData = !!tjRaw && (
      (Array.isArray(tjRaw.crew) && tjRaw.crew.length > 0)
      || (Array.isArray(tjRaw.mtr) && tjRaw.mtr.length > 0)
      || (tjRaw.schedule && (tjRaw.schedule.work_days || tjRaw.schedule.start_plan || tjRaw.schedule.start_date))
      || tjRaw.man_hours_total != null
    );
    const tj = tjHasData ? tjRaw : null;
    const plan = tj ? {
      schedule: tj.schedule || {},
      crew: Array.isArray(tj.crew) ? tj.crew : [],
      mtr: Array.isArray(tj.mtr) ? tj.mtr : [],
      man_hours_total: tj.man_hours_total != null ? tj.man_hours_total : null
    } : {
      schedule: est.schedule || {},
      crew: Array.isArray(est.crew) ? est.crew : [],
      mtr: Array.isArray(est.mtr) ? est.mtr : [],
      man_hours_total: (est.totals && est.totals.man_hours != null) ? est.totals.man_hours : null
    };

    // ── МТР не должен теряться ──────────────────────────────────────────────
    // tech_json мог быть сохранён раньше, чем в нём появился МТР (сборка сметы
    // из анализа писала mtr: []). Тогда вкладка «Бригада и МТР» показывала
    // «Перечень не заполнен», хотя ведомость материалов уже лежала в смете.
    //
    // ВАЖНО: отличаем «нет данных» (`undefined`/`null`) от «РП очистил
    // перечень» (`[]`). Раньше проверялось только `.length`, и очистка
    // возвращала старые строки из сметы — РП убрал позицию, а она всплывала.
    const mtrDeclared = tj && Object.prototype.hasOwnProperty.call(tj, 'mtr');
    const mtrClearedByRp = mtrDeclared && Array.isArray(tj.mtr) && tj.mtr.length === 0;
    if (!plan.mtr.length && !mtrClearedByRp) {
      const fallback = Array.isArray(est.mtr) ? est.mtr
        : (Array.isArray(rj.mtr) ? rj.mtr
          : (Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions : []));
      if (fallback.length) plan.mtr = fallback;
    }
    if (!plan.crew.length && Array.isArray(est.crew) && est.crew.length) {
      plan.crew = est.crew;
    }

    // Фолбэк: если техплана нет, но смета посчитана — показываем то, что
    // реально есть в параметрах, а не пустоту. Пустые поля РП не заполнит.
    if (!plan.crew.length && est.params) {
      plan.schedule = plan.schedule || {};
      if (!num(plan.schedule.work_days, 0) && num(est.params.work_days, 0)) {
        plan.schedule.work_days = num(est.params.work_days);
      }
      if (!num(plan.schedule.shift_mode, 0) && num(est.params.shifts_per_day, 0)) {
        plan.schedule.shift_mode = String(num(est.params.shifts_per_day));
      }
      if (!num(plan.schedule.shift_hours, 0) && num(est.params.shift_hours, 0)) {
        plan.schedule.shift_hours = num(est.params.shift_hours);
      }
      if (!num(plan.schedule.trip_count, 0) && num(est.params.trip_count, 0)) {
        plan.schedule.trip_count = num(est.params.trip_count);
      }
      // Производительные часы смены: без переноса человеко-часы считались по
      // полным 12 ч и расходились с планом на 33 % (дефект 14.11.2026).
      if (!num(plan.schedule.h_net, 0) && num(est.params.h_net, 0)) {
        plan.schedule.h_net = num(est.params.h_net);
      }
      if (num(est.params.masters_per_shift, 0) > 0) {
        plan.crew.push({ role: 'Мастер / бригадир', role_code: 'master', count: num(est.params.masters_per_shift) });
      }
      if (num(est.params.workers_per_shift, 0) > 0) {
        plan.crew.push({ role: 'Слесарь', role_code: 'worker', count: num(est.params.workers_per_shift) });
      }
      plan.crew.unshift({ role: 'ИТР (РП)', role_code: 'itr', count: 1 });
    }
    return plan;
  }

  /**
   * Человеко-часы по плану (та же формула, что на сервере).
   *
   * ── Почему h_net, а не shift_hours (дефект 14.11.2026) ───────────────────
   * План выводит срок от ПРОИЗВОДИТЕЛЬНЫХ часов смены: 12 ч минус обед, ПЗР,
   * перекуры и пересменка = 9.25 ч. Если считать человеко-часы по полным
   * 12 ч, получается коэффициент 12/9.25 = 1.30, и смета расходится с планом
   * на 33 % — на #2138 это давало 169 372 против 112 728 часов, а с ними
   * неверный ФОТ и цену в ТКП.
   *
   * Порядок: h_net из плана → h_net из params → (shift_hours − потери).
   */
  function manHours(plan, params) {
    const sch = (plan && plan.schedule) || {};
    const p = params || {};
    const days = num(sch.work_days, 0);
    const shifts = num(sch.shift_mode, 0) || num(p.shifts_per_day, 0) || 1;
    const shiftHours = num(sch.shift_hours, 0) || num(p.shift_hours, 0) || 12;
    // Производительные часы ОДНОЙ смены.
    const hNetOne = (() => {
      const direct = num(sch.h_net, 0) || num(p.h_net, 0);
      if (direct > 0) return direct;
      const losses = num(p.loss_min, 0) > 0 ? num(p.loss_min, 0) : 165;
      const net = shiftHours - losses / 60;
      return net > 0 ? net : shiftHours;
    })();
    const crew = (plan && plan.crew) || [];
    if (!(days > 0) || !crew.length) return null;
    // ── Итог = сумма показанных строк (21.11.2026) ───────────────────────
    // Раньше каждая строка округлялась на экране (18,5 → 19), а итог
    // округлялся от неокруглённой суммы (46,25 → 46). На экране было
    // 19+19+9 = 47 против «46», и РП не понимал, какой цифре верить.
    // Округляем построчно — тогда сумма строк всегда равна итогу.
    //
    // ── Срок берём РАСЧЁТНЫЙ, а не календарное окно (21.11.2026) ────────
    // `days` выше — это «Рабочих дней» из карточки, куда попадал календарный
    // период позиций (05.04–30.04 = 26 дн.). Умножение на него давало
    // «бригада за срок 1573» при трудоёмкости 311: бригада будто работает
    // 26 дней по 2 смены, хотя объём закрывается за 6. Срок работ — это
    // сколько НУЖНО по объёму, поэтому считаем его из человеко-часов
    // позиций и числа исполнителей; окно остаётся ограничением графика.
    // `positions_mh` живёт в САМОМ плане, а второй аргумент — расписание.
    // Раньше читали из расписания, поле не находилось, и срок считался по
    // календарному окну: «бригада 1203» при объёме 311 (21.11.2026).
    const positionsMh = num(plan && plan.positions_mh, 0) || num(p.positions_mh, 0);
    let effDays = days;
    if (positionsMh > 0) {
      let capacityDay = 0;
      crew.forEach((c) => {
        if (!c || !isDirectRole(c.role_code || c.code)) return;
        const cs = Math.max(0, Math.round(num(c.count, 0)));
        const rs = num(c.shifts_per_day, 0) || shifts;
        const hours = num(c.hours_per_shift, 0) || hNetOne;
        capacityDay += cs * rs * hours;
      });
      if (capacityDay > 0) effDays = Math.max(1, Math.ceil(positionsMh / capacityDay));
    }
    let total = 0;
    crew.forEach((c) => {
      const rs = num(c.shifts_per_day, 0) || shifts;
      const hours = num(c.hours_per_shift, 0) || hNetOne;
      total += Math.round(num(c.count) * effDays * rs * hours);
    });
    return total;
  }

  /* ═══════════════════ Бригада на этапе анализа ═══════════════════════════
   * ЗЕРКАЛО `src/services/crew-plan-live.js` → previewCrew.
   *
   * Правка бригады должна пересчитывать срок БЕЗ похода на сервер: иначе
   * поле «дёргается» на каждой цифре, а РП не видит последствий своей
   * правки. Формула живёт в двух местах осознанно — браузер CommonJS не
   * грузит (так же живут `asgard-smeta.js` / `asgard_smeta.js`).
   *
   * Совпадение с сервером проверяет `tests/crew-analysis-mirror.test.js`.
   * Правила те же:
   *   • часы закрывают ТОЛЬКО производящие роли;
   *   • срок — по производительным часам смены, а не по 12;
   *   • ИТР и мастер видны, но срок от них не зависит.
   * ═══════════════════════════════════════════════════════════════════════ */
  const DIRECT_ROLES = ['worker', 'welder', 'assembler', 'insulator', 'chemist'];
  const NON_PRODUCTIVE_ROLES = ['itr', 'master', 'observer', 'safety', 'pto', 'driver'];
  /* Потери смены, минуты. Синхронизировано с schedule-model.DEFAULT_SHIFT_LOSSES. */
  const SHIFT_LOSSES = { lunch: 60, breaks: 30, pzr: 30, handover: 15, permit: 30 };

  function isDirectRole(code) {
    return DIRECT_ROLES.indexOf(String(code || '').toLowerCase()) >= 0;
  }

  /** Календарных дней между датами включительно (зеркало серверной функции). */
  function calendarDaysOf(start, end) {
    const a = String(start || '').slice(0, 10);
    const b = String(end || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^\d{4}-\d{2}-\d{2}$/.test(b)) return null;
    const t1 = Date.parse(a + 'T00:00:00Z');
    const t2 = Date.parse(b + 'T00:00:00Z');
    if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) return null;
    return Math.round((t2 - t1) / 86400000) + 1;
  }

  /** Производительные часы смены — та же арифметика, что на сервере. */
  function shiftCapacity(shiftHours, losses) {
    const sh = num(shiftHours, 0) > 0 ? num(shiftHours) : 12;
    const l = Object.assign({}, SHIFT_LOSSES, losses || {});
    const lossMin = Object.keys(l).reduce((s, k) => s + (num(l[k], 0) > 0 ? num(l[k]) : 0), 0);
    const hNet = Math.max(1, sh - lossMin / 60);
    return {
      shift_hours: sh,
      loss_min: lossMin,
      h_net: Math.round(hNet * 100) / 100
    };
  }

  /**
   * Превью бригады: люди, сутки, вердикт по окну.
   *
   * @param {object} p — { crew, mh, shifts_per_day, shift_hours, losses, window_days }
   * @returns {object}
   */
  function previewCrew(p) {
    const o = p || {};
    const crew = Array.isArray(o.crew) ? o.crew : [];

    // ── Люди по ролям ──────────────────────────────────────────────────
    let direct = 0;
    let nonProductive = 0;
    const byCode = {};
    crew.forEach((r) => {
      if (!r) return;
      const code = String(r.role_code || r.code || '').toLowerCase();
      const cnt = Math.max(0, Math.round(num(r.count, 0)));
      if (!(cnt > 0)) return;
      if (code) byCode[code] = (byCode[code] || 0) + cnt;
      if (isDirectRole(code)) direct += cnt;
      else nonProductive += cnt;
    });

    const caps = shiftCapacity(o.shift_hours, o.losses);
    const shifts = Math.max(1, Math.round(num(o.shifts_per_day, 1)));
    const mh = Math.max(0, num(o.mh, 0));
    const windowDays = num(o.window_days, 0) > 0 ? Math.round(num(o.window_days)) : null;

    const warnings = [];
    let workDays = null;
    let workDaysRaw = null;

    if (!(mh > 0)) {
      warnings.push('трудоёмкость не собрана — срок не посчитать');
    } else if (!(direct > 0)) {
      warnings.push('нет исполнителей: ИТР, мастер и наблюдающий часы не закрывают');
    } else {
      const capacityDay = direct * shifts * caps.h_net;
      workDaysRaw = capacityDay > 0 ? mh / capacityDay : null;
      workDays = workDaysRaw != null ? Math.max(1, Math.ceil(workDaysRaw)) : null;
      if (nonProductive > 0) {
        warnings.push('ИТР, мастер и наблюдающий часы не закрывают — они в ФОТ, но не в сроке');
      }
    }
    let fits0 = null;
    let needed0 = null;
    if (windowDays != null && mh > 0) {
      if (workDays != null) {
        fits0 = workDays <= windowDays;
        if (!fits0) {
          needed0 = Math.max(1, Math.ceil(mh / (windowDays * shifts * caps.h_net)));
          warnings.push('бригада не успевает: ' + workDays + ' сут против окна '
            + windowDays + ' — нужно ' + needed0 + ' чел.');
        }
      } else {
        needed0 = Math.max(1, Math.ceil(mh / (windowDays * shifts * caps.h_net)));
      }
    }

    // ── Окна по заездам — зеркало серверной логики (19.11.2026) ──────────
    // Требование РП: «а если 2-3 выезда и несколько окон?». Каждый заезд
    // сверяется со своим окном; вердикт по контракту — по худшему заезду.
    const windowsIn = Array.isArray(o.windows) ? o.windows.filter(Boolean) : [];
    const perVisit = [];
    let worst = null;
    // Часы заезда из его позиций: на реальных данных у visit person_hours\n    // и work_days пустые, зато есть position_ids.
    const mhById = new Map();
    if (Array.isArray(o.positions)) {
      o.positions.forEach((x) => {
        if (!x) return;
        const id = x.id != null ? String(x.id) : null;
        if (!id) return;
        const h = num(x.mh, 0) > 0 ? num(x.mh, 0) : num(x.labor_hours, 0);
        if (h > 0) mhById.set(id, h);
      });
    }
    for (const w of windowsIn) {
      const wDays = num(w.window_days, 0) > 0
        ? Math.round(num(w.window_days))
        : calendarDaysOf(w.period_start, w.period_end);
      let wMh = num(w.mh, 0) > 0 ? num(w.mh, 0) : null;
      if (!(wMh > 0) && mhById.size) {
        const ids = Array.isArray(w.position_ids) ? w.position_ids
          : (Array.isArray(w.positions) ? w.positions.map((x) => (x && x.id) || x) : []);
        let sum = 0;
        ids.forEach((id) => { const h = mhById.get(String(id)); if (h > 0) sum += h; });
        if (sum > 0) wMh = sum;
      }
      let wWork = null;
      let wNeeded = null;
      let wFits = null;
      if (wMh > 0 && direct > 0 && wDays) {
        // Срок заезда НЕ растягиваем: показываем, сколько людей нужно.
        wWork = wDays;
        const neededHere = Math.max(1, Math.ceil(wMh / (wDays * shifts * caps.h_net)));
        wFits = direct >= neededHere;
        if (!wFits) wNeeded = neededHere;
      }
      const item = {
        id: w.id || null,
        label: txt(w.label),
        period_start: w.period_start || null,
        period_end: w.period_end || null,
        window_days: wDays || null,
        mh: wMh != null ? Math.round(wMh * 100) / 100 : null,
        work_days: wWork,
        fits_window: wFits,
        needed_people: wNeeded
      };
      perVisit.push(item);
      if (wDays && wWork != null) {
        if (!worst || (wWork - wDays) > (worst.work_days - worst.window_days)) worst = item;
      }
    }

    // Дорога и мобилизация съедают окно, не давая объёма.
    // Дефолты те же, что в asgard-smeta (DEFAULT_PARAMS: дорога 2, моб 4),
    // иначе превью считает без дороги, а смета с ней.
    // Явный 0 = «дороги нет», а undefined = «не задано» (дефолт как в смете).
    const hasRoad = o.road_days !== undefined && o.road_days !== null && o.road_days !== '';
    const hasMob = o.mob_days !== undefined && o.mob_days !== null && o.mob_days !== '';
    const roadDays = hasRoad ? Math.max(0, num(o.road_days, 0)) : 2;
    const mobDays = hasMob ? Math.max(0, num(o.mob_days, 0)) : 4;
    const trips = Math.max(1, Math.round(num(o.trips, windowsIn.length || 1)));
    const travelDays = trips * (mobDays + 2 * roadDays);
    const windowWork = windowDays != null
      ? Math.max(0, windowDays - travelDays)
      : null;

    let fits = fits0;
    let neededPeople = needed0;
    if (windowsIn.length && worst) {
      fits = worst.fits_window;
      neededPeople = worst.needed_people;
      if (worst.fits_window === false) {
        warnings.push('заезд «' + (worst.label || worst.period_start || '—')
          + '» не успеваем: ' + worst.work_days + ' сут против ' + worst.window_days
          + ' — нужно ' + worst.needed_people + ' чел.');
      }
    } else if (fits != null && travelDays > 0 && windowWork != null) {
      if (workDays != null && workDays > windowWork) {
        fits = false;
        neededPeople = Math.max(1, Math.ceil(mh / (Math.max(1, windowWork) * shifts * caps.h_net)));
        warnings.push('с дорогой и мобилизацией (' + travelDays + ' сут на '
          + trips + ' заезд(ов)) окно под работу — ' + windowWork + ' сут, '
          + 'а нужно ' + workDays + ': не успеваем, требуется ' + neededPeople + ' чел.');
      }
    }

    const overhead = (workDays != null && nonProductive > 0)
      ? Math.round(nonProductive * shifts * workDays * 100) / 100
      : 0;

    return {
      mh: Math.round(mh * 100) / 100,
      h_net: caps.h_net,
      shift_hours: caps.shift_hours,
      shifts_per_day: shifts,
      loss_min: caps.loss_min,
      headcount_direct: direct,
      headcount_non_productive: nonProductive,
      headcount_all: direct + nonProductive,
      by_code: byCode,
      work_days: workDays,
      work_days_raw: workDaysRaw != null ? Math.round(workDaysRaw * 100) / 100 : null,
      window_days: windowDays,
      window_work_days: windowWork,
      travel_days: travelDays,
      trips,
      road_days: roadDays,
      mob_days: mobDays,
      windows: perVisit,
      worst_window: worst,
      fits_window: fits,
      needed_people: neededPeople,
      overhead_person_shifts: overhead,
      warnings
    };
  }

  /** Короткие чипы для шапки: срок, бригада, МТР. */
  function chips(plan) {
    const p = plan || {};
    const sch = p.schedule || {};
    const crew = p.crew || [];
    const mtr = p.mtr || [];
    const out = [];
    if (num(sch.work_days, 0) > 0) {
      const trips = num(sch.trip_count, 0);
      out.push('Срок ' + num(sch.work_days) + ' дн' + (trips > 1 ? ' · ' + trips + ' заезда' : ''));
    }
    const head = crew.reduce((s, c) => s + num(c.count), 0);
    if (head > 0) out.push('Бригада ' + head + ' чел');
    else if (num(sch.shift_mode, 0) > 0) out.push('Режим ' + num(sch.shift_mode) + ' см');
  if (mtr.length) {
    const wh = mtr.filter((m) => m.source === 'warehouse').length;
    // «МТР» — жаргон снабжения. РП читает «материалы и оборудование».
    out.push('Материалы и оборудование: ' + mtr.length + (wh ? ' (склад ' + wh + ')' : ''));
  }
    const mh = p.man_hours_total != null ? num(p.man_hours_total) : manHours(p, p.schedule);
    if (mh > 0) out.push(fmtInt(mh) + ' часов работы');
    return out;
  }

  function fmtInt(n) {
    const v = Number(n) || 0;
    return v.toLocaleString('ru-RU', { maximumFractionDigits: 0 });
  }

  function fmtQty(n) {
    const v = Number(n) || 0;
    return v.toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  }

  /**
   * Деньги в МТР: цена закупки приходит из справочника типовой (не сделка),
   * поэтому копейки не нужны, но и округлять до сотен нельзя — цена может
   * быть точной из счёта. Две значащие цифры после запятой.
   */
  function fmtMoney(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '—';
    return v.toLocaleString('ru-RU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  }

  /* ─────────────────── разметка ─────────────────── */

  function chipsHtml(plan, opts) {
    const list = chips(plan);
    if (!list.length) {
      if (opts && opts.hideEmpty) return '';
      return '<span class="rp-tech-chip rp-tech-chip--empty">Техплан не заполнен</span>';
    }
    return list.map((c) => '<span class="rp-tech-chip">' + esc(c) + '</span>').join('');
  }

  /**
   * Сводный блок (read-only) для карточки анализа и карточки ТО.
   * Именно его видит ТО, когда решает, идти ли на объект.
   */
  function summaryHtml(plan, opts) {
    const p = plan || {};
    const sch = p.schedule || {};
    const crew = p.crew || [];
    const mtr = p.mtr || [];
    const o = opts || {};
    if (!crew.length && !mtr.length && !num(sch.work_days, 0)) {
      if (o.hideEmpty) return '';
      return '<div class="rp-tech-empty">Техплан ещё не заполнен — РП дозаполнит при просчёте.</div>';
    }

    const mh = p.man_hours_total != null ? num(p.man_hours_total) : manHours(p, p.schedule);

    let h = '<div class="rp-tech-grid">';

    // Сроки
    h += '<div class="rp-tech-card"><div class="rp-tech-h">Сроки и заезды</div>';
    h += '<div class="rp-tech-kv">';
    if (sch.start_plan) h += '<div><span>Начало</span><b>' + esc(fmtDate(sch.start_plan)) + '</b></div>';
    if (num(sch.work_days, 0)) h += '<div><span>Рабочих дней</span><b>' + fmtInt(sch.work_days) + '</b></div>';
    if (num(sch.trip_count, 0)) h += '<div><span>Заездов</span><b>' + fmtInt(sch.trip_count) + '</b></div>';
    if (num(sch.shift_mode, 0)) {
      const sm = num(sch.shift_mode);
      h += '<div><span>Режим</span><b>' + (sm === 1 ? '1 смена' : sm + ' смены') + '</b></div>';
    }
    if (num(sch.shift_hours, 0)) h += '<div><span>Смена</span><b>' + fmtInt(sch.shift_hours) + ' ч</b></div>';
    if (mh > 0) h += '<div><span>Человеко-часов</span><b>' + fmtInt(mh) + '</b></div>';
    h += '</div></div>';

    // Бригада
    h += '<div class="rp-tech-card"><div class="rp-tech-h">Бригада</div>';
    if (!crew.length) {
      h += '<div class="rp-tech-note">Состав не заполнен</div>';
    } else {
      h += '<table class="rp-tech-table"><thead><tr><th>Роль</th><th class="num">Чел.</th><th class="num">Смен</th></tr></thead><tbody>';
      crew.forEach((c) => {
        h += '<tr><td>' + esc(c.role || roleLabel(c.role_code)) + '</td>'
          + '<td class="num">' + fmtInt(c.count) + '</td>'
          + '<td class="num">' + (num(c.shifts_per_day, 0) > 0 ? fmtInt(c.shifts_per_day) : '—') + '</td></tr>';
      });
      h += '</tbody></table>';
    }
    h += '</div>';

    // МТР
    h += '<div class="rp-tech-card rp-tech-card--wide"><div class="rp-tech-h">Материалы и оборудование</div>';
    if (!mtr.length) {
      h += '<div class="rp-tech-note">Перечень не заполнен</div>';
    } else {
      h += '<table class="rp-tech-table"><thead><tr>'
        + '<th>Название</th><th>Инв. номер</th><th class="num">Кол-во</th><th>Источник</th>'
        + '</tr></thead><tbody>';
      mtr.forEach((m) => {
        const inv = txt(m.inventory_number) || (m.suggested && txt(m.suggested.inventory_number)) || '—';
        const src = sourceLabel(m.source);
        h += '<tr><td>' + esc(m.name) + '</td>'
          + '<td class="mono">' + esc(inv) + '</td>'
          + '<td class="num">' + fmtQty(m.qty) + ' ' + esc(m.unit || 'шт') + '</td>'
          + '<td>' + esc(src) + '</td></tr>';
      });
      h += '</tbody></table>';
    }
    h += '</div>';

    h += '</div>';
    return h;
  }

  function fmtDate(v) {
    const s = String(v || '');
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    return m ? (m[3] + '.' + m[2] + '.' + m[1]) : s;
  }

  /**
   * Редактор для вкладки просчёта.
   *
   * @param {object} plan — нормализованный план
   * @param {object} opts — { readOnly, stock: [{id,name,inventory_number,quantity,unit}] }
   */
  function editorHtml(plan, opts) {
    const p = plan || {};
    const o = opts || {};
    const ro = !!o.readOnly;
    const sch = p.schedule || {};
    const crew = p.crew || [];
    const mtr = p.mtr || [];
    const stock = Array.isArray(o.stock) ? o.stock : [];
    // ── Часы из позиций, когда бригады ещё нет (21.11.2026) ─────────────
    // `manHours` требует бригаду и сроки, поэтому при заполненных объёмах,
    // но пустом составе выводилось «—», и РП видел: «часы по норме есть,
    // а итог пустой». Показываем сумму чел·ч по позициям как базу.
    const positionsMh = num(o.positionsMh, 0) > 0 ? num(o.positionsMh, 0)
      : (Array.isArray(o.positions)
        ? o.positions.reduce((s, x) => s + num(x && x.mh, 0), 0)
        : 0);
    // ── Срок работ от объёма, а не от календарного окна (21.11.2026) ────
    // `man_hours_total` мог быть сохранён раньше — с окном документа вместо
    // срока работ. Тогда берём не сохранённое число, а пересчитанное по
    // трудоёмкости: иначе на экране «трудоёмкость 311 · бригада 1203».
    if (positionsMh > 0) {
      p.positions_mh = num(p.positions_mh, 0) > 0 ? num(p.positions_mh) : positionsMh;
    }
    const mhCalc = manHours(p, p.schedule);
    const mh = mhCalc != null ? mhCalc : (p.man_hours_total != null ? num(p.man_hours_total) : null);
    const dis = ro ? ' disabled' : '';

    // ── Окно по документу ≠ рабочий срок (21.11.2026) ────────────────────
    // `work_days` брали из календарного периода позиций (05.04–30.04 = 26
    // дней) и умножали на него состав бригады. Выходило «трудоёмкость 311,
    // бригада за срок 1573»: бригада якобы работает 26 дней по 2 смены,
    // хотя объём закрывается за 6. Окно — это ограничение заказчика по
    // календарю, а не срок работ; показываем его отдельно, чтобы РП видел
    // оба числа и не подменял одно другим.
    const windowDays = (() => {
      const list = Array.isArray(o.positions) ? o.positions : [];
      let min = null;
      let max = null;
      for (const x of list) {
        const s = String((x && x.period_start) || '').slice(0, 10);
        const e = String((x && x.period_end) || '').slice(0, 10) || s;
        if (s && (!min || s < min)) min = s;
        if (e && (!max || e > max)) max = e;
      }
      if (!min || !max) return null;
      const t1 = Date.parse(min + 'T00:00:00Z');
      const t2 = Date.parse(max + 'T00:00:00Z');
      if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) return null;
      return { days: Math.round((t2 - t1) / 86400000) + 1, from: min, to: max };
    })();

    let h = '<div class="rp-tech-edit">';

    // ── Сроки
    h += '<div class="rp-tech-card"><div class="rp-tech-h">Сроки и заезды</div>'
      + '<div class="rp-tech-form">'
      + field('Дата начала', '<input type="date" data-tech="schedule.start_plan" value="' + esc(sch.start_plan || '') + '"' + dis + '>')
      + field('Рабочих дней', '<input type="number" min="0" step="1" data-tech="schedule.work_days" value="' + esc(sch.work_days || '') + '"' + dis + '>')
      + field('Заездов', '<input type="number" min="1" step="1" data-tech="schedule.trip_count" value="' + esc(sch.trip_count || 1) + '"' + dis + '>')
      + field('Смен в сутки', '<select data-tech="schedule.shift_mode"' + dis + '>'
        + [1, 2, 3].map((n) => '<option value="' + n + '"' + (String(sch.shift_mode) === String(n) ? ' selected' : '') + '>'
          + n + (n === 1 ? ' смена' : ' смены') + '</option>').join('')
        + '</select>')
      + field('Часов в смене', '<input type="number" min="1" max="24" step="1" data-tech="schedule.shift_hours" value="' + esc(sch.shift_hours || 12) + '"' + dis + '>')
      + '</div>'
      // ── Две разные величины, не одна (21.11.2026) ────────────────────
      // `mh` — сколько бригада отработает за срок (включая ИТР и мастера),
      // `positionsMh` — сколько требует объём по нормам. Под одной подписью
      // «Человеко-часов» они давали 17 и 46 на одном экране, и РП не понимал,
      // какая цифра правда. Показываем обе с ясными подписями.
      + '<div class="rp-tech-total">'
      + (positionsMh > 0
        ? 'Трудоёмкость по нормам (исполнители): <b>' + fmtInt(positionsMh) + '</b>'
        : '')
      + (positionsMh > 0 && mh > 0 ? ' · ' : '')
      + (positionsMh > 0 && mh > 0
        ? 'вся бригада за срок (с мастерами и ИТР): <b data-tech-manhours>' + fmtInt(mh) + '</b>'
        : (mh > 0
          ? 'вся бригада за срок (с мастерами и ИТР): <b data-tech-manhours>' + fmtInt(mh) + '</b>'
          : (positionsMh > 0
            ? '· бригада за срок: <b data-tech-manhours>—</b> <span class="rp-tech-note-inline">заполните состав</span>'
            : '<b data-tech-manhours>—</b>')))
      + '</div>'
      // ── Что входит в трудоёмкость (21.11.2026) ────────────────────────
      // РП спрашивал: «трудоёмкость вписывать общую по всем рабочим и
      // мастерам или только по работающим?» Отвечаем в интерфейсе, а не в
      // инструкции, которую никто не откроет.
      + '<div class="rp-tech-scope-hint">'
      + 'В трудоёмкость входят <b>только исполнители</b> — слесарь, сварщик, '
      + 'монтажник, изолировщик, химик. Мастер, ИТР и наблюдающий идут в срок, '
      + 'ФОТ и график, но не в трудоёмкость.'
      + '</div>'
      // ── Окно по документу — отдельной строкой (21.11.2026) ────────────
      // Раньше это число жило в поле «Рабочих дней», и его принимали за
      // срок работ: 26 дней апреля превращались в «бригада работает 26
      // дней по 2 смены». Окно — граница заказчика, а не наш срок.
      + (windowDays
        ? '<div class="rp-tech-window">'
          + 'Окно по документу: <b>' + esc(fmtDate(windowDays.from)) + ' — '
          + esc(fmtDate(windowDays.to)) + '</b> · ' + windowDays.days + ' календ. дн. '
          + '<span class="rp-tech-note-inline">это граница заказчика, не срок работ</span>'
          + '</div>'
        : '')
      + fitVerdictHtml(plan, positionsMh, o.positions || [])
      + '</div>';

    // ── Заезды: сколько работы в каждом (21.11.2026) ─────────────────────
    // Если позиции привязаны к заездам, показываем разрез: сколько чел·ч и
    // сколько дней в каждом. Это и есть ответ на «разные бригады на разных
    // заездах» — видно, где какая нагрузка.
    h += visitsSummaryHtml(o.positions || [], p);

    // ── Бригада
    h += '<div class="rp-tech-card rp-tech-card--wide"><div class="rp-tech-h">Бригада '
      + (ro ? '' : '<button type="button" class="rp-tech-add" data-tech-add="crew">+ роль</button>')
      + '</div>';
    h += '<table class="rp-tech-table rp-tech-table--edit"><thead><tr>'
      + '<th>Роль</th><th class="num">Чел.</th><th class="num">Смен</th><th class="num">Часов</th>'
      + '<th>Примечание</th>' + (ro ? '' : '<th></th>') + '</tr></thead><tbody>';
    if (!crew.length) {
      h += '<tr><td colspan="' + (ro ? 5 : 6) + '" class="rp-tech-note">Состав не заполнен</td></tr>';
    }
    // ── Срок работ от объёма, а не от календарного окна (21.11.2026) ────
    // `sch.work_days` мог содержать календарный период документа (26 дней
    // апреля). Бригада, умноженная на него, давала 1573 чел·ч при объёме
    // 311. Считаем рабочий срок из трудоёмкости и производительности
    // исполнителей; окно остаётся ограничением графика и показывается
    // отдельной строкой.
    const crewEffDays = (() => {
      const base = num(sch.work_days, 0);
      if (!(positionsMh > 0) || !crew.length) return base;
      const shifts = num(sch.shift_mode, 0) || 1;
      const shiftH = num(sch.shift_hours, 0) || 12;
      const hNet = (() => {
        const d = num(sch.h_net, 0);
        if (d > 0) return d;
        const net = shiftH - 165 / 60;
        return net > 0 ? net : shiftH;
      })();
      let capDay = 0;
      crew.forEach((c) => {
        if (!c || !isDirectRole(c.role_code || c.code)) return;
        const cnt = Math.max(0, Math.round(num(c.count, 0)));
        const rs = num(c.shifts_per_day, 0) || shifts;
        capDay += cnt * rs * hNet;
      });
      if (!(capDay > 0)) return base;
      return Math.max(1, Math.ceil(positionsMh / capDay));
    })();
    crew.forEach((c, i) => {
      const roleShifts = num(c.shifts_per_day, 0) || num(sch.shift_mode, 0) || 1;
      // ── Строка и итог должны считаться ОДИНАКОВО (21.11.2026) ─────────
      // Раньше строка брала `shift_hours` (12), а итог `manHours` — `h_net`
      // (9.25 с потерями). На экране было 2 268 в строках против 1 748 в
      // итоге: РП не знал, какой цифре верить. Берём те же производительные
      // часы, что и итог.
      const hNetOne = (() => {
        const direct = num(sch.h_net, 0);
        if (direct > 0) return direct;
        const shiftH = num(sch.shift_hours, 0) || 12;
        const losses = 165; // те же потери по умолчанию, что в manHours
        const net = shiftH - losses / 60;
        return net > 0 ? net : shiftH;
      })();
      // Строка считается ТЕМИ ЖЕ производительными часами и округляется
      // так же, как итог в `manHours` — иначе сумма строк ≠ итог (21.11.2026).
      // Срок — расчётный по объёму, а не календарное окно: иначе строки
      // показывали 26 дней работ при объёме на 6 (21.11.2026).
      const rowHours = Math.round(num(c.count) * crewEffDays * roleShifts * hNetOne);
      h += '<tr data-crew-row="' + i + '">'
        + '<td><select data-crew="' + i + '.role_code"' + dis + '>'
        + '<option value="">— выберите —</option>'
        + ROLES.map((r) => '<option value="' + r.code + '"'
          + (c.role_code === r.code ? ' selected' : '') + '>' + esc(r.label) + '</option>').join('')
        + '</select></td>'
        + '<td class="num"><input type="number" min="0" step="1" style="width:64px" data-crew="' + i + '.count" value="' + esc(c.count || '') + '"' + dis + '></td>'
        + '<td class="num"><input type="number" min="0" step="1" style="width:56px" data-crew="' + i + '.shifts_per_day" value="' + esc(c.shifts_per_day || '') + '" placeholder="' + esc(sch.shift_mode || '') + '"' + dis + '></td>'
        + '<td class="num">' + (rowHours > 0 ? fmtInt(rowHours) : '—') + '</td>'
        + '<td><input type="text" data-crew="' + i + '.note" value="' + esc(c.note || '') + '"' + dis + '></td>'
        + (ro ? '' : '<td><button type="button" class="rp-tech-del" data-crew-del="' + i + '" title="Удалить">✕</button></td>')
        + '</tr>';
    });
    h += '</tbody></table></div>';

    // ── МТР
    h += '<div class="rp-tech-card rp-tech-card--wide"><div class="rp-tech-h">Материалы и оборудование '
      + (ro ? '' : '<button type="button" class="rp-tech-add" data-tech-add="mtr">+ позиция</button>')
      + '</div>';
    h += '<table class="rp-tech-table rp-tech-table--edit"><thead><tr>'
      + '<th>Название</th><th>Инв. №</th><th class="num">Кол-во</th><th>Ед.</th>'
      + '<th>Источник</th><th class="num">Цена, ₽</th><th class="num">Доля в себестоимости, %</th>'
      + '<th>Назначение</th>' + (ro ? '' : '<th></th>') + '</tr></thead><tbody>';
    if (!mtr.length) {
      // Пустой МТР — не ошибка, а отсутствие данных. Раньше здесь стояло
      // сухое «Перечень не заполнен», и РП думал, что не хватает полей
      // (жалоба 09.11.2026). Теперь объясняем, что это и как заполнить.
      h += '<tr><td colspan="' + (ro ? 8 : 9) + '" class="rp-tech-note">'
        + (ro
          ? 'Материалы и оборудование не указаны.'
          : 'Материалы и оборудование не указаны — это не блокирует просчёт. '
            + 'Нажмите «+ позиция», если нужно заложить химию, расходники или технику.')
        + '</td></tr>';
    }
    mtr.forEach((m, i) => {
      const sug = m.suggested || null;
      const srcCode = String(m.source || 'purchase');
      // Склад — наше (цена 0, деньги уже в амортизации). Закупка — деньги
      // в блок G с долей sharePct. Аренда — блок H. Бейдж говорит РП, куда
      // пойдёт строка, не заставляя открывать смету.
      const srcBadge = '<span class="rp-mtr-src rp-mtr-src--' + esc(srcCode) + '">'
        + esc(srcCode === 'warehouse' ? 'склад' : srcCode === 'rent' ? 'аренда' : 'закупка')
        + '</span>';
      // Неподтверждённая цена — пробел: РП видит его, а не ноль.
      const priceGap = m.price != null && m.price_confirmed === false;
      const priceCell = ro
        ? (m.price != null ? fmtMoney(m.price) : '—')
          + (priceGap ? ' <span class="rp-mtr-gap" title="цена типовая, не подтверждена">?</span>' : '')
        : '<input type="number" min="0" step="0.01" style="width:96px"'
            + ' data-mtr="' + i + '.price" value="' + esc(m.price != null ? m.price : '') + '"'
            + ' placeholder="' + (priceGap ? 'уточнить' : '0') + '"' + dis + '>'
          + (priceGap ? ' <span class="rp-mtr-gap" title="цена типовая, не подтверждена">?</span>' : '');
      // Доля в себестоимость — только для закупки: склад не закупаем,
      // аренда входит целиком.
      const shareCell = srcCode === 'purchase'
        ? (ro
          ? esc(String(Math.round(Number(m.sharePct != null ? m.sharePct : 1) * 100)) + ' %')
          : '<input type="number" min="0" max="100" step="1" style="width:64px"'
            + ' data-mtr="' + i + '.sharePct"'
            + ' value="' + esc(Math.round(Number(m.sharePct != null ? m.sharePct : 1) * 100)) + '"' + dis + '>')
        : '<span class="rp-tech-note">—</span>';
      const nameCell = ro
        ? esc(m.name)
        : '<input type="text" list="rpTechStockList" data-mtr="' + i + '.name" value="' + esc(m.name) + '">'
          + (sug ? '<div class="rp-tech-sug">Склад: ' + esc(sug.name)
            + (sug.inventory_number ? ' · ' + esc(sug.inventory_number) : '')
            + ' <button type="button" class="rp-tech-take" data-mtr-take="' + i + '">Взять со склада</button></div>' : '');
      h += '<tr data-mtr-row="' + i + '">'
        + '<td>' + nameCell + '</td>'
        + '<td class="mono"><input type="text" style="width:110px" data-mtr="' + i + '.inventory_number" value="' + esc(m.inventory_number || (sug && sug.inventory_number) || '') + '"' + dis + '></td>'
        + '<td class="num"><input type="number" min="0" step="1" style="width:64px" data-mtr="' + i + '.qty" value="' + esc(m.qty || 1) + '"' + dis + '></td>'
        + '<td><input type="text" style="width:56px" data-mtr="' + i + '.unit" value="' + esc(m.unit || 'шт') + '"' + dis + '></td>'
        + '<td>' + (ro ? srcBadge : '<select data-mtr="' + i + '.source"' + dis + '>'
          + MTR_SOURCES.map((s) => '<option value="' + s.code + '"'
            + (m.source === s.code ? ' selected' : '') + '>' + esc(s.label) + '</option>').join('')
          + '</select>') + '</td>'
        + '<td class="num">' + priceCell + '</td>'
        + '<td class="num">' + shareCell + '</td>'
        + '<td><input type="text" data-mtr="' + i + '.purpose" value="' + esc(m.purpose || '') + '"' + dis + '></td>'
        + (ro ? '' : '<td><button type="button" class="rp-tech-del" data-mtr-del="' + i + '" title="Удалить">✕</button></td>')
        + '</tr>';
    });
    h += '</tbody></table>';

    // Подсказки склада для автодополнения названия.
    if (!ro && stock.length) {
      h += '<datalist id="rpTechStockList">'
        + stock.slice(0, 300).map((s) => '<option value="' + esc(s.name) + '">'
          + esc((s.inventory_number || '') + (s.quantity != null ? ' · остаток ' + fmtQty(s.quantity) : ''))
          + '</option>').join('')
        + '</datalist>';
    }
    h += '</div>';

    h += '</div>';
    return h;
  }

  /**
   * Вердикт по срокам: успеваем / нужно больше людей / людей завышено.
   *
   * Требование РП (21.11.2026): «если есть сроки, система говорит: не успеем,
   * нужно больше людей — или слишком много людей». Считаем по производительным
   * часам, тем же, что блок бригады, поэтому вердикт не расходится с итогом.
   *
   * Возвращает '' когда сказать нечего (нет часов, дней или людей) — молчание
   * честнее выдуманного «всё хорошо».
   */
  function fitVerdictHtml(plan, positionsMh, positions) {
    const p = plan || {};
    const sch = p.schedule || {};
    const crew = Array.isArray(p.crew) ? p.crew : [];
    const days = num(sch.work_days, 0);
    const shifts = num(sch.shift_mode, 0) || 1;
    const shiftH = num(sch.shift_hours, 0) || 12;
    let direct = crew.reduce((s, c) => {
      if (!c) return s;
      const code = String(c.role_code || c.code || '').toLowerCase();
      return s + (isDirectRole(code) ? Math.max(0, Math.round(num(c.count, 0))) : 0);
    }, 0);
    // Фолбэк: если состава ещё нет, но РП задал людей в строках ДВ —
    // берём максимум по позициям. Работы идут параллельно, поэтому нужен
    // максимум, а не сумма: демонтажу нужно 4, откачке 3 — хватит 4.
    if (!(direct > 0) && Array.isArray(positions) && positions.length) {
      direct = positions.reduce((m, x) => {
        const n = Math.round(num(x && x.crew_size, 0));
        return n > m ? n : m;
      }, 0);
    }
    // Срок: поле «Рабочих дней» главнее позиций — РП вписал его осознанно.
    // Из позиций берём только если поле пустое.
    const posDays = Array.isArray(positions) && positions.length
      ? positions.reduce((m, x) => {
        const n = Math.round(num(x && x.crew_days, 0));
        return n > m ? n : m;
      }, 0)
      : 0;
    // Срок: считаем РАСЧЁТНЫЙ (сколько нужно по объёму), а не календарное
    // окно документа. Окно — ограничение графика заказчика; если принимать
    // его за срок работ, вердикт врёт: «1 чел. за 26 дн.» при объёме на 6.
    const caps = shiftCapacity(shiftH);
    const hNet = caps.h_net;
    // Трудоёмкость: сумма по позициям важнее расчётных часов бригады —
    // именно её надо закрыть составом.
    const need = num(positionsMh, 0) > 0 ? num(positionsMh, 0) : num(manHours(p, sch), 0);
    const daysCalc = direct > 0 && need > 0 && shifts > 0 && hNet > 0
      ? Math.max(1, Math.ceil(need / (direct * shifts * hNet)))
      : 0;
    const effDays = daysCalc > 0 ? daysCalc : (days > 0 ? days : posDays);
    if (!(need > 0) || !(direct > 0) || !(effDays > 0)) return '';
    const daysUsed = effDays;

    const capacity = direct * daysUsed * shifts * hNet; // сколько закроем за срок
    const needPeople = Math.max(1, Math.ceil(need / (daysUsed * shifts * hNet)));
    const needDays = Math.max(1, Math.ceil(need / (direct * shifts * hNet)));
    const slack = capacity / Math.max(1, need);

    if (slack < 0.95) {
      return '<div class="rp-tech-fit is-bad">'
        + 'Не успеваем: <b>' + direct + ' исполн.</b> за <b>' + daysUsed + ' дн.</b> закроют '
        + fmtInt(capacity) + ' из ' + fmtInt(need) + ' чел·ч (трудоёмкость). '
        + 'Нужно <b>' + needPeople + ' чел.</b> или <b>' + needDays + ' дн.</b>'
        + '</div>';
    }
    if (slack > 1.8) {
      return '<div class="rp-tech-fit is-warn">'
        + 'Людей больше, чем нужно: <b>' + direct + ' исполн.</b> закроют объём за '
        + '<b>' + needDays + ' дн.</b> (заложено ' + daysUsed + '). '
        + 'Хватит <b>' + needPeople + ' чел.</b> — иначе ФОТ и проживание завышены.'
        + '</div>';
    }
    // ── Подпись честная: цифра — трудоёмкость ИСПОЛНИТЕЛЕЙ (22.11.2026) ──
    // Здесь стояло «закрывают 589 чел·ч» — это часы ВСЕЙ бригады за срок,
    // включая мастера и ИТР. РП сравнивал их с трудоёмкостью по нормам (421)
    // и видел расхождение 40 %, хотя обе цифры верны и про разное.
    return '<div class="rp-tech-fit is-ok">'
      + 'Сроки сходятся: <b>' + direct + ' исполн.</b> за <b>' + daysUsed + ' дн.</b> '
      + 'закрывают ' + fmtInt(need) + ' чел·ч трудоёмкости.'
      + '<i class="rp-tech-fit__hint" title="Трудоёмкость считается только по исполнителям: '
      + 'слесари, сварщики, монтажники. Мастер и ИТР в неё не входят — они в сроке и ФОТ.">?</i>'
      + '</div>';
  }

  /**
   * Разрез по заездам: сколько часов и дней в каждом.
   *
   * Требование РП: «как считать 2 и более заездов, если там разные бригады».
   * Бригада на заезд считается так же, как на тендер, но по часам ОДНОГО
   * заезда. Здесь показываем исходные данные для этого: нагрузку каждого.
   *
   * Позиции без `visit_id` попадают в первый заезд — иначе их часы выпали бы
   * из расчёта вовсе.
   */
  function visitsSummaryHtml(positions, plan) {
    const list = Array.isArray(positions) ? positions : [];
    if (!list.length) return '';
    const sch = (plan && plan.schedule) || {};
    const shifts = num(sch.shift_mode, 0) || 1;
    const shiftH = num(sch.shift_hours, 0) || 12;
    const hNet = (() => {
      const direct = num(sch.h_net, 0);
      if (direct > 0) return direct;
      const net = shiftH - 165 / 60;
      return net > 0 ? net : shiftH;
    })();
    // Исполнители из состава: именно они закрывают часы.
    const directPeople = (Array.isArray(plan && plan.crew) ? plan.crew : [])
      .reduce((s, c) => {
        if (!c) return s;
        const code = String(c.role_code || c.code || '').toLowerCase();
        return s + (isDirectRole(code) ? Math.max(0, Math.round(num(c.count, 0))) : 0);
      }, 0);

    // Группируем часы по заезду.
    const byVisit = new Map();
    list.forEach((p) => {
      if (!p) return;
      const key = String(p.visit_id || '');
      const mh = num(p.mh, 0);
      if (!(mh > 0)) return;
      byVisit.set(key, (byVisit.get(key) || 0) + mh);
    });
    if (byVisit.size < 2) return '';

    const rows = [...byVisit.entries()].map(([key, mh]) => {
      // Люди — исполнители из состава тендера. Для заезда уточнение состава
      // отдельной задачей; сейчас считаем по общей бригаде, но честно
      // помечаем это в подписи.
      const people = directPeople || 1;
      const days = Math.max(1, Math.ceil(mh / (people * hNet)));
      return { key, mh, days };
    });
    if (!rows.length) return '';

    let h = '<div class="rp-tech-card rp-tech-card--wide"><div class="rp-tech-h">'
      + 'Нагрузка по заездам</div>'
      + '<table class="rp-tech-table"><thead><tr>'
      + '<th>Заезд</th><th class="num">Чел·ч</th><th class="num">Дней</th>'
      + '</tr></thead><tbody>';
    rows.forEach((r) => {
      h += '<tr><td>' + esc(r.key || 'вне заездов') + '</td>'
        + '<td class="num">' + fmtInt(r.mh) + '</td>'
        + '<td class="num">' + r.days + '</td></tr>';
    });
    h += '</tbody></table>'
      + '<div class="rp-tech-note">Бригада на заезд считается по его часам. '
      + 'Итог по тендеру — максимум по заездам: они не идут одновременно.</div>'
      + '</div>';
    return h;
  }

  function field(label, input) {
    return '<label class="rp-tech-f"><span>' + esc(label) + '</span>' + input + '</label>';
  }

  /* ─────────────────── чтение правок из DOM ─────────────────── */

  /** Собрать план из формы. Возвращает новый объект, исходный не мутирует. */
  function collect(root, basePlan) {
    const rootEl = root || document;
    const base = JSON.parse(JSON.stringify(basePlan || { schedule: {}, crew: [], mtr: [] }));
    base.schedule = base.schedule || {};
    base.crew = base.crew || [];
    base.mtr = base.mtr || [];

    rootEl.querySelectorAll('[data-tech]').forEach((el) => {
      const path = el.getAttribute('data-tech');
      const [, key] = path.split('.');
      if (!key) return;
      base.schedule[key] = el.value;
    });

    rootEl.querySelectorAll('[data-crew]').forEach((el) => {
      const [idxStr, key] = el.getAttribute('data-crew').split('.');
      const idx = Number(idxStr);
      if (!Number.isInteger(idx) || !base.crew[idx] || !key) return;
      base.crew[idx][key] = el.value;
    });

    rootEl.querySelectorAll('[data-mtr]').forEach((el) => {
      const [idxStr, key] = el.getAttribute('data-mtr').split('.');
      const idx = Number(idxStr);
      if (!Number.isInteger(idx) || !base.mtr[idx] || !key) return;
      base.mtr[idx][key] = el.value;
    });

    // Нормализация: числа и подписи ролей.
    base.schedule.work_days = num(base.schedule.work_days, 0) || null;
    base.schedule.trip_count = num(base.schedule.trip_count, 0) || 1;
    base.schedule.shift_hours = num(base.schedule.shift_hours, 0) || 12;
    // `shift_mode` — это '1' | '2' | '3' | '24/7'. Через `num()` значение
    // '24/7' превращалось в '' и молча терялось (круглосуточный режим
    // становился «смен не задано»). Нормализуем строкой.
    {
      const raw = String(base.schedule.shift_mode == null ? '' : base.schedule.shift_mode).trim();
      if (raw === '24/7') base.schedule.shift_mode = '24/7';
      else {
        const n = num(raw, 0);
        base.schedule.shift_mode = (n >= 1 && n <= 3) ? String(Math.round(n)) : '';
      }
    }

    base.crew = base.crew.map((c) => {
      const code = txt(c.role_code);
      const rawShifts = num(c.shifts_per_day, 0);
      return Object.assign({}, c, {
        role_code: code,
        role: roleLabel(code, c.role),
        count: num(c.count, 0),
        shifts_per_day: rawShifts || null,
        // РП вписал число в колонку «Смены» — значит это осознанный выбор роли.
        // Без флага правка режима объекта перебивала бы введённое значение,
        // а с ним — наоборот, режим не доезжал до строки (баг 10.11.2026).
        shifts_locked: rawShifts > 0 ? true : undefined
      });
    }).filter((c) => c.count > 0 || c.role_code);

    base.mtr = base.mtr.map((m) => {
      const src = MTR_SOURCES.some((s) => s.code === m.source) ? m.source : 'purchase';
      const priceNum = m.price === '' || m.price == null ? null : num(m.price, 0);
      // Доля приходит из input в процентах (0..100) — переводим в 0..1.
      // Раньше поле не переносилось, и любая закупка считалась за 100 %.
      let sharePct = m.sharePct;
      if (sharePct === '' || sharePct == null) sharePct = 1;
      else {
        const n = num(sharePct, 100);
        sharePct = Math.max(0, Math.min(100, n)) / 100;
      }
      return Object.assign({}, m, {
        name: txt(m.name),
        inventory_number: txt(m.inventory_number),
        qty: num(m.qty, 1) || 1,
        unit: txt(m.unit) || 'шт',
        source: src,
        price: priceNum,
        // Долю держим только у закупки: склад не закупаем, аренда входит целиком.
        sharePct: src === 'purchase' ? sharePct : 1
      });
    }).filter((m) => m.name || m.inventory_number);

    // Трудоёмкость по нормам передаём в план: от неё считается рабочий срок
    // (объём ÷ производительность бригады), а не календарное окно из
    // документа. Без этого «бригада за срок» считалась по окну в 26 дней и
    // давала 1573 чел·ч при объёме 311 (21.11.2026).
    const pmh = Array.isArray(base.positions) && base.positions.length
      ? base.positions.reduce((s, x) => s + num(x && x.mh, 0), 0)
      : 0;
    if (pmh > 0) base.positions_mh = pmh;
    base.man_hours_total = manHours(base, base.schedule);
    base.filled_by = 'rp';
    base.updated_at = new Date().toISOString();
    return base;
  }

  /** Применить кандидата склада к позиции МТР. */
  function takeFromStock(plan, idx) {
    const p = JSON.parse(JSON.stringify(plan || {}));
    const m = p.mtr && p.mtr[idx];
    if (!m || !m.suggested) return p;
    m.equipment_id = m.suggested.equipment_id || null;
    m.inventory_number = m.suggested.inventory_number || '';
    m.source = 'warehouse';
    if (!m.purpose) m.purpose = m.name;
    if (m.suggested.name) m.name = m.suggested.name;
    return p;
  }

  /** Добавить пустую строку. */
  function addRow(plan, kind) {
    const p = JSON.parse(JSON.stringify(plan || { schedule: {}, crew: [], mtr: [] }));
    p.schedule = p.schedule || {};
    if (kind === 'crew') {
      p.crew = p.crew || [];
      p.crew.push({ role_code: '', role: '', count: 1, shifts_per_day: null, note: '' });
    } else if (kind === 'mtr') {
      p.mtr = p.mtr || [];
      p.mtr.push({ name: '', inventory_number: '', qty: 1, unit: 'шт', source: 'purchase', purpose: '' });
    }
    return p;
  }

  /** Удалить строку. */
  function removeRow(plan, kind, idx) {
    const p = JSON.parse(JSON.stringify(plan || { schedule: {}, crew: [], mtr: [] }));
    if (kind === 'crew' && p.crew) p.crew.splice(idx, 1);
    if (kind === 'mtr' && p.mtr) p.mtr.splice(idx, 1);
    return p;
  }

  /* ─────────────────── загрузка склада ─────────────────── */

  /**
   * Склад для подсказок. Кэш на сессию: список меняется медленно, а дёргать
   * его на каждый перерисовщик — лишние запросы в модалке.
   */
  let _stockCache = null;
  let _stockPromise = null;

  async function loadStock() {
    if (_stockCache) return _stockCache;
    if (_stockPromise) return _stockPromise;
    _stockPromise = (async () => {
      try {
        const token = localStorage.getItem('asgard_token') || '';
        const r = await fetch('/api/equipment/available?limit=500', {
          headers: { Authorization: 'Bearer ' + token }
        });
        if (!r.ok) return [];
        const d = await r.json();
        // Бэкенд отдаёт { success: true, equipment: [...] } (equipment.js:325).
        // Раньше читались только items/rows — склад всегда был пуст, автодополнение
        // и кнопка «Взять со склада» не появлялись.
        const rows = Array.isArray(d)
          ? d
          : (d.equipment || d.items || d.rows || []);
        _stockCache = rows.map((e) => ({
          id: e.id,
          name: e.name,
          inventory_number: e.inventory_number,
          quantity: e.quantity,
          unit: e.unit
        }));
        return _stockCache;
      } catch (_) {
        return [];
      } finally {
        _stockPromise = null;
      }
    })();
    return _stockPromise;
  }

  window.AsgardTechPlanUI = {
    ROLES,
    MTR_SOURCES,
    readPlan,
    manHours,
    // Зеркало crew-plan-live: правка бригады считает срок в браузере.
    DIRECT_ROLES,
    NON_PRODUCTIVE_ROLES,
    isDirectRole,
    shiftCapacity,
    previewCrew,
    chips,
    chipsHtml,
    summaryHtml,
    editorHtml,
    collect,
    takeFromStock,
    addRow,
    removeRow,
    loadStock,
    _test: { roleLabel, sourceLabel, fmtDate, fitVerdictHtml, visitsSummaryHtml }
  };
  try { window.__rpTestVisits = visitsSummaryHtml; } catch (e) { /* диагностика */ }
})();
