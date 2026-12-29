/**
 * PM Duty routes — дежурства РП, очередь, отчёты, коллабораторы
 */
const path = require('path');
const fs = require('fs').promises;
const {
  getCurrentDuty,
  ensureReview,
  writeReviewLog,
  writeRegistryAudit,
  syncTenderStatus,
  applyRegistryStatus,
  buildRegistryExclusionClause
} = require('../services/tender-registry-helpers');
const { createNotification } = require('../services/notify');
const { notifyToOnReviewReady, notifyDirectorsOnReviewPending, notifyToOnDirectorPending, notifyOnDirectorDecision } = require('../services/rp-review-notify');
const { notifyOnThreadMessage } = require('../services/rp-review-thread-notify');
const { broadcast } = require('./sse');
const {
  resolveFinalOwner,
  ensureAnalysisOwner,
  transferOpenAnalysesToDuty,
  getMyDraft,
  listTeamDrafts,
  enrichDraft
} = require('../services/rp-review-drafts');
const { registerRpReviewCollabRoutes } = require('./rp-review-collab');

const PM_ROLES = ['ADMIN', 'PM', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const TO_DECISION_ROLES = ['ADMIN', 'TO', 'HEAD_TO'];
const DIRECTOR_DECISION_ROLES = ['ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const ASSIGN_ROLES = ['ADMIN', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];
const DEFAULT_DIRECTOR_THRESHOLD = 10_000_000;

async function getDirectorThreshold(db) {
  try {
    const r = await db.query(`SELECT value_json FROM settings WHERE key = 'director_tender_threshold_rub'`);
    const raw = r.rows[0]?.value_json;
    if (raw != null && raw !== '') {
      const v = typeof raw === 'number' ? raw : Number(String(raw).replace(/"/g, ''));
      if (Number.isFinite(v) && v > 0) return v;
    }
  } catch (_) { /* settings may be missing */ }
  return DEFAULT_DIRECTOR_THRESHOLD;
}

/**
 * Цена просчёта без НДС для сравнения с порогом директора.
 * Канон: `work_price` уже без НДС (см. src/services/work-price.js). Legacy-пары
 * (work_price с НДС + work_price_ex_vat = /1.22) распознаём и берём ex-vat.
 */
function computeWorkPriceExVat(workPrice, legacyExVat) {
  return require('../services/work-price').workPriceExVat({
    work_price: workPrice,
    work_price_ex_vat: legacyExVat
  });
}

function needsDirectorApproval(workPriceExVat, threshold) {
  return workPriceExVat != null && workPriceExVat >= threshold;
}

// Получатели адресного согласования: ровно 4 допустимых кода.
const APPROVAL_RECIPIENT_CODES = ['DIRECTOR_GEN', 'DIRECTOR_DEV', 'DIRECTOR_COMM', 'HEAD_TO'];

function normalizeApprovalRecipients(raw) {
  if (!Array.isArray(raw)) return null;
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const code = String(item || '').trim().toUpperCase();
    if (!APPROVAL_RECIPIENT_CODES.includes(code) || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out.length ? out : null;
}

function threadOpenDuringDirectorReview(directorReviewStatus) {
  return ['pending', 'approved'].includes(directorReviewStatus || '');
}

function parseReportJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

function reportMode(reportJson) {
  const rj = parseReportJson(reportJson);
  return rj.mode === 'analysis' ? 'analysis' : 'calc';
}

/** Анализ закрыт, просчёт ещё не начат (нет цены и файла сметы). */
function reviewNeedsCalc(row) {
  if (!row || !row.analysis_finalized_at || row.is_final) return false;
  const wp = Number(row.work_price);
  if (Number.isFinite(wp) && wp > 0) return false;
  if (row.estimate_file_id) return false;
  return true;
}

function attachNeedCalcFlags(row) {
  const needs = reviewNeedsCalc(row);
  return {
    ...row,
    needs_calc: needs,
    need_calc_label: needs ? 'Нужен просчёт' : null
  };
}

function buildAnalysisSnapshot(rj, decision, userId, userName) {
  const at = new Date().toISOString();
  return {
    decision: decision || rj.decision || 'submit',
    // ── Совет Мимира отдельно от решения РП (15.12.2026) ─────────────────
    // ДЕФЕКТ из чата Андросова: РП переключил «не подаём», а в карточке
    // осталось «подаём». Причина — эти значения жили в ОДНОМ поле
    // `decision_recommend`, и при закрытии анализа оно не обновлялось:
    // snapshot писал `decision`, а модалка читала `decision_recommend`,
    // который Мимир оставил как `go`.
    //
    // Теперь разведены явно:
    //   decision      — что решил РП (submit/reject/pending);
    //   mimir_recommend — что советовал Мимир (go/no_go/need_info);
    //   mimir_comment  — его текстовая рекомендация.
    // `decision_recommend`/`recommendation` оставлены для легаси-рендера и
    // старых snapshot'ов, но больше НЕ означают решение.
    decision_recommend: rj.decision_recommend || '',
    mimir_recommend: rj.decision_recommend || '',
    mimir_comment: rj.recommendation || '',
    feasibility: rj.feasibility || '',
    competition: rj.competition || '',
    price_range_min: rj.price_range_min ?? null,
    price_range_max: rj.price_range_max ?? null,
    summary: rj.summary || '',
    risks: rj.risks || '',
    recommendation: rj.recommendation || '',
    missing_info: Array.isArray(rj.missing_info) ? rj.missing_info : [],
    reject_preset: rj.reject_preset || '',
    reject_reason: rj.reject_reason || rj.reject_comment || '',
    points: rj.points || [],
    finalized_at: at,
    finalized_by_user_id: userId,
    finalized_by_name: userName || '',
    // Структурная смета Мимира (если считали на анализе) — просчёт фазы calc берёт ровно её,
    // а не дефолтный скелет. Живёт и в snapshot, и в report_json верхнего уровня.
    asgard_smeta: rj.asgard_smeta || null
  };
}

/**
 * Собирает структурную смету `asgard_v1` из плана просчёта.
 *
 * Зачем: при закрытии анализа в `report_json` попадал mode='calc', но без
 * `asgard_smeta` — модалка просчёта показывала «Смета не рассчитана»,
 * хотя позиции и сроки уже были. `asgard_smeta` собирался только в
 * mimir-apply, а этот путь идёт другим эндпоинтом.
 *
 * Что берём:
 *   • позиции плана (calc.positions) — название, объём, сутки, люди;
 *   • параметры расчёта из настроек (ставки, налоги, наценка);
 *   • часы = люди × смены × часы × сутки.
 *
 * Возвращает null, если позиций нет — пустую смету писать нельзя,
 * иначе модалка покажет выдуманные итоги.
 */
async function buildSmetaFromStage(db, tenderId, rj, request) {
  if (!tenderId) return null;

  const { rows } = await db.query(
    `SELECT stage_state FROM tkp_quick_sessions
      WHERE tender_id = $1 AND stage_state IS NOT NULL
      ORDER BY jsonb_array_length(COALESCE(stage_state->'positions', '[]'::jsonb)) DESC,
               id DESC
      LIMIT 1`, [tenderId]);
  // Заполненную сессию — вперёд (дефект 07.12.2026).
  // У тендера бывает несколько сессий: пустая «приём» и рабочая.
  // ORDER BY id DESC брал последнюю созданную, а не заполненную: смета
  // собиралась по пустому состоянию, и модалка показывала нули при живых
  // объёмах в другой сессии.
  const st = (rows[0] && rows[0].stage_state) || {};
  const calc = (st.calc && st.calc.positions) || [];
  const dvPositions = Array.isArray(st.positions) ? st.positions : [];
  // Работы из уже посчитанной сметы — фолбэк, когда плана просчёта нет.
  // Раньше здесь стоял `if (!calc.length) return null`, и фолбэк ниже был
  // недостижим: у тендеров без calc_plan (2157, 2158) смета не пересобиралась
  // вовсе, и объём работ снова не участвовал в деньгах (10.11.2026).
  const prevWorks = Array.isArray(rj && rj.asgard_smeta && rj.asgard_smeta.works)
    ? rj.asgard_smeta.works
    : [];
  const prevCrew = Array.isArray(rj && rj.asgard_smeta && rj.asgard_smeta.crew)
    ? rj.asgard_smeta.crew
    : [];
  const numS = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const canBuildFromWorks = !calc.length
    && prevWorks.some((w) => w && (numS(w.days) > 0 || numS(w.labor_hours) > 0));
  if (!calc.length && !canBuildFromWorks) return null;

  // Индекс позиций ДВ по id: из него берём наименование, объём, единицу и
  // источник объёма. Без него падал `byId is not defined` — исключение
  // глоталось catch в вызывающем коде, и смета из анализа не собиралась
  // вовсе (найдено верификатором 10.11.2026).
  const byId = new Map();
  dvPositions.forEach((p) => {
    if (!p) return;
    if (p.id != null) byId.set(String(p.id), p);
    if (p.position_id != null) byId.set(String(p.position_id), p);
  });

  const asgardSmeta = require('../services/asgard-smeta');

  // Параметры — из настроек компании, чтобы смета совпадала с ручным расчётом.
  let params = {};
  try {
    const workNorms = require('../services/work-norms');
    const globals = await workNorms.loadGlobals(db);
    params = workNorms.globalsToCalcSettings(globals.map) || {};
  } catch (_) { /* дефолты asgard-smeta подставятся сами */ }

  // ── Как строится смета ────────────────────────────────────────────────────
  // recalcAsgardSmeta НЕ принимает произвольные строки работ: он работает по
  // своему скелету (секции A–H) и заполняет его из crew/mtr/schedule + params.
  // Дефект 07.11: я передавал позиции как rows — смета разворачивала скелет
  // с дефолтными ставками, и итоги не имели отношения к тендеру.
  //
  // Правильный вход:
  //   crew     — состав бригады из плана (мастер, слесари, ИТР, наблюдающий);
  //   schedule — срок и число смен из плана;
  //   params   — ставки и налоги из настроек;
  //   rows     — оставляем пустым, чтобы asgard-smeta взял СВОЙ скелет.
  const planCrew = Array.isArray(st.calc && st.calc.crew) ? st.calc.crew : [];
  // Фолбэк 1: плана нет, но бригада собрана на АНАЛИЗЕ (18.11.2026).
  // Раньше просчёт без `calc.crew` не видел состава вообще и отказывался
  // считать (`return null` ниже), хотя РП уже расставил людей в ДВ.
  // Порядок главенства: план просчёта → состав анализа → прежняя смета.
  const analysisCrew = (st.crew && Array.isArray(st.crew.roles)) ? st.crew.roles : [];
  // ── Фолбэк 1.5: состав из КАРТОЧКИ (04.12.2026, #2231) ──────────────────
  // Здесь были только `st.crew.roles` (сессия Мимира) и `prevCrew` (прошлая
  // смета). Состава из карточки в списке не было вовсе — и бригада, которую
  // РП расставил руками в анализе (`report_json.analysis_crew.roles`), до
  // сметы не доезжала. На #2231 человек поставил 5 слесарей и 2 мастера, а
  // смета собралась по `prevCrew` из старой сметы: 4 слесаря и 1 мастер.
  // РП видел в просчёте не свои числа и справедливо считал, что всё слетело.
  const reportCrew = (rj && rj.analysis_crew && Array.isArray(rj.analysis_crew.roles))
    ? rj.analysis_crew.roles : [];
  // Фолбэк 2: плана нет, но бригада уже есть в прошлой смете — берём её,
  // иначе смета не соберётся (без бригады движок отказывается).
  const crewSource = planCrew.length ? planCrew
    : (analysisCrew.length ? analysisCrew
      : (reportCrew.length ? reportCrew : prevCrew));
  const workDays = Number((st.calc && st.calc.work_days) || 0)
    // Срок из анализа: ровно то, что РП видел в карточке при правке бригады.
    || Number(st.crew && st.crew.work_days)
    // Срок из карточки: задал 9 дней — смета обязана взять 9, не выводить заново.
    || Number(rj && rj.analysis_crew && rj.analysis_crew.work_days)
    || null;
  const crews = Number((st.calc && st.calc.crews) || 0) || 1;

  // Переводим состав плана в роли сметы.
  // ВАЖНО: asgard-smeta читает поле `role` (ЧЕЛОВЕЧЕСКОЕ название), а `code`
  // должен быть из фиксированного списка CREW_ROLES — иначе строка бригады
  // отбрасывается и смета считает по пустому составу, давая одну и ту же
  // сумму 2 818 085 ₽ у всех тендеров (ровно тот дефект, что был раньше).
  const CREW_LABEL = {
    itr: 'ИТР (РП)',
    master: 'Мастер / бригадир',
    worker: 'Слесарь',
    welder: 'Сварщик (НАКС)',
    insulator: 'Изолировщик',
    assembler: 'Монтажник',
    driver: 'Водитель',
    observer: 'Наблюдающий',
    safety: 'Специалист ОТ / высота',
    chemist: 'Химик',
    pto: 'ПТО / приёмка'
  };
  const crew = [];
  for (const c of crewSource) {
    const code = String(c.role_code || c.code || '').toLowerCase();
    if (!CREW_LABEL[code]) continue;
    const cnt = Number(c.count) || 0;
    if (!(cnt > 0)) continue;
    // ИТР и специалист ОТ работают ОДНУ смену в сутки, сколько бы смен ни было
    // на объекте. Без явного замка режим объекта (2–3 смены) множил их тоже:
    // ИТР задваивался, +179 025 ₽ себестоимости за 10 суток (верификатор
    // 10.11.2026). Остальные роли смены НЕ прибиваем — иначе правка
    // «Смен в сутки» в просчёте перестаёт влиять на строки бригады.
    const ITR_LIKE = code === 'itr' || code === 'safety';
    crew.push({
      code,
      role: CREW_LABEL[code],
      count: cnt,
      shifts_per_day: ITR_LIKE ? 1 : null,
      shifts_locked: ITR_LIKE ? true : undefined
      // ── Часы смены НЕ передаём (дефект 15.11.2026, тендер 2164) ─────────
      // Здесь стояло `hours_per_shift: 12`, и это перебивало h_net в
      // движке: он умножает часы роли на `c.hours_per_shift`, если оно
      // задано. Итог: 8 541 смены × 12 ч = 102 492 чел·ч, тогда как
      // заказчик дал 84 260 — расхождение 22 %, ФОТ завышен на 6 %.
      //
      // Правильно: производительных часов в смене 9.25 (12 ч минус 165 мин
      // потерь), и движок считает их сам из h_net. Поэтому поле не задаём —
      // пусть возьмёт hoursPerShift.
    });
  }

  // Без состава бригады смета не считается: движок развернёт скелет с
  // дефолтными ставками и выдаст выдуманный ФОТ 710 000 ₽. РП должен задать
  // состав, иначе цифры в карточке — не про этот тендер.
  // (Правило движка не меняем: он используют и ручной расчёт, где дефолты
  // допустимы. Отказ делаем здесь, на входе из анализа.)
  if (!crew.length) return null;

  // ── Параметры: срок и смены ───────────────────────────────────────────────
  // КЛЮЧЕВОЕ: applyTechPlanRows считает чел·смены как
  //   count × смены × p.work_days
  // то есть срок берётся из ПАРАМЕТРОВ (p.work_days), а не из schedule.
  // Дефект 07.11: срок передавался в schedule.duration_days и
  // meta.work_duration_days, поэтому 5 и 20 суток давали ОДНУ цену —
  // стоимость не зависела от длительности работ.
  // workDays объявлен выше (там же, где planCrew) — не дублируем.
  //
  // ВАЖНО: если план дал срок, пишем его. Если плана нет, а работы есть —
  // НЕ трогаем params.work_days: срок выведет движок из works
  // (deriveWorkDaysFromWorks) и запишет туда же. Иначе число из старой
  // сметы перебивало бы объём работ — ровно тот дефект, что чиним.
  if (workDays) params.work_days = Math.max(1, Math.round(workDays));
  if (!params.shifts_per_day) params.shifts_per_day = 2;
  if (!params.shift_hours) params.shift_hours = 12;
  // ── Часы работ из плана — в params (дефект 16.11.2026, 2164) ──────────
  // Смета считает человеко-часы как `состав × work_days × смены × h_net`.
  // На 2164 это дало 50 570 при плане 84 710 — занижение на 40 %, потому что
  // 36 человек в бригаде не работают все 77 дней каждым составом: на позициях
  // разные звенья. План уже знает точную сумму (man_hours = Σ mh из норм),
  // и смета умеет её принять через `params.man_hours` — но pm-duty её не
  // передавал, и поле оставалось пустым.
  //
  // Не через `works`: та попытка удвоила ФОТ (applyWorksRows добавляет строки
  // в ту же секцию A, что и состав) — 3.4 млрд вместо 84 млн.
  const planManHours = Number(st.calc && st.calc.man_hours) || 0;
  if (planManHours > 0) params.man_hours = planManHours;

  // ── Аппараты, зоны и обвязка — в params (дефект 18.11.2026, тендер 1350) ─
  // `loss_person_shifts` считает переходы между аппаратами, оформление
  // нарядов-допусков и стоимость обвязки ИМЕННО от этих чисел. В обоих
  // расчётах 1350 стояло `apparatus_count: 0, zone_count: 0,
  // hookup_count: 0` — значит переходы, наряды и обвязка были бесплатны.
  //
  // Числа берём из ДВ: `objects[].qty`, поле `apparatus_count` позиции
  // (парсер кладёт туда 20 аппаратов из ячейки «20\n1342,25»), а для химии
  // обвязка считается по всем аппаратам. Ручная правка РП главнее — если
  // он выставил число в просчёте, `deriveCalcParams` его не перебьёт.
  try {
    const stageSvc = require('../services/mimir-tender-stages');
    if (typeof stageSvc.deriveCalcParams === 'function') {
      const auto = stageSvc.deriveCalcParams(
        Array.isArray(st.positions) ? st.positions : [],
        params
      );
      if (auto.apparatus_count > 0) params.apparatus_count = auto.apparatus_count;
      if (auto.zone_count > 0) params.zone_count = auto.zone_count;
      if (auto.hookup_count > 0) params.hookup_count = auto.hookup_count;
      if (auto.permit_count > 0) params.permit_count = auto.permit_count;
      request?.log?.info?.(
        `[pm-duty] params из ДВ: аппаратов ${params.apparatus_count || 0}, `
        + `зон ${params.zone_count || 0}, обвязка ${params.hookup_count || 0}`
      );
    }
  } catch (e) {
    request?.log?.warn?.({ err: e.message }, 'параметры аппаратов не собраны');
  }

  // ── Заезды: сколько раз бригада едет на объект ───────────────────────────
  // График заездов собирается на АНАЛИЗЕ (visit_plan) и живёт в report_json
  // и в состоянии сессии. Именно он говорит, один это непрерывный заезд или
  // 2–10 выездов. От trip_count зависят дорога, проживание, пайковые и
  // мобилизация — asgard-smeta умножает их на число выездов.
  //
  // Приоритет: правка РП в просчёте (params.trip_count) → visit_plan →
  // план просчёта → 1. Молча подставлять 1 нельзя: на тендер с 4 выездами
  // это занижает дорогу и проживание вчетверо.
  const reportVisitPlan = (rj && rj.visit_plan) || null;
  const stateVisitPlan = (st && st.visit_plan) || null;
  const visitPlan = reportVisitPlan || stateVisitPlan || null;
  const planTrips = Number(st.calc && st.calc.trip_count) || 0;
  // Число выездов из графика. Заявленное `trip_count` — решение про деньги,
  // число строк — разметка. Если строк меньше, ехать всё равно столько раз,
  // сколько заявлено (FAIL-B, 02.12.2026: закрытие анализа брало 3 строки
  // вместо 5 выездов — дорога 720 000 → 432 000, −288 000 ₽).
  //
  // Обратный случай (строк больше, чем заявлено) по-прежнему берём по строкам:
  // это не занижение, заезды видны в графике и дорога за них нужна.
  const planVisitsCount = Array.isArray(visitPlan && visitPlan.visits) ? visitPlan.visits.length : 0;
  const declaredTrips = Number(visitPlan && visitPlan.trip_count) || 0;
  const visitTrips = Math.max(planVisitsCount, declaredTrips);
  const currentTrips = Number(params.trip_count) || 0;
  // Ручная правка РП в модалке просчёта главнее автоматики: если в параметрах
  // уже стоит число, отличное от автоматического, — оставляем его.
  const tripCount = currentTrips > 0 && (!visitTrips || currentTrips !== visitTrips)
    ? currentTrips
    : (visitTrips || planTrips || currentTrips || 1);
  params.trip_count = Math.max(1, Math.round(tripCount));
  if (visitPlan && visitPlan.unconfirmed) {
    // Режим не подтверждён — не выдумываем, но помечаем смету, чтобы РП видел.
    params.visit_mode_unconfirmed = true;
  }

  // ── Ожидание на объекте ───────────────────────────────────────────────────
  // Если разрыв между работами внутри заезда ≤ 25 дней, бригада не уезжает
  // домой, и дни простоя оплачиваются (правило 12.11.2026, 3000 ₽/чел·день).
  //
  // Берём из графика: каждый заезд знает свой простой (календарь минус
  // работа). В смете ожидание задаётся НА ВЫЕЗД, поэтому делим сумму простоя
  // на число выездов — смета умножит обратно на trip_count.
  //
  // Ручная правка РП главнее: если он выставил wait_days_per_trip сам,
  // автоматику не перезаписываем.
  const waitAuto = (() => {
    const visits = Array.isArray(visitPlan && visitPlan.visits) ? visitPlan.visits : [];
    if (!visits.length) return 0;
    const total = visits.reduce((s, v) => s + (Number(v.wait_days) || 0), 0);
    if (!(total > 0)) return 0;
    return Math.round((total / Math.max(1, params.trip_count)) * 10) / 10;
  })();
  const waitManual = Number(params.wait_days_per_trip) || 0;
  params.wait_days_per_trip = waitManual > 0 ? waitManual : waitAuto;
  if (!(params.rate_wait > 0)) params.rate_wait = 3000;

  // ── МТР: материалы и оборудование ────────────────────────────────────────
  // Было жёстко `mtr: []` — и в смету, и через неё в tech_json уезжал пустой
  // перечень, хотя модель анализа уже вернула `mtr_suggestions`. Из-за этого
  // на проде у ВСЕХ 10 закрытых просчётов `tech_json.mtr = 0`, и ТО видел
  // «Перечень не заполнен» на каждом тендере.
  //
  // Приоритет: план просчёта → ведомость МТР сессии → предложения анализа
  // (и в состоянии сессии, и в отчёте — модель кладёт их в mtr_suggestions).
  const mtr = (() => {
    const fromPlan = Array.isArray(st.calc && st.calc.mtr) ? st.calc.mtr : [];
    if (fromPlan.length) return fromPlan;
    const fromState = Array.isArray(st.mtr) ? st.mtr : [];
    if (fromState.length) return fromState;
    const fromSuggest = Array.isArray(st.mtr_suggestions) ? st.mtr_suggestions : [];
    if (fromSuggest.length) return fromSuggest;
    const fromReport = Array.isArray(rj.mtr) ? rj.mtr
      : (Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions : []);
    return fromReport;
  })();

  const meta = {
    template: 'asgard_v1',
    // rows не задаём: asgard-smeta возьмёт свой скелет и заполнит его
    // ценами из params + техпланом (crew) — это канон, а не самодельные строки.
    params,
    crew,
    mtr,
    // ── Срок задан РП в карточке — смета его не пересчитывает ─────────────
    // Если состав и срок пришли из карточки анализа (РП расставил людей и
    // указал 9 дней), смета не имеет права выводить срок из человеко-часов.
    // Без этого флага deriveWorkDaysFromWorks переписала 9 дней на 6
    // (600 чел·ч / (4 чел × 20,25 ч)) — в просчёте стоял срок, которого
    // человек не задавал (#2231, 04.12.2026).
    calc_formula_version: (Number(workDays) > 0 && crew.length > 0) ? 2 : 1,
    // Разрез по заездам: сколько человек реально едет в каждый.
    // Без него смета считает дорогу и проживание как `crew × trips` — то есть
    // на маленький заезд «едет» вся бригада, и логистика раздувается кратно
    // (дефект 12.11.2026). Смета берёт отсюда `people` и `work_days`.
    //
    // ── Разрез обязан покрывать ЗАЯВЛЕННОЕ число выездов (02.12.2026) ────
    // Когда `visits_work` непустой, движок считает дорогу/проживание по
    // строкам разреза, а `params.trip_count` в эти формулы не входит. На
    // «5 выездов, 3 строки» дорога считалась за 3 (FAIL 3 верификатора:
    // 60 чел·дн. при любом trip_count, недобор до 120).
    //
    // Дополняем разрез до `params.trip_count`: недостающие выезды получают
    // те же люди и сутки, что средний заезд. Это не выдумка работы — работа
    // одна, вопрос лишь в том, сколько раз бригада едет, и это число задал
    // человек.
    visits_work: (() => {
      const padToTrips = (list) => {
        const src = Array.isArray(list) ? list.filter((v) => v && typeof v === 'object') : [];
        const want = Math.max(1, Math.round(Number(params.trip_count) || 1));
        if (!src.length || src.length >= want) return src;
        const withPeople = src.filter((v) => Number(v.people) > 0);
        const withDays = src.filter((v) => Number(v.work_days) > 0);
        const avgPeople = withPeople.length
          ? Math.max(1, Math.round(withPeople.reduce((s, v) => s + Number(v.people), 0) / withPeople.length))
          : 0;
        const avgDays = withDays.length
          ? Math.round((withDays.reduce((s, v) => s + Number(v.work_days), 0) / withDays.length) * 10) / 10
          : 0;
        const out = src.slice();
        while (out.length < want) {
          const k = out.length + 1;
          out.push({
            id: 'v' + k,
            label: 'Заезд ' + k,
            people: avgPeople || null,
            work_days: avgDays || 0,
            crew: null,
            crew_source: null,
            padded: true
          });
        }
        return out;
      };
      const fromPlan = Array.isArray(st.calc && st.calc.visits_work)
        ? st.calc.visits_work : [];
      if (fromPlan.length) return padToTrips(fromPlan);
      const fromReport = Array.isArray(rj && rj.calc_plan && rj.calc_plan.visits_work)
        ? rj.calc_plan.visits_work : [];
      if (fromReport.length) return padToTrips(fromReport);
      // ── Бригада по заездам без прогона плана (01.12.2026) ─────────────
      // РП расставил состав на каждый выезд в карточке анализа, а план после
      // этого не пересчитывали. Раньше смета видела только общую бригаду и
      // «везла» всех в каждый заезд, а ФОТ считала одной бригадой за весь
      // срок — ручная правка до денег не доезжала.
      // Собираем минимальный разрез из того, что уже есть: окна заездов из
      // `visit_plan`, состав — из `analysis_crew.visits[]`.
      const manual = (rj && rj.analysis_crew && Array.isArray(rj.analysis_crew.visits))
        ? rj.analysis_crew.visits : [];
      const planVisits = (visitPlan && Array.isArray(visitPlan.visits))
        ? visitPlan.visits : [];
      if (!manual.length || !planVisits.length) return [];
      // ── Даты-цитаты снимаем и здесь (02.12.2026) ───────────────────────
      // Чистка жила только в браузере: карточка писала «даты сняты», а этот
      // путь брал исходные 2021/2022 и считал заезд 31 сутки вместо 10
      // (ФОТ 2 180 000 против 1 157 000 — шестой верификатор воспроизвёл).
      // Одно правило на экран и на деньги: `visit-dates.sanitizeVisitDates`.
      const visitDates = require('../services/visit-dates');
      const san = visitDates.sanitizeVisitDates(rj);
      if (san.dropped > 0) {
        request?.log?.info?.(`[pm-duty] снято дат-цитат: ${san.dropped} (${san.spans.slice(0, 3).join('; ')})`);
      }
      // Сутки заезда считает та же функция, что и везде.
      const dayCount = (vOrStart, maybeEnd) => {
        if (vOrStart && typeof vOrStart === 'object') return visitDates.visitDayCount(vOrStart);
        return visitDates.visitDayCount({ period_start: vOrStart, period_end: maybeEnd });
      };
      const out = [];
      planVisits.forEach((v, i) => {
        if (!v) return;
        const vid = v.id != null ? String(v.id) : null;
        const lbl = String(v.label || '').trim();
        const hit = manual.find((m) => m && (vid && String(m.id) === vid
          || (lbl && String(m.label || '').trim() === lbl)));
        const roles = (hit && Array.isArray(hit.roles)) ? hit.roles : [];
        if (!roles.length) return;
        const crew = roles.map((r) => ({
          role_code: String((r && (r.role_code || r.code)) || '').toLowerCase(),
          count: Math.max(0, Math.round(Number(r && r.count) || 0)),
          shifts_per_day: Number(r && r.shifts_per_day) > 0 ? Number(r.shifts_per_day) : null
        })).filter((c) => c.role_code && c.count > 0);
        if (!crew.length) return;
        const producers = crew
          .filter((c) => !['itr', 'safety', 'pto'].includes(c.role_code))
          .reduce((s, c) => s + c.count, 0);
        const daysIn = dayCount(v.period_start, v.period_end);
        out.push({
          id: vid || String(v.id || ('v' + (i + 1))),
          label: lbl || ('Заезд ' + (i + 1)),
          people: producers > 0 ? producers : crew.reduce((s, c) => s + c.count, 0),
          work_days: daysIn > 0 ? daysIn : (Number(v.work_days) > 0 ? Number(v.work_days) : 0),
          crew,
          crew_source: 'rp'
        });
      });
      return padToTrips(out);
    })(),
    // Перечень работ из ведомости: он задаёт объём, из которого выведен срок.
    // Без него смета не отличала тендер на 6 позиций от тендера на 600.
    works: (() => {
      // Канонический источник — позиции плана просчёта (calc.positions).
      // Но у части тендеров плана нет вовсе, а объёмы уже лежат в
      // `report_json.asgard_smeta.works` (так собрал Мимир на анализе).
      // Раньше такие тендеры после пересчёта теряли работы полностью:
      // смета оставалась «от бригады» и объём снова не участвовал.
      if (calc.length) {
        return calc.map((c) => {
          const dv = byId.get(String(c.position_id)) || {};
          return {
            id: c.id || c.position_id || null,
            name: c.name || dv.name || 'Работа',
            unit: dv.unit || null,
            volume: Number(dv.volume) || null,
            people: Number(c.people) || null,
            days: Number(c.days) || null,
            labor_hours: Number(dv.labor_hours) || null,
            norm_code: (dv.norm && dv.norm.code) || null,
            volume_source: dv.volume_source || null,
            approved: !!c.approved
          };
        });
      }
      const prev = Array.isArray(rj.asgard_smeta && rj.asgard_smeta.works)
        ? rj.asgard_smeta.works
        : [];
      return prev.map((w, i) => ({
        id: w.id || ('w' + (i + 1)),
        name: w.name || 'Работа',
        unit: w.unit || null,
        volume: w.volume != null ? Number(w.volume) : null,
        people: w.people != null ? Number(w.people) : null,
        days: w.days != null ? Number(w.days) : null,
        labor_hours: w.labor_hours != null ? Number(w.labor_hours) : null,
        norm_code: w.norm_code || null,
        volume_source: w.volume_source || null,
        approved: !!w.approved
      }));
    })(),
    schedule: {
      duration_days: workDays,
      crews: Number((st.calc && st.calc.crews) || 0) || 1,
      shifts_per_day: params.shifts_per_day,
      shift_hours: params.shift_hours,
      // Число выездов и сами заезды — чтобы смета показывала разбивку,
      // а не только итог. trips[] из visit_plan: даты и дни каждого заезда.
      trip_count: params.trip_count,
      trips: (Array.isArray(visitPlan && visitPlan.visits) ? visitPlan.visits : [])
        .map((v) => ({
          from: v.period_start || null,
          to: v.period_end || null,
          days: Number(v.work_days) || 0,
          label: v.label || null
        }))
        .filter((t) => t.days > 0 || t.from || t.to)
    },
    meta: {
      work_duration_days: workDays,
      crews
    },
    filled_by: 'mimir_analysis',
    updated_at: new Date().toISOString()
  };

  try {
    const sm = asgardSmeta.recalcAsgardSmeta(meta);
    // Если есть план просчёта — склеиваем с ДВ. Если плана нет — НЕ затираем
    // works пустым calc.map([]): иначе объём из meta.works (срок/деньги) пропадает.
    if (sm && calc.length) {
      sm.works = calc.map((c) => {
        const dv = byId.get(String(c.position_id)) || {};
        return {
          name: String(c.name || dv.name || 'Работа').slice(0, 200),
          volume: Number(dv.volume) || null,
          unit: dv.unit || null,
          people: Number(c.people) || null,
          days: Number(c.days) || null,
          volume_source: dv.volume_source || null,
          norm_code: (dv.norm && dv.norm.code) || null
        };
      });
    }
    return sm;
  } catch (_) {
    return null;
  }
}

function enrichReviewRow(review, userMap) {
  if (!review) return review;
  const rj = parseReportJson(review.report_json);
  const out = { ...review };
  if (review.started_by_user_id && userMap) {
    out.started_by_name = userMap[review.started_by_user_id] || out.started_by_name;
  }
  if (review.analysis_finalized_by_user_id && userMap) {
    out.analysis_finalized_by_name = userMap[review.analysis_finalized_by_user_id];
  }
  if (review.finalized_by_user_id && userMap) {
    out.finalized_by_name = userMap[review.finalized_by_user_id];
  }
  out.analysis_snapshot = rj.analysis_snapshot || null;
  return out;
}

function fmtRuDate(v) {
  if (!v) return '—';
  const s = String(v).slice(0, 10);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? `${m[3]}.${m[2]}.${m[1]}` : s;
}

async function isDutyPm(db, userId) {
  const duty = await getCurrentDuty(db);
  return !!(duty && Number(duty.pm_user_id) === Number(userId));
}

async function isCollaborator(db, tenderId, userId) {
  const r = await db.query(`
    SELECT 1 FROM tender_rp_review_collaborators c
    JOIN tender_rp_reviews r ON r.id = c.review_id
    WHERE c.tender_id = $1 AND c.pm_user_id = $2 AND c.revoked_at IS NULL
  `, [tenderId, userId]);
  return r.rows.length > 0;
}

/** Участник ревью: owner / starter / calculator / collab / писал в лог. */
async function isReviewParticipant(db, tenderId, userId) {
  const r = await db.query(`
    SELECT 1
    FROM tender_rp_reviews rev
    JOIN tenders t ON t.id = rev.tender_id
    WHERE rev.tender_id = $1
      AND (
        rev.analysis_owner_user_id = $2
        OR rev.started_by_user_id = $2
        OR rev.calculator_user_id = $2
        OR t.calculator_user_id = $2
        OR EXISTS (
          SELECT 1 FROM tender_rp_review_collaborators c
          WHERE c.review_id = rev.id AND c.pm_user_id = $2 AND c.revoked_at IS NULL
        )
        OR EXISTS (
          SELECT 1 FROM tender_rp_review_log l
          WHERE l.review_id = rev.id AND l.actor_user_id = $2
        )
      )
    LIMIT 1
  `, [tenderId, userId]);
  return r.rows.length > 0;
}

/** SQL: пользователь участвовал в ревью (rev + t уже в FROM). $param — userId. */
function participatedSql(param = '$1') {
  return `(
    rev.analysis_owner_user_id = ${param}
    OR rev.started_by_user_id = ${param}
    OR rev.calculator_user_id = ${param}
    OR t.calculator_user_id = ${param}
    OR EXISTS (
      SELECT 1 FROM tender_rp_review_collaborators c
      WHERE c.review_id = rev.id AND c.pm_user_id = ${param} AND c.revoked_at IS NULL
    )
    OR EXISTS (
      SELECT 1 FROM tender_rp_review_log l
      WHERE l.review_id = rev.id AND l.actor_user_id = ${param}
    )
  )`;
}

/**
 * Доступ к загрузке финальных файлов (смета/отчёт/ТКП).
 * Пока анализ открыт — дежурный + участник; после — хозяин фазы / calc.
 */
function assertFinalFileUploadAccess({
  review, isDuty, isParticipant, collab, isCalc, isWide, isFinalOwner, calcOwnerless
}) {
  if (review.is_final) {
    return { ok: false, code: 409, body: { error: 'Отчёт уже закрыт' } };
  }
  const analysisOpen = !review.analysis_finalized_at;
  if (analysisOpen) {
    if (isDuty || isParticipant || collab || isCalc || isWide) {
      return { ok: true };
    }
    return { ok: false, code: 403, body: { error: 'Нет доступа к загрузке файла' } };
  }
  // Фаза calc без владельца (осиротевший просчёт): файл грузит текущий дежурный РП,
  // он же становится владельцем — иначе карточку некому доработать.
  if (calcOwnerless && isDuty) {
    return { ok: true };
  }
  if (!isFinalOwner) {
    return {
      ok: false,
      code: 403,
      body: {
        error: 'Файлы финала может грузить только хозяин фазы. Используйте загрузку в личный черновик.',
        use_my_draft: true
      }
    };
  }
  if (!isDuty && !collab && !isCalc && !isWide) {
    return { ok: false, code: 403, body: { error: 'Нет доступа к загрузке файла' } };
  }
  return { ok: true };
}

/** ТО ведёт карточку сам («Считаю сам»): `calculator_kind='to'` и владелец — этот же ТО.
 *  Такую карточку НЕ перехватывает ни дежурный РП, ни закрытие анализа. */
function isToSelfCalculator(tenderRow, userId, userRole) {
  return !!tenderRow
    && tenderRow.calculator_kind === 'to'
    && Number(tenderRow.calculator_user_id) === Number(userId)
    && ['TO', 'HEAD_TO'].includes(userRole);
}

/** РП/дежурный при работе с отчётом становится считающим (кроме ТО «считаю сам»).
 *  Просчёт всегда закрепляется за ДЕЖУРНЫМ РП, а не за тем, кто открыл форму. */
async function syncCalculatorActor(db, tenderId, userId, userRole, tenderRow, { isDuty }) {
  if (!tenderRow) return;
  const isPmActor = isDuty || ['PM', 'HEAD_PM', 'ADMIN'].includes(userRole);
  if (!isPmActor || isToSelfCalculator(tenderRow, userId, userRole)) return;
  // Дежурный РП — владелец просчёта; если дежурный не назначен, остаётся актор.
  const duty = await getCurrentDuty(db);
  const ownerId = (duty && duty.pm_user_id) ? Number(duty.pm_user_id) : userId;
  await db.query(`
    UPDATE tenders SET calculator_user_id = $1, calculator_kind = 'pm', updated_at = NOW() WHERE id = $2
  `, [ownerId, tenderId]);
  await db.query(`
    UPDATE tender_rp_reviews SET calculator_user_id = $1, updated_at = NOW() WHERE tender_id = $2
  `, [ownerId, tenderId]);
}

/** Реестровые статусы, в которых просчёт ещё «живой» и его можно взять дежурному. */
const CALC_OWNER_ACTIVE_STATUSES = ['рассмотрение', 'готовим'];

/**
 * D-177: терминальные реестровые статусы — карточка уже не рабочая задача фазы просчёта.
 * Исключаются из вкладок дежурного (analysis / calc / mine) и из бейджей вкладок.
 * `отмена`/`проиграли` были и раньше; `подались`/`выиграли` висели у дежурного как
 * «взять дежурному» вплоть до сроков июня (D-177).
 */
const TERMINAL_REGISTRY_STATUSES = ['отмена', 'проиграли', 'подались', 'выиграли'];

/** SQL-фрагмент: карточка в рабочем статусе (не терминальная). */
function notTerminalStatusesSql(alias = 't') {
  const list = TERMINAL_REGISTRY_STATUSES.map((s) => `'${s}'`).join(', ');
  return `AND COALESCE(${alias}.registry_status, 'рассмотрение') NOT IN (${list})`;
}

/**
 * Self-heal «осиротевшего» просчёта.
 *
 * Анализ закрыт («подаём»), но владелец просчёта не проставлен: так бывает у карточек,
 * закрытых ДО выкатки автопривязки к дежурному (13.09), и при ручном `UPDATE` из старых
 * closing-скриптов. Ручной выбор РП для фазы calc отключён (tenders-registry.js:
 * `assign-calculator` принимает только kind==='to'), поэтому карточка недоступна вообще
 * никому: она не попадает во вкладку «Просчёты» и PUT отбивается 403.
 *
 * Лечим на чтении/записи: если актор — текущий дежурный РП, владельца нет, анализ закрыт
 * и реестр активен → закрепляем просчёт за дежурным. Идемпотентно.
 *
 * `updated_at` отчёта НЕ трогаем: он служит optimistic-lock токеном, и его бамп ломал бы
 * сохранение с `expected_updated_at` у уже открытой формы.
 */
async function ensureCalcOwner(db, { review, tender, duty, actorUserId, log } = {}) {
  if (!review || !duty || !actorUserId) return review;
  if (Number(duty.pm_user_id) !== Number(actorUserId)) return review;
  if (!review.analysis_finalized_at) return review;
  if (review.is_final === true) return review;
  const currentOwner = (tender && tender.calculator_user_id) || review.calculator_user_id || null;
  if (currentOwner) return review;
  const status = String((tender && tender.registry_status) || '');
  if (!CALC_OWNER_ACTIVE_STATUSES.includes(status)) return review;

  await db.query(`
    UPDATE tenders SET calculator_user_id = $1, calculator_kind = 'pm', updated_at = NOW()
    WHERE id = $2
  `, [actorUserId, review.tender_id]);
  await db.query(`
    UPDATE tender_rp_reviews SET calculator_user_id = $1
    WHERE id = $2
  `, [actorUserId, review.id]);
  try {
    await writeReviewLog(db, {
      reviewId: review.id, tenderId: review.tender_id, actorUserId,
      action: 'calc_owner_auto_bind',
      payload: { owner_user_id: actorUserId, reason: 'orphan_calc_phase' }
    });
  } catch (_) { /* log не критичен */ }

  // Локальные копии — чтобы resolveFinalOwner/isCalc в текущем запросе увидели владельца
  review.calculator_user_id = actorUserId;
  if (tender) tender.calculator_user_id = actorUserId;
  if (log && typeof log.info === 'function') {
    log.info({ tenderId: review.tender_id, actorUserId }, 'calc_owner_auto_bind');
  }
  return review;
}

async function canAccessReviewThread(db, tenderId, user) {
  const userId = user.id;
  const role = user.role || '';
  // Чат отчёта: все ТО и все РП видят и отвечают (подмена при болезни и т.п.).
  // Письмо на почту — только создателю тендера (см. rp-review-thread-notify).
  if (['ADMIN', 'TO', 'HEAD_TO', 'PM', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(role)) {
    return true;
  }
  const tRes = await db.query(
    'SELECT created_by, calculator_user_id FROM tenders WHERE id = $1 AND deleted_at IS NULL',
    [tenderId]
  );
  if (!tRes.rows[0]) return false;
  const tender = tRes.rows[0];
  if (Number(tender.created_by) === userId) return true;
  if (Number(tender.calculator_user_id) === userId) return true;
  if (await isCollaborator(db, tenderId, userId)) return true;
  if (await isDutyPm(db, userId)) return true;
  if (await isReviewParticipant(db, tenderId, userId)) return true;
  return false;
}

async function loadThreadUnreadCount(db, tenderId, userId) {
  // Schema-drift safe: V283 tables may be missing on local clones.
  try {
    const seen = await db.query(
      'SELECT last_seen_at FROM tender_rp_review_thread_seen WHERE user_id = $1 AND tender_id = $2',
      [userId, tenderId]
    );
    const seenAt = seen.rows[0]?.last_seen_at;
    const r = await db.query(`
      SELECT COUNT(*)::int AS c FROM tender_rp_review_messages m
      WHERE m.tender_id = $1 AND m.deleted_at IS NULL AND m.user_id != $2
        AND ($3::timestamptz IS NULL OR m.created_at > $3)
    `, [tenderId, userId, seenAt || null]);
    return r.rows[0]?.c || 0;
  } catch (_) {
    return 0;
  }
}

async function markThreadSeen(db, tenderId, userId, lastMessageId) {
  await db.query(`
    INSERT INTO tender_rp_review_thread_seen (user_id, tender_id, last_seen_at, last_seen_message_id)
    VALUES ($1, $2, NOW(), $3)
    ON CONFLICT (user_id, tender_id) DO UPDATE SET
      last_seen_at = NOW(),
      last_seen_message_id = COALESCE($3, tender_rp_review_thread_seen.last_seen_message_id)
  `, [userId, tenderId, lastMessageId || null]);
}

/**
 * Что ТО сказал в карточке и кого привлёк — для очереди РП (02.12.2026).
 *
 * ── Зачем батчем, а не по строке ──────────────────────────────────────────
 * В очереди до 500 карточек. Карточный `loadThreadUnreadCount` делает два
 * запроса на каждую — это 1000 запросов на одно открытие вкладки. Здесь три
 * выборки на всю страницу: непрочитанные сообщения, привлечённые участники,
 * последнее сообщение в чате.
 *
 * @param {object} db
 * @param {Array<{id:number}>} rows — строки очереди (id = tender_id)
 * @param {number} userId — кто смотрит (его прочитанность и его чат)
 * @returns {Promise<Map<number, object>>} tender_id → { thread_unread, collaborators, last_message }
 */
async function loadQueueThreadContext(db, rows, userId) {
  const out = new Map();
  const ids = (Array.isArray(rows) ? rows : [])
    .map((r) => Number(r && r.id))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) return out;
  ids.forEach((id) => out.set(id, { thread_unread: 0, collaborators: [], last_message: null }));

  // ── 1. Непрочитанные сообщения по каждому тендеру ──────────────────────
  // Считаем чужие сообщения (не мои) после моего `last_seen_at`. Того же
  // смысла, что `loadThreadUnreadCount`, но одним запросом на всю очередь.
  try {
    const unread = await db.query(`
      SELECT m.tender_id, COUNT(*)::int AS c
        FROM tender_rp_review_messages m
        LEFT JOIN tender_rp_review_thread_seen s
               ON s.tender_id = m.tender_id AND s.user_id = $2
       WHERE m.tender_id = ANY($1::int[])
         AND m.deleted_at IS NULL
         AND m.user_id != $2
         AND (s.last_seen_at IS NULL OR m.created_at > s.last_seen_at)
       GROUP BY m.tender_id
    `, [ids, userId]);
    unread.rows.forEach((r) => {
      const hit = out.get(Number(r.tender_id));
      if (hit) hit.thread_unread = Number(r.c) || 0;
    });
  } catch (_) { /* таблиц V283 может не быть на старом клоне — молчим */ }

  // ── 2. Привлечённые участники: кто и когда ─────────────────────────────
  // Отозванные не показываем: очередь должна отвечать на вопрос «кто
  // реально работает над карточкой сейчас».
  try {
    const collab = await db.query(`
      SELECT c.tender_id, c.pm_user_id, u.name, c.invited_at
        FROM tender_rp_review_collaborators c
        LEFT JOIN users u ON u.id = c.pm_user_id
       WHERE c.tender_id = ANY($1::int[])
         AND c.revoked_at IS NULL
       ORDER BY c.invited_at ASC
    `, [ids]);
    collab.rows.forEach((r) => {
      const hit = out.get(Number(r.tender_id));
      if (!hit) return;
      hit.collaborators.push({
        id: Number(r.pm_user_id),
        name: r.name || ('#' + r.pm_user_id),
        invited_at: r.invited_at
      });
    });
  } catch (_) { /* ignore */ }

  // ── 3. Последнее сообщение: превью, чтобы не открывать карточку зря ────
  try {
    const last = await db.query(`
      SELECT DISTINCT ON (m.tender_id)
             m.tender_id, left(m.body, 160) AS body, m.created_at, u.name AS author
        FROM tender_rp_review_messages m
        LEFT JOIN users u ON u.id = m.user_id
       WHERE m.tender_id = ANY($1::int[])
         AND m.deleted_at IS NULL
       ORDER BY m.tender_id, m.created_at DESC
    `, [ids]);
    last.rows.forEach((r) => {
      const hit = out.get(Number(r.tender_id));
      if (!hit) return;
      hit.last_message = {
        body: String(r.body || '').slice(0, 160),
        author: r.author || null,
        at: r.created_at
      };
    });
  } catch (_) { /* ignore */ }

  return out;
}

function escPreviewHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveThreadDocPath(uploadRoot, doc) {
  const du = String(doc.download_url || '').trim();
  if (du.startsWith('/uploads/')) {
    return path.join(uploadRoot, du.replace(/^\/uploads\//, ''));
  }
  if (du.startsWith('uploads/')) {
    return path.join(uploadRoot, du.replace(/^uploads\//, ''));
  }
  return path.join(uploadRoot, doc.filename);
}

async function loadThreadDocument(db, tenderId, docId) {
  // Чат-вложения + смета/отчёт/ТКП просчёта РП (для предпросмотра директору и РП)
  const r = await db.query(`
    SELECT d.* FROM documents d
    WHERE d.id = $1 AND d.tender_id = $2
      AND (
        d.type IN ('rp_estimate', 'rp_report', 'rp_tkp', 'rp_thread')
        OR EXISTS (
          SELECT 1
          FROM tender_rp_review_message_files mf
          JOIN tender_rp_review_messages m ON m.id = mf.message_id
          WHERE mf.document_id = d.id AND m.tender_id = $2
        )
        OR EXISTS (
          SELECT 1 FROM tender_rp_reviews r
          WHERE r.tender_id = $2
            AND d.id IN (r.estimate_file_id, r.report_file_id, r.tkp_file_id)
        )
      )
  `, [docId, tenderId]);
  return r.rows[0] || null;
}

function wrapPreviewHtml(title, bodyHtml) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escPreviewHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;padding:16px 20px;line-height:1.55;color:#1a1a1a;background:#fff;max-width:980px;margin:0 auto}
h2{font-size:16px;margin:0 0 14px;font-weight:700}
table{border-collapse:collapse;width:100%;margin:8px 0;font-size:13px}
td,th{border:1px solid #d1d5db;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f3f4f6}
pre{white-space:pre-wrap;word-break:break-word;font-size:13px;background:#f9fafb;padding:12px;border-radius:8px;border:1px solid #e5e7eb}
img{max-width:100%;height:auto}
p{margin:0 0 8px}
</style></head><body><h2>${escPreviewHtml(title)}</h2>${bodyHtml}</body></html>`;
}

async function buildThreadFilePreviewHtml(buffer, mime, originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  const m = String(mime || '').toLowerCase();

  if (m.includes('word') || ext === '.docx' || ext === '.doc') {
    const mammoth = require('mammoth');
    const result = await mammoth.convertToHtml({ buffer });
    return wrapPreviewHtml(originalName, result.value || '<p>Документ пуст</p>');
  }

  if (ext === '.csv' || m === 'text/csv') {
    const text = buffer.toString('utf8');
    return wrapPreviewHtml(originalName, `<pre>${escPreviewHtml(text)}</pre>`);
  }

  if (m.includes('sheet') || m.includes('excel') || ext === '.xlsx' || ext === '.xls') {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    if (!wb.worksheets.length) return wrapPreviewHtml(originalName, '<p>Книга пуста</p>');
    let html = '';
    for (const ws of wb.worksheets) {
      html += `<h3 style="margin:16px 0 8px;font-size:14px">${escPreviewHtml(ws.name || 'Лист')}</h3>`;
      let table = '<table><tbody>';
      const maxRows = Math.min(ws.rowCount || 0, 200);
      for (let ri = 1; ri <= maxRows; ri++) {
        const row = ws.getRow(ri);
        table += '<tr>';
        const maxCols = Math.min(Math.max(row.cellCount || 0, ws.columnCount || 0), 30);
        for (let ci = 1; ci <= maxCols; ci++) {
          const cell = row.getCell(ci);
          const val = cell.text != null ? String(cell.text) : '';
          table += `<td>${escPreviewHtml(val)}</td>`;
        }
        table += '</tr>';
      }
      table += '</tbody></table>';
      if ((ws.rowCount || 0) > maxRows) {
        table += `<p style="color:#6b7280;font-size:12px">Показаны первые ${maxRows} строк</p>`;
      }
      html += table;
    }
    return wrapPreviewHtml(originalName, html);
  }

  if (m.startsWith('text/') || ext === '.txt' || ext === '.md') {
    return wrapPreviewHtml(originalName, `<pre>${escPreviewHtml(buffer.toString('utf8'))}</pre>`);
  }

  return null;
}

function threadFilePreviewUrl(tenderId, docId) {
  return `/api/tenders/${tenderId}/rp-review/files/${docId}/preview`;
}

function enrichThreadFiles(tenderId, files) {
  return (files || []).map((f) => ({
    ...f,
    preview_url: f.id ? threadFilePreviewUrl(tenderId, f.id) : null
  }));
}

async function routes(fastify) {
  const db = fastify.db;

  // GET /current
  fastify.get('/current', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request) => {
    const duty = await getCurrentDuty(db);
    const uid = request.user && request.user.id != null ? Number(request.user.id) : null;
    const isDuty = !!(duty && uid != null && Number(duty.pm_user_id) === uid);
    return { duty, is_duty: isDuty };
  });

  // GET /roster
  fastify.get('/roster', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request) => {
    const limit = Math.min(parseInt(request.query.limit || '50', 10), 200);
    const from = request.query.from ? String(request.query.from).slice(0, 10) : null;
    const to = request.query.to ? String(request.query.to).slice(0, 10) : null;
    const params = [];
    let where = '';
    if (from && to) {
      params.push(from, to);
      where = `WHERE r.period_start <= $2::date AND r.period_end >= $1::date`;
    }
    params.push(limit);
    const limIdx = params.length;
    const r = await db.query(`
      SELECT r.*, u.name AS pm_name, ab.name AS assigned_by_name
      FROM pm_duty_roster r
      JOIN users u ON u.id = r.pm_user_id
      JOIN users ab ON ab.id = r.assigned_by_user_id
      ${where}
      ORDER BY r.period_start DESC
      LIMIT $${limIdx}
    `, params);
    return { items: r.rows };
  });

  // POST /roster
  fastify.post('/roster', {
    preHandler: [fastify.requireRoles(ASSIGN_ROLES)]
  }, async (request, reply) => {
    const { pm_user_id, period_start, period_end } = request.body || {};
    if (!pm_user_id || !period_start || !period_end) {
      return reply.code(400).send({ error: 'pm_user_id, period_start, period_end обязательны' });
    }
    if (period_end < period_start) {
      return reply.code(400).send({ error: 'period_end должен быть >= period_start' });
    }
    const overlap = await db.query(`
      SELECT id FROM pm_duty_roster
      WHERE period_start <= $2::date AND period_end >= $1::date
    `, [period_start, period_end]);
    if (overlap.rows.length) {
      return reply.code(409).send({ error: 'Период пересекается с существующим дежурством' });
    }
    const r = await db.query(`
      INSERT INTO pm_duty_roster (pm_user_id, period_start, period_end, assigned_by_user_id)
      VALUES ($1, $2, $3, $4) RETURNING *
    `, [pm_user_id, period_start, period_end, request.user.id]);
    let handoff = { transferred: 0 };
    try {
      const today = new Date().toISOString().slice(0, 10);
      if (String(period_start).slice(0, 10) <= today && String(period_end).slice(0, 10) >= today) {
        handoff = await transferOpenAnalysesToDuty(db, Number(pm_user_id));
      }
    } catch (e) {
      request.log.warn({ err: e }, 'duty handoff transfer failed');
    }
    const pe = String(period_end).slice(0, 10);
    const successor = await db.query(`
      SELECT id, pm_user_id, period_start::text, period_end::text
      FROM pm_duty_roster
      WHERE period_start > $1::date
      ORDER BY period_start ASC
      LIMIT 1
    `, [pe]).catch(() => ({ rows: [] }));
    const needs_successor = !successor.rows[0];
    return {
      roster: r.rows[0],
      analysis_handoff: handoff,
      needs_successor,
      warning: needs_successor
        ? `После ${pe} следующий дежурный не назначен — укажите смену в реестре, иначе очередь оборвётся.`
        : null
    };
  });

  // PUT /roster/:id
  fastify.put('/roster/:id', {
    preHandler: [fastify.requireRoles(ASSIGN_ROLES)]
  }, async (request, reply) => {
    const { pm_user_id, period_start, period_end } = request.body || {};
    const existing = await db.query('SELECT * FROM pm_duty_roster WHERE id = $1', [request.params.id]);
    if (!existing.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    const cur = existing.rows[0];
    const nextStart = period_start || cur.period_start;
    const nextEnd = period_end || cur.period_end;
    if (nextEnd < nextStart) {
      return reply.code(400).send({ error: 'period_end должен быть >= period_start' });
    }
    const overlap = await db.query(`
      SELECT id FROM pm_duty_roster
      WHERE id <> $3 AND period_start <= $2::date AND period_end >= $1::date
    `, [nextStart, nextEnd, request.params.id]);
    if (overlap.rows.length) {
      return reply.code(409).send({ error: 'Период пересекается с существующим дежурством' });
    }
    const r = await db.query(`
      UPDATE pm_duty_roster SET
        pm_user_id = COALESCE($1, pm_user_id),
        period_start = COALESCE($2, period_start),
        period_end = COALESCE($3, period_end)
      WHERE id = $4 RETURNING *
    `, [pm_user_id, period_start, period_end, request.params.id]);
    const roster = r.rows[0];
    let handoff = { transferred: 0 };
    try {
      const today = new Date().toISOString().slice(0, 10);
      const ps = String(roster.period_start).slice(0, 10);
      const pe = String(roster.period_end).slice(0, 10);
      if (ps <= today && pe >= today) {
        handoff = await transferOpenAnalysesToDuty(db, Number(roster.pm_user_id));
      }
    } catch (e) {
      request.log.warn({ err: e }, 'duty handoff transfer failed');
    }
    const pe = String(roster.period_end).slice(0, 10);
    const successor = await db.query(`
      SELECT id FROM pm_duty_roster
      WHERE period_start > $1::date AND id <> $2
      ORDER BY period_start ASC LIMIT 1
    `, [pe, roster.id]).catch(() => ({ rows: [] }));
    const needs_successor = !successor.rows[0];
    return {
      roster,
      analysis_handoff: handoff,
      needs_successor,
      warning: needs_successor
        ? `После ${pe} следующий дежурный не назначен — укажите смену в реестре, иначе очередь оборвётся.`
        : null
    };
  });

  // DELETE /roster/:id
  fastify.delete('/roster/:id', {
    preHandler: [fastify.requireRoles(ASSIGN_ROLES)]
  }, async (request, reply) => {
    const r = await db.query('DELETE FROM pm_duty_roster WHERE id = $1 RETURNING id', [request.params.id]);
    if (!r.rows[0]) return reply.code(404).send({ error: 'Не найдено' });
    return { ok: true };
  });

  // GET /queue?tab=analysis|calc|mine|archive (calc = просчёты + черновики)
  fastify.get('/queue', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request) => {
    let tab = request.query.tab || 'analysis';
    if (tab === 'need_report') tab = 'analysis';
    if (tab === 'my_reviewed') tab = 'archive';
    if (tab === 'drafts') tab = 'calc';
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));

    // closed_at: момент реального закрытия из лога (finalize / finalize_analysis).
    // Нельзя брать rev.updated_at — после финала его бампят вложения/правки ТО,
    // и архив ложно красит «просрочен» (Афипский НПЗ #2134: финал 05.11, update 09.11).
    const baseSelect = `
      SELECT t.*, rev.decision, rev.is_final, rev.id AS review_id, rev.updated_at AS review_updated_at,
             rev.analysis_finalized_at, rev.analysis_owner_user_id,
             rev.work_price, rev.estimate_file_id,
             calc.name AS calculator_user_name, cb.name AS created_by_name,
             starter.name AS started_by_name,
             owneru.name AS analysis_owner_name,
             CASE WHEN rev.analysis_finalized_at IS NULL THEN 'analysis' ELSE 'calc' END AS phase,
             CASE
               WHEN rev.started_by_user_id IS NOT NULL AND rev.calculator_user_id IS NOT NULL
                 AND rev.started_by_user_id != rev.calculator_user_id THEN 'Назначил ТО'
               WHEN t.calculator_kind = 'to' THEN 'ТО считает сам'
               WHEN t.calculator_user_id IS NOT NULL AND cb.name IS NOT NULL THEN 'Назначил ТО'
               WHEN t.registry_status = 'рассмотрение' THEN 'Дежурная очередь'
               ELSE '—'
             END AS queue_source,
             COALESCE(
               (SELECT MAX(l.created_at) FROM tender_rp_review_log l
                 WHERE l.review_id = rev.id AND l.action = 'finalize'),
               (SELECT MAX(l.created_at) FROM tender_rp_review_log l
                 WHERE l.review_id = rev.id AND l.action = 'finalize_analysis'),
               rev.analysis_finalized_at,
               rev.updated_at
             ) AS closed_at
      FROM tenders t
      LEFT JOIN tender_rp_reviews rev ON rev.tender_id = t.id
      LEFT JOIN users calc ON calc.id = COALESCE(rev.calculator_user_id, t.calculator_user_id)
      LEFT JOIN users cb ON cb.id = t.created_by
      LEFT JOIN users starter ON starter.id = rev.started_by_user_id
      LEFT JOIN users owneru ON owneru.id = rev.analysis_owner_user_id
    `;

    const excludeClause = buildRegistryExclusionClause('t', 'cb');

    if (tab === 'archive') {
      const r = await db.query(`
        ${baseSelect}
        WHERE t.deleted_at IS NULL AND rev.is_final = true
          AND (
            rev.started_by_user_id = $1 OR rev.finalized_by_user_id = $1
            OR rev.calculator_user_id = $1 OR t.calculator_user_id = $1
            OR EXISTS (
              SELECT 1 FROM tender_rp_review_log l
              WHERE l.review_id = rev.id AND l.actor_user_id = $1
            )
          )
          ${excludeClause}
        ORDER BY rev.updated_at DESC
        LIMIT 300
      `, [userId]);
      return { items: r.rows, tab, duty, is_duty: isDuty };
    }

    // D-177: из рабочих вкладок (analysis / calc / mine) уходят все терминальные статусы —
    // см. `notTerminalStatusesSql`. Раньше исключались только `отмена`/`проиграли`, поэтому
    // `подались` и `выиграли` висели у дежурного как «взять дежурному».
    const notArchivedStatuses = notTerminalStatusesSql('t');

    /** Статус карточки «активен» для фазы просчёта: только рассмотрение/готовим. */
    const isActiveCalcStatus = (status) => CALC_OWNER_ACTIVE_STATUSES.includes(String(status || ''));

    if (tab === 'mine') {
      const r = await db.query(`
        ${baseSelect}
        WHERE t.deleted_at IS NULL
          AND rev.id IS NOT NULL
          AND (rev.is_final IS NULL OR rev.is_final = false)
          AND ${participatedSql('$1')}
          ${notArchivedStatuses}
          ${excludeClause}
        ORDER BY rev.updated_at DESC NULLS LAST, t.created_at DESC
        LIMIT 300
      `, [userId]);
      const items = r.rows.map((row) => attachNeedCalcFlags({
        ...row,
        // Участник списка «Мои»: править общий отчёт, пока анализ не закрыт
        can_edit: !row.analysis_finalized_at
      })).sort((a, b) => {
        const na = a.needs_calc ? 0 : 1;
        const nb = b.needs_calc ? 0 : 1;
        if (na !== nb) return na - nb;
        return 0;
      });
      return { items, tab, duty, is_duty: isDuty };
    }

    if (tab === 'calc') {
      // Осиротевший просчёт (анализ закрыт, владельца нет) виден и доступен текущему
      // дежурному РП: ручного назначения РП для фазы calc нет, иначе карточка мертва.
      const r = await db.query(`
        ${baseSelect}
        WHERE t.deleted_at IS NULL
          AND (rev.is_final IS NULL OR rev.is_final = false)
          AND rev.analysis_finalized_at IS NOT NULL
          AND (
            t.calculator_user_id = $1
            OR rev.calculator_user_id = $1
            OR EXISTS (
              SELECT 1 FROM tender_rp_review_collaborators c
              WHERE c.review_id = rev.id AND c.pm_user_id = $1 AND c.revoked_at IS NULL
            )
            OR (
              $2::boolean
              AND t.calculator_user_id IS NULL
              AND rev.calculator_user_id IS NULL
            )
          )
          ${notArchivedStatuses}
          ${excludeClause}
        ORDER BY
          CASE
            WHEN rev.analysis_finalized_at IS NOT NULL AND rev.is_final IS NOT TRUE
              AND (rev.work_price IS NULL OR rev.work_price <= 0)
              AND rev.estimate_file_id IS NULL
            THEN 0 ELSE 1
          END,
          CASE WHEN rev.id IS NOT NULL AND rev.is_final IS NOT TRUE THEN 0 ELSE 1 END,
          t.docs_deadline ASC NULLS LAST,
          rev.updated_at DESC NULLS LAST,
          t.created_at ASC
        LIMIT 300
      `, [userId, isDuty]);
      const items = r.rows.map((row) => {
        const ownerless = row.calculator_user_id == null && row.calculator_user_name == null;
        // D-177: «взять дежурному» показываем только на активных статусах — self-heal
        // (`ensureCalcOwner`) лечит ровно те же `рассмотрение`/`готовим`. Иначе дежурный
        // видел кнопку там, где карточку нельзя взять (лечение выходит без изменений).
        if (!ownerless || !isDuty || !isActiveCalcStatus(row.registry_status)) return attachNeedCalcFlags(row);
        return attachNeedCalcFlags({
          ...row,
          queue_source: 'Просчёт без владельца — взять дежурному',
          queue_mode: 'duty_orphan',
          can_edit: true
        });
      });
      return { items, tab, duty, is_duty: isDuty };
    }

    // analysis — очередь дежурного / коллабораторов / preview для остальных
    // source='phone_call' — сага, ошибочно созданная из звонка до фикса V467:
    // её место в маркетплейсе, дежурному РП она не должна падать на анализ.
    const analysisOnlyClause = `AND COALESCE(t.calculator_kind, '') != 'to'
      AND COALESCE(t.source, '') <> 'phone_call'`;
    const userRole = request.user.role || '';
    const oversight = ASSIGN_ROLES.includes(userRole) || userRole === 'HEAD_PM' || userRole === 'ADMIN';
    let items = [];
    let queueMode = 'duty'; // duty | collab | preview | oversight

    const analysisQueueSql = `
      ${baseSelect}
      WHERE t.deleted_at IS NULL
        AND t.registry_status = 'рассмотрение'
        AND (rev.is_final IS NULL OR rev.is_final = false)
        AND rev.analysis_finalized_at IS NULL
        ${analysisOnlyClause}
        ${excludeClause}
      ORDER BY t.docs_deadline ASC NULLS LAST, t.created_at ASC
      LIMIT 500
    `;

    if (isDuty) {
      const r = await db.query(analysisQueueSql);
      items = r.rows.map((row) => ({ ...row, can_report: true, queue_mode: 'duty' }));
      queueMode = 'duty';
    } else if (oversight) {
      // ТО/директора/HEAD_PM: полная очередь только read-only (без can_report).
      const r = await db.query(analysisQueueSql);
      items = r.rows.map((row) => ({
        ...row,
        can_report: false,
        queue_mode: 'oversight',
        preview: true,
        queue_source: row.queue_source || 'Дежурная очередь (обзор)'
      }));
      queueMode = 'oversight';
    } else {
      // Обычный РП: только свои collab-приглашения. Preview полной очереди убран —
      // тендеры на анализ видит только дежурный.
      const collab = await db.query(`
        ${baseSelect}
        JOIN tender_rp_review_collaborators c ON c.review_id = rev.id AND c.revoked_at IS NULL
        WHERE t.deleted_at IS NULL AND c.pm_user_id = $1
          AND (rev.is_final IS NULL OR rev.is_final = false)
          AND rev.analysis_finalized_at IS NULL
          ${notArchivedStatuses}
          ${analysisOnlyClause}
          ${excludeClause}
        ORDER BY t.docs_deadline ASC NULLS LAST, t.created_at ASC
      `, [userId]);
      items = collab.rows.map((row) => ({
        ...row,
        can_report: true,
        queue_mode: 'collab',
        preview: false,
        queue_source: row.queue_source || 'Приглашён'
      }));
      queueMode = 'collab';
    }

    const banner = !isDuty && tab === 'analysis' && duty
      ? {
          message: oversight
            ? `Обзор очереди дежурного (только просмотр): ${duty.pm_name}, ${fmtRuDate(duty.period_start)} — ${fmtRuDate(duty.period_end)}.`
            : `Вы не дежурный. Сейчас: ${duty.pm_name} (${fmtRuDate(duty.period_start)} — ${fmtRuDate(duty.period_end)}). В очереди анализа — только ваши приглашения.`
        }
      : (!isDuty && tab === 'analysis' && !duty
        ? { message: oversight
            ? 'Дежурный не назначен. Ниже — очередь «рассмотрение» (только просмотр).'
            : 'Дежурный не назначен. Очередь анализа пуста, пока нет смены или приглашения.' }
        : null);

    if (tab === 'analysis' && items.length) {
      const now = Date.now();
      const dayMs = 86400000;
      items = items.map((row) => {
        const ddl = row.docs_deadline ? new Date(String(row.docs_deadline).slice(0, 10) + 'T12:00:00') : null;
        const daysToDdl = ddl && Number.isFinite(ddl.getTime())
          ? Math.round((ddl.getTime() - now) / dayMs)
          : null;
        const touch = row.review_updated_at ? new Date(row.review_updated_at).getTime() : null;
        const idleHours = touch && Number.isFinite(touch)
          ? Math.round((now - touch) / 3600000)
          : null;
        return {
          ...row,
          deadline_hot: daysToDdl != null && daysToDdl <= 2,
          stale_idle: idleHours != null && idleHours >= 24 && !row.analysis_finalized_at
        };
      });
    }

    // ── Обогащение очереди контекстом карточки (02.12.2026) ──────────────
    // РП просил видеть прямо в списке то, что ТО написал в саге: комментарий,
    // платное участие и кого привлёк. Плюс непрочитанные сообщения в чате
    // карточки — иначе приходилось открывать каждую, чтобы узнать, есть ли
    // ответ. Всё это — три батч-запроса на всю страницу (`loadQueueThreadContext`).
    let threadCtx = new Map();
    try {
      threadCtx = await loadQueueThreadContext(db, items, userId);
    } catch (_) { threadCtx = new Map(); }

    items = items.map((row) => {
      const ctx = threadCtx.get(Number(row.id)) || {};
      // Комментарий ТО: поле `comment_to` (его правит ТО и РП). Обрезаем
      // до 300 знаков — в строке список, полный текст читается в карточке.
      const commentRaw = String(row.comment_to || '').trim();
      return {
        ...row,
        // Что сказал ТО. Служебные пометки («ручной разбор заявки») в очередь
        // не попадают по exclusion-условию, но на всякий случай фильтруем.
        comment_to: commentRaw ? commentRaw.slice(0, 300) : null,
        comment_short: commentRaw
          ? (commentRaw.length > 140 ? commentRaw.slice(0, 140) + '…' : commentRaw)
          : null,
        // Платное участие: булев флаг + сумма, если известна.
        participation_paid: row.participation_paid === true,
        participation_fee: Number(row.participation_fee) > 0
          ? Number(row.participation_fee) : null,
        // Кого привлёк (без отозванных).
        collaborators: Array.isArray(ctx.collaborators) ? ctx.collaborators : [],
        collaborators_count: Array.isArray(ctx.collaborators) ? ctx.collaborators.length : 0,
        // Непрочитанные сообщения ТО в чате карточки.
        thread_unread: Number(ctx.thread_unread) || 0,
        last_message: ctx.last_message || null
      };
    });

    return {
      items,
      tab,
      duty,
      is_duty: isDuty,
      queue_mode: queueMode,
      // Суммарно непрочитанных по всей вкладке — для счётчика в шапке.
      thread_unread_total: items.reduce((s, r) => s + (Number(r.thread_unread) || 0), 0),
      banner
    };
  });

  // GET /queue/counts — счётчики для бейджей вкладок.
  // Каждая вкладка — свой WHERE, поэтому «в списке» в шапке относится только к активной.
  // Эндпоинт отдаёт ровно те числа, что появятся при переключении, — чтобы не читалось
  // как рассинхрон (вкладки дежурного: analysis / calc / mine / archive).
  fastify.get('/queue/counts', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request) => {
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    // Роли надзора видят полную очередь анализа; обычный РП — только свои приглашения.
    const userRole = request.user.role || '';
    const oversight = ASSIGN_ROLES.includes(userRole) || userRole === 'HEAD_PM' || userRole === 'ADMIN';
    // Те же рабочие фильтры, что и в /queue (терминальные статусы — вон).
    const working = notTerminalStatusesSql('t');
    const excludeClause = buildRegistryExclusionClause('t', 'cb');
    const noFinal = 'AND (rev.is_final IS NULL OR rev.is_final = false)';

    const [analysis, calc, mine, archive] = await Promise.all([
      // analysis: две разные выборки, как в /queue — дежурный/надзор видят полную
      // очередь, обычный РП только свои приглашения. Счётчик обязан повторять это
      // ветвление: иначе бейдж обещает строки, которых у пользователя нет в списке.
      (isDuty || oversight)
        ? db.query(`SELECT COUNT(*)::int AS c
            FROM tenders t
            LEFT JOIN tender_rp_reviews rev ON rev.tender_id = t.id
            LEFT JOIN users cb ON cb.id = t.created_by
            WHERE t.deleted_at IS NULL AND t.registry_status = 'рассмотрение'
              ${noFinal} AND rev.analysis_finalized_at IS NULL
              AND COALESCE(t.calculator_kind, '') != 'to'
              AND COALESCE(t.source, '') <> 'phone_call'
              ${excludeClause}`)
        : db.query(`SELECT COUNT(*)::int AS c
            FROM tenders t
            JOIN tender_rp_reviews rev ON rev.tender_id = t.id
            JOIN tender_rp_review_collaborators c ON c.review_id = rev.id AND c.revoked_at IS NULL
            LEFT JOIN users cb ON cb.id = t.created_by
            WHERE t.deleted_at IS NULL AND c.pm_user_id = $1
              ${noFinal} AND rev.analysis_finalized_at IS NULL
              ${working}
              AND COALESCE(t.calculator_kind, '') != 'to'
              AND COALESCE(t.source, '') <> 'phone_call'
              ${excludeClause}`, [userId]),
      // calc: анализ закрыт; мои (владелец) + безвладельные при дежурстве.
      db.query(`SELECT COUNT(*)::int AS c
        FROM tenders t
        JOIN tender_rp_reviews rev ON rev.tender_id = t.id
        LEFT JOIN users cb ON cb.id = t.created_by
        WHERE t.deleted_at IS NULL ${noFinal}
          AND rev.analysis_finalized_at IS NOT NULL
          ${working}
          AND (
            t.calculator_user_id = $1 OR rev.calculator_user_id = $1
            OR EXISTS (SELECT 1 FROM tender_rp_review_collaborators c
                       WHERE c.review_id = rev.id AND c.pm_user_id = $1 AND c.revoked_at IS NULL)
            OR ($2::boolean AND t.calculator_user_id IS NULL AND rev.calculator_user_id IS NULL)
          )
          ${excludeClause}`, [userId, isDuty]),
      // mine: всё, где пользователь участник; рабочие статусы, не финал.
      db.query(`SELECT COUNT(*)::int AS c
        FROM tenders t
        JOIN tender_rp_reviews rev ON rev.tender_id = t.id
        LEFT JOIN users cb ON cb.id = t.created_by
        WHERE t.deleted_at IS NULL ${noFinal}
          AND ${participatedSql('$1')}
          ${working}
          ${excludeClause}`, [userId]),
      // archive: закрытые отчёты, где пользователь участник (как в /queue).
      db.query(`SELECT COUNT(*)::int AS c
        FROM tenders t
        JOIN tender_rp_reviews rev ON rev.tender_id = t.id
        LEFT JOIN users cb ON cb.id = t.created_by
        WHERE t.deleted_at IS NULL AND rev.is_final = true
          AND (
            rev.started_by_user_id = $1 OR rev.finalized_by_user_id = $1
            OR rev.calculator_user_id = $1 OR t.calculator_user_id = $1
            OR EXISTS (SELECT 1 FROM tender_rp_review_log l
                       WHERE l.review_id = rev.id AND l.actor_user_id = $1)
          )
          ${excludeClause}`, [userId]),
    ]);

    return {
      analysis: Number(analysis.rows[0]?.c) || 0,
      calc: Number(calc.rows[0]?.c) || 0,
      mine: Number(mine.rows[0]?.c) || 0,
      archive: Number(archive.rows[0]?.c) || 0
    };
  });

  const rating = require('../services/pm-analysis-rating');
  const LEADERBOARD_ROLES = ['ADMIN', 'HEAD_PM', 'TO', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'];

  function normalizeWindow(q) {
    const w = String(q || 'd30');
    if (w === '90' || w === 'd90') return 'd90';
    if (w === 'duty' || w === 'shift') return 'duty';
    return 'd30';
  }

  async function ensureFreshRating(userId, windowKind) {
    let snap = await rating.getLatestSnapshot(db, userId, windowKind);
    const today = new Date().toISOString().slice(0, 10);
    if (!snap || String(snap.as_of_date).slice(0, 10) !== today) {
      await rating.upsertSnapshots(db, userId, today);
      snap = await rating.getLatestSnapshot(db, userId, windowKind);
    }
    return snap;
  }

  // GET /rating/me?window=duty|30|90
  fastify.get('/rating/me', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request) => {
    const windowKind = normalizeWindow(request.query.window);
    const userId = request.user.id;
    try {
      const snap = await ensureFreshRating(userId, windowKind);
      if (snap) return { rating: rating.snapshotToPayload(snap), live: false };
      const live = await rating.computeUserRating(db, userId, windowKind);
      return { rating: live, live: true };
    } catch (err) {
      // Table may be missing before migration — compute live without persist
      request.log.warn({ err }, 'pm-duty rating/me snapshot failed');
      const live = await rating.computeUserRating(db, userId, windowKind);
      return { rating: live, live: true };
    }
  });

  // GET /rating/leaderboard?window=30|90&limit=
  fastify.get('/rating/leaderboard', {
    preHandler: [fastify.requireRoles(LEADERBOARD_ROLES)]
  }, async (request) => {
    const windowKind = normalizeWindow(request.query.window);
    if (windowKind === 'duty') {
      return replySafeLeaderboardDuty(request);
    }
    const limit = Math.min(parseInt(request.query.limit || '50', 10) || 50, 100);
    const today = new Date().toISOString().slice(0, 10);
    try {
      let r = await db.query(`
        SELECT s.*, u.name AS pm_name, u.role AS pm_role
        FROM pm_analysis_rating_daily s
        JOIN users u ON u.id = s.user_id
        WHERE s.window_kind = $1
          AND s.as_of_date = (
            SELECT MAX(as_of_date) FROM pm_analysis_rating_daily WHERE window_kind = $1
          )
        ORDER BY s.score DESC, u.name ASC
        LIMIT $2
      `, [windowKind, limit]);
      if (!r.rows.length) {
        await rating.recomputeAll(db, today, request.log);
        r = await db.query(`
          SELECT s.*, u.name AS pm_name, u.role AS pm_role
          FROM pm_analysis_rating_daily s
          JOIN users u ON u.id = s.user_id
          WHERE s.window_kind = $1 AND s.as_of_date = $2::date
          ORDER BY s.score DESC, u.name ASC
          LIMIT $3
        `, [windowKind, today, limit]);
      }
      return {
        window: windowKind,
        items: r.rows.map((row, idx) => ({
          rank: idx + 1,
          ...rating.snapshotToPayload(row, { pm_name: row.pm_name, pm_role: row.pm_role })
        }))
      };
    } catch (err) {
      request.log.warn({ err }, 'pm-duty rating/leaderboard failed');
      const ids = await rating.listPmUserIds(db);
      const items = [];
      for (const id of ids.slice(0, limit)) {
        const live = await rating.computeUserRating(db, id, windowKind, today);
        const u = await db.query(`SELECT name, role FROM users WHERE id = $1`, [id]);
        items.push({
          ...live,
          pm_name: u.rows[0]?.name || ('#' + id),
          pm_role: u.rows[0]?.role || null
        });
      }
      items.sort((a, b) => b.score - a.score || String(a.pm_name).localeCompare(String(b.pm_name)));
      return {
        window: windowKind,
        items: items.map((x, idx) => ({ rank: idx + 1, ...x }))
      };
    }
  });

  async function replySafeLeaderboardDuty(request) {
    // Duty leaderboard: latest duty snapshot per user
    const limit = Math.min(parseInt(request.query.limit || '50', 10) || 50, 100);
    try {
      const r = await db.query(`
        SELECT DISTINCT ON (s.user_id) s.*, u.name AS pm_name, u.role AS pm_role
        FROM pm_analysis_rating_daily s
        JOIN users u ON u.id = s.user_id
        WHERE s.window_kind = 'duty'
        ORDER BY s.user_id, s.as_of_date DESC
      `);
      const items = r.rows
        .sort((a, b) => b.score - a.score || String(a.pm_name).localeCompare(String(b.pm_name)))
        .slice(0, limit)
        .map((row, idx) => ({
          rank: idx + 1,
          ...rating.snapshotToPayload(row, { pm_name: row.pm_name, pm_role: row.pm_role })
        }));
      return { window: 'duty', items };
    } catch (err) {
      request.log.warn({ err }, 'pm-duty duty leaderboard failed');
      return { window: 'duty', items: [] };
    }
  }

  // GET /rating/:userId/breakdown?window=
  fastify.get('/rating/:userId/breakdown', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const targetId = parseInt(request.params.userId, 10);
    if (!Number.isFinite(targetId)) return reply.code(400).send({ error: 'userId' });
    const windowKind = normalizeWindow(request.query.window);
    const me = request.user.id;
    const role = request.user.role || '';
    const canSeeOthers = LEADERBOARD_ROLES.includes(role) || role === 'ADMIN';
    if (targetId !== me && !canSeeOthers) {
      return reply.code(403).send({ error: 'Нельзя смотреть чужой рейтинг' });
    }
    try {
      const snap = await ensureFreshRating(targetId, windowKind);
      const u = await db.query(`SELECT id, name, role FROM users WHERE id = $1`, [targetId]);
      const payload = snap
        ? rating.snapshotToPayload(snap)
        : await rating.computeUserRating(db, targetId, windowKind);
      return {
        rating: payload,
        user: u.rows[0] || { id: targetId },
        live: !snap
      };
    } catch (err) {
      request.log.warn({ err }, 'pm-duty rating breakdown failed');
      const live = await rating.computeUserRating(db, targetId, windowKind);
      const u = await db.query(`SELECT id, name, role FROM users WHERE id = $1`, [targetId]);
      return { rating: live, user: u.rows[0] || { id: targetId }, live: true };
    }
  });

  // POST /rating/recompute — ADMIN only (manual refresh)
  fastify.post('/rating/recompute', {
    preHandler: [fastify.requireRoles(['ADMIN'])]
  }, async (request) => {
    const result = await rating.recomputeAll(db, new Date(), request.log);
    return { ok: true, ...result };
  });

  // GET /weekly-report/preview — HTML+JSON дайджеста (ADMIN)
  fastify.get('/weekly-report/preview', {
    preHandler: [fastify.requireRoles(['ADMIN'])]
  }, async (request) => {
    const { buildWeeklyDigest } = require('../services/pm-analysis-weekly-report');
    const { generatePmAnalysisWeeklyEmail } = require('../services/pm-analysis-weekly-email');
    const q = request.query || {};
    const forceWeek = (q.from && q.to)
      ? { start: String(q.from).slice(0, 10), end: String(q.to).slice(0, 10) }
      : { start: '2026-08-31', end: '2026-09-06' };
    const payload = await buildWeeklyDigest(db, { preview: true, forceWeek });
    const html = generatePmAnalysisWeeklyEmail(payload);
    return { ok: true, payload, html };
  });

  // POST /weekly-report/send — ADMIN; body: { to?, from?, to?, kind?, preview? }
  fastify.post('/weekly-report/send', {
    preHandler: [fastify.requireRoles(['ADMIN'])]
  }, async (request) => {
    const weekly = require('../services/pm-analysis-weekly-cron');
    const b = request.body || {};
    const forceWeek = (b.from && b.to)
      ? { start: String(b.from).slice(0, 10), end: String(b.to).slice(0, 10) }
      : (b.preview && b.kind !== 'monthly' ? { start: '2026-08-31', end: '2026-09-06' } : undefined);
    const result = await weekly.runOnce(db, request.log, {
      kind: b.kind === 'monthly' ? 'monthly' : 'weekly',
      preview: b.preview !== false,
      toEmail: b.to || null,
      toName: b.to_name || null,
      forceWeek,
      onlyUserId: b.user_id || null
    });
    return {
      ok: true,
      subject: result.subject,
      results: result.results,
      recipients: result.recipients || null,
      week: { start: result.payload.weekStart, end: result.payload.weekEnd }
    };
  });
}

// RP Review routes mounted on /api/tenders
async function reviewRoutes(fastify) {
  const db = fastify.db;

  fastify.get('/director-review-queue/count', {
    preHandler: [fastify.requireRoles(DIRECTOR_DECISION_ROLES)]
  }, async () => {
    // D-344: считаем ТОЛЬКО актуальные согласования.
    //
    // Найдено на проде 24.10.2026: тендер 1939 (176.5 млн ₽) имел
    // `registry_status = 'отмена'`, но `director_review_status = 'pending'` —
    // висел у директора с 27.07.2026. Причина: ни очередь, ни счётчик не
    // проверяли статус реестра, а при отмене/проигрыше `pending` НЕ снимается
    // (проверено: сброса в коде нет). Значит защита обязана быть в запросе.
    //
    // Терминальные статусы: по ним решение директора уже не имеет смысла —
    // ТО закрыл тендер сам.
    const r = await db.query(`
      SELECT COUNT(*)::int AS c FROM tender_rp_reviews r
      JOIN tenders t ON t.id = r.tender_id AND t.deleted_at IS NULL
      WHERE r.director_review_status = 'pending'
        AND (t.registry_status IS NULL
             OR t.registry_status NOT IN ('проиграли', 'отмена', 'выиграли'))
    `);
    return { count: r.rows[0]?.c || 0 };
  });

  fastify.get('/director-review-queue', {
    preHandler: [fastify.requireRoles(DIRECTOR_DECISION_ROLES)]
  }, async (request) => {
    const userId = request.user.id;
    const r = await db.query(`
      SELECT t.id, t.registry_no, t.customer_name, t.tender_title, t.tender_price,
             t.docs_deadline, t.registry_status, t.created_by,
             r.work_price, r.work_price_ex_vat, r.report_json, r.director_review_status,
             r.director_notify_at, r.decision, r.is_final, r.tkp_file_id,
             r.estimate_file_id, r.report_file_id,
             calc.name AS calculator_name,
             owner.name AS created_by_name
      FROM tender_rp_reviews r
      JOIN tenders t ON t.id = r.tender_id AND t.deleted_at IS NULL
      LEFT JOIN users calc ON calc.id = r.calculator_user_id
      LEFT JOIN users owner ON owner.id = t.created_by
      WHERE r.director_review_status = 'pending'
        -- D-344: не показываем согласования по уже закрытым тендерам.
        -- Без этого отменённый ТО тендер висел у директора месяцами
        -- (найдено на проде: тендер 1939 «АО ТЮМЕННЕФТЕГАЗ», 27.07.2026).
        AND (t.registry_status IS NULL
             OR t.registry_status NOT IN ('проиграли', 'отмена', 'выиграли'))
      ORDER BY r.director_notify_at ASC NULLS LAST, r.updated_at ASC
      LIMIT 500
    `);
    const items = [];
    for (const row of r.rows) {
      const rj = parseReportJson(row.report_json);
      const thread_unread = await loadThreadUnreadCount(db, row.id, userId);
      let director_unread = false;
      if (row.director_notify_at) {
        const seen = await db.query(
          'SELECT seen_at FROM tender_registry_director_seen WHERE user_id = $1 AND tender_id = $2',
          [userId, row.id]
        );
        const seenAt = seen.rows[0]?.seen_at;
        director_unread = !seenAt || new Date(seenAt) < new Date(row.director_notify_at);
      }
      // Канон: work_price — цена без НДС; для legacy-карточек резолвим пару с work_price_ex_vat.
      const wp = require('../services/work-price').resolveWorkPrice(row);
      items.push({
        ...row,
        work_price: wp.exVat != null ? wp.exVat : row.work_price,
        work_price_ex_vat: wp.exVat,
        work_price_with_vat: wp.withVat,
        duration_days: rj.duration_days ?? null,
        thread_unread,
        director_unread
      });
    }
    return { items };
  });

  fastify.post('/:id/director-review-seen', {
    preHandler: [fastify.requireRoles(DIRECTOR_DECISION_ROLES)]
  }, async (request) => {
    const tenderId = request.params.id;
    await db.query(`
      INSERT INTO tender_registry_director_seen (user_id, tender_id, seen_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (user_id, tender_id) DO UPDATE SET seen_at = NOW()
    `, [request.user.id, tenderId]);
    return { ok: true };
  });

  // ── Чек-лист анализа (D-203) ─────────────────────────────────────────────
  // GET /:id/analysis-checklist — шаблон + сохранённые ответы.
  fastify.get('/:id/analysis-checklist', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const checklist = require('../services/analysis-checklist');
    const tenderId = request.params.id;
    // Мягко удалённый тендер чек-лист не отдаёт: в ответах есть бюджет заказчика и
    // оценка конкурентов. Инвариант держим на ВСЕХ трёх роутах (:id) одинаково —
    // PUT и .docx уже фильтруют, GET раньше нет (нашёл L3-верификатор 20.09).
    const t = await db.query(
      'SELECT id, customer_name, customer_inn, tender_title FROM tenders WHERE id = $1 AND deleted_at IS NULL',
      [tenderId]
    );
    if (!t.rows[0]) return reply.code(404).send({ error: 'Тендер не найден' });
    const template = await checklist.getTemplate(db);
    const r = await db.query(
      'SELECT * FROM tender_analysis_checklists WHERE tender_id = $1',
      [tenderId]
    );
    return {
      template,
      checklist: r.rows[0] || null,
      tender: t.rows[0]
    };
  });

  // PUT /:id/analysis-checklist — сохранить ответы (черновик чек-листа).
  // Писать может хозяин анализа / дежурный / считающий / wide-роли.
  fastify.put('/:id/analysis-checklist', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const checklist = require('../services/analysis-checklist');
    const tenderId = request.params.id;
    const userId = request.user.id;
    const b = request.body || {};

    const t = await db.query(
      'SELECT id, customer_name, customer_inn, tender_title, calculator_user_id FROM tenders WHERE id = $1 AND deleted_at IS NULL',
      [tenderId]
    );
    if (!t.rows[0]) return reply.code(404).send({ error: 'Тендер не найден' });
    const tender = t.rows[0];

    let review = await ensureReview(db, tenderId, userId);
    if (review.is_final) {
      return reply.code(409).send({ error: 'Отчёт уже закрыт — чек-лист менять нельзя' });
    }
    // D-203: после закрытия АНАЛИЗА чек-лист неизменяем. Он — основание решения о подаче
    // (уходит в Word и в историю контрагента), поэтому «дописать задним числом» нельзя.
    // Тот же инвариант уже стоял в PUT /:id/rp-review для mode='analysis'; здесь его не было.
    if (review.analysis_finalized_at) {
      return reply.code(409).send({
        error: 'Анализ уже закрыт — чек-лист менять нельзя',
        code: 'CHECKLIST_LOCKED'
      });
    }

    const template = await checklist.getTemplate(db);
    const answers = (b.answers && typeof b.answers === 'object') ? b.answers : {};
    const freeAnswers = Array.isArray(b.free_answers) ? b.free_answers.slice(0, 20) : [];

    // require_complete=1 — жёсткая проверка (используется при закрытии анализа).
    if (b.require_complete) {
      const v = checklist.validateAnswers(template, answers);
      if (!v.ok) {
        return reply.code(400).send({
          error: 'Заполните обязательные вопросы чек-листа',
          code: 'CHECKLIST_INCOMPLETE',
          missing: v.missing
        });
      }
    }

    const r = await db.query(`
      INSERT INTO tender_analysis_checklists
        (tender_id, review_id, created_by_user_id, answers, free_answers, template_snapshot,
         work_title, customer_name, customer_inn, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), NOW())
      ON CONFLICT (tender_id) DO UPDATE SET
        review_id = EXCLUDED.review_id,
        created_by_user_id = EXCLUDED.created_by_user_id,
        answers = EXCLUDED.answers,
        free_answers = EXCLUDED.free_answers,
        template_snapshot = EXCLUDED.template_snapshot,
        work_title = EXCLUDED.work_title,
        customer_name = EXCLUDED.customer_name,
        customer_inn = EXCLUDED.customer_inn,
        updated_at = NOW()
      RETURNING *
    `, [
      tenderId,
      review.id || null,
      userId,
      JSON.stringify(answers),
      JSON.stringify(freeAnswers),
      JSON.stringify(template),
      tender.tender_title || null,
      tender.customer_name || null,
      tender.customer_inn || null
    ]);

    return { ok: true, checklist: r.rows[0] };
  });

  // GET /:id/analysis-checklist.docx — скачать чек-лист в Word (D-203).
  fastify.get('/:id/analysis-checklist.docx', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const row = await db.query(
      'SELECT * FROM tender_analysis_checklists WHERE tender_id = $1',
      [tenderId]
    );
    const cl = row.rows[0];
    if (!cl) {
      return reply.code(404).send({ error: 'Чек-лист ещё не заполнен' });
    }
    const t = await db.query(
      'SELECT id, customer_name, customer_inn, tender_title FROM tenders WHERE id = $1 AND deleted_at IS NULL',
      [tenderId]
    );
    if (!t.rows[0]) {
      return reply.code(404).send({ error: 'Тендер не найден' });
    }
    const author = await db.query('SELECT name FROM users WHERE id = $1', [cl.created_by_user_id]);
    try {
      const docx = require('../services/analysis-checklist-docx');
      const buffer = docx.buildChecklistDocx({
        template: cl.template_snapshot,
        answers: cl.answers,
        free_answers: cl.free_answers,
        tender: t.rows[0] || {},
        authorName: author.rows[0]?.name || '—',
        createdAt: cl.updated_at || cl.created_at
      });
      const bad = docx.assertNoPlaceholders(buffer);
      if (bad.length) {
        request.log.error({ bad }, 'analysis-checklist docx содержит плейсхолдеры');
        return reply.code(500).send({ error: 'Ошибка шаблона чек-листа: ' + bad.join(', ') });
      }
      const safeNo = String((t.rows[0] && t.rows[0].id) || tenderId);
      const filename = 'Чек-лист анализа_' + safeNo + '.docx';
      reply
        .header('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
        .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
        .send(buffer);
    } catch (err) {
      request.log.error({ err }, 'analysis-checklist docx failed');
      return reply.code(500).send({ error: err.message || 'Не удалось собрать Word' });
    }
  });

  fastify.get('/:id/rp-review', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const userRole = request.user.role || '';
    let review = await ensureReview(db, tenderId, userId);
    const duty = await getCurrentDuty(db);
    try {
      review = await ensureAnalysisOwner(db, review, userId, duty?.pm_user_id);
    } catch (_) { /* V304 may not be applied yet */ }

    const userIds = [
      review.started_by_user_id,
      review.analysis_finalized_by_user_id,
      review.finalized_by_user_id,
      review.analysis_owner_user_id
    ].filter(Boolean);
    let userMap = {};
    if (userIds.length) {
      const ur = await db.query(
        'SELECT id, name FROM users WHERE id = ANY($1::int[])',
        [userIds]
      );
      userMap = Object.fromEntries(ur.rows.map((u) => [u.id, u.name]));
    }
    const logs = await db.query(`
      SELECT l.*, u.name AS actor_name FROM tender_rp_review_log l
      LEFT JOIN users u ON u.id = l.actor_user_id
      WHERE l.review_id = $1 ORDER BY l.created_at DESC LIMIT 100
    `, [review.id]);
    const collabs = await db.query(`
      SELECT c.*, u.name AS pm_name FROM tender_rp_review_collaborators c
      JOIN users u ON u.id = c.pm_user_id
      WHERE c.review_id = $1 AND c.revoked_at IS NULL
    `, [review.id]);
    let estimate_file = null;
    let report_file = null;
    let tkp_file = null;
    if (review.estimate_file_id) {
      const ef = await db.query(
        'SELECT id, original_name, filename, download_url, size, mime_type, created_at FROM documents WHERE id = $1',
        [review.estimate_file_id]
      );
      estimate_file = ef.rows[0] || null;
    }
    if (review.report_file_id) {
      const rf = await db.query(
        'SELECT id, original_name, filename, download_url, size, mime_type, created_at FROM documents WHERE id = $1',
        [review.report_file_id]
      );
      report_file = rf.rows[0] || null;
    }
    if (review.tkp_file_id) {
      const tf = await db.query(
        'SELECT id, original_name, filename, download_url, size, mime_type, created_at FROM documents WHERE id = $1',
        [review.tkp_file_id]
      );
      tkp_file = tf.rows[0] || null;
    }
    // Документы тендера (ТЗ, чертежи, паспорта, что ТО приложил при заведении карточки).
    // Их раньше не было в ответе — РП не видел и не мог скачать (D-187). Исключаем:
    //   * типы рп-контура (rp_estimate/rp_report/rp_tkp) — они и так приходят как *File-поля;
    //   * сами файлы сметы/ТКП/отчёта (по id и по имени) — иначе «Смета» и «ТКП» дублировались
    //     в блоке «Документы тендера» (нашёл L3-верификатор: tender 2052).
    const linkedFileIds = [review.estimate_file_id, review.report_file_id, review.tkp_file_id]
      .filter((v) => v != null);
    const linkedNames = [estimate_file, report_file, tkp_file]
      .filter(Boolean)
      .map((f) => String(f.original_name || '').trim().toLowerCase())
      .filter(Boolean);
    const tenderFilesRes = await db.query(`
      SELECT id, original_name, download_url, size, mime_type, type, created_at
      FROM documents
      WHERE tender_id = $1
        AND COALESCE(type,'') NOT IN ('rp_estimate','rp_report','rp_tkp','ocr-extract')
        AND NOT (id = ANY($2::int[]))
        AND lower(btrim(COALESCE(original_name,''))) <> ALL($3::text[])
      ORDER BY created_at DESC
      LIMIT 100
    `, [tenderId, linkedFileIds, linkedNames]);
    const tenderFiles = [];
    const seenTenderFiles = new Set();
    for (const f of tenderFilesRes.rows) {
      const key = `${String(f.original_name || '').trim().toLowerCase()}|${f.type || ''}`;
      if (seenTenderFiles.has(key)) continue;
      seenTenderFiles.add(key);
      tenderFiles.push(f);
    }
    const enriched = enrichReviewRow(review, userMap);
    // ── Данные анализа для проверяющего (21.11.2026) ─────────────────────
    // `enrichReviewRow` отдавал только `rj.analysis_snapshot`, который пишется
    // в момент закрытия анализа. Пока анализ не закрыт, снимка нет вовсе —
    // и ТО видел пустой блок «Объёмы, бригада и сроки» (проверено на #2187:
    // 5 позиций у РП, 0 у ТО). Отдаём текущий `report_json` как снимок:
    // проверяющему нужны объёмы и состав, а не статус.
    if (!enriched.analysis_snapshot) {
      const rj = parseReportJson(review.report_json) || {};
      enriched.analysis_snapshot = {
        decision: review.decision,
        feasibility: rj.feasibility,
        competition: rj.competition,
        price_range_min: rj.price_range_min,
        price_range_max: rj.price_range_max,
        summary: rj.summary,
        volume_summary: rj.volume_summary || '',
        risks: rj.risks,
        recommendation: rj.recommendation,
        // Данные, по которым считали деньги: без них проверяющему нечего
        // смотреть — только текст.
        dv_positions: Array.isArray(rj.dv_positions) ? rj.dv_positions : [],
        analysis_crew: rj.analysis_crew || null,
        tech_json: rj.tech_json || null,
        mtr: Array.isArray(rj.mtr) ? rj.mtr
          : (Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions : []),
        visit_plan: rj.visit_plan || null,
        trip_count: rj.trip_count != null ? rj.trip_count : null,
        duration_days: rj.duration_days != null ? rj.duration_days : null,
        cost_without_vat: rj.cost_without_vat != null ? rj.cost_without_vat : null,
        // Категория объекта: без неё в карточке закрытого анализа не видно,
        // по какой ставке считаются деньги (22.11.2026).
        site_category: rj.site_category || null,
        site_category_by_mimir: rj.site_category_by_mimir === true,
        site_category_reason: rj.site_category_reason || null,
        questions_for_customer: Array.isArray(rj.questions_for_customer) ? rj.questions_for_customer : [],
        finalized_at: review.analysis_finalized_at,
        finalized_by_name: review.analysis_finalized_by_name || ''
      };
    }
    if (review.analysis_owner_user_id) {
      enriched.analysis_owner_name = userMap[review.analysis_owner_user_id] || null;
    }
    // Дата реального закрытия из лога — для тона дедлайна в архиве/read-only.
    try {
      const closedRes = await db.query(`
        SELECT COALESCE(
          (SELECT MAX(l.created_at) FROM tender_rp_review_log l
            WHERE l.review_id = $1 AND l.action = 'finalize'),
          (SELECT MAX(l.created_at) FROM tender_rp_review_log l
            WHERE l.review_id = $1 AND l.action = 'finalize_analysis'),
          $2::timestamptz,
          $3::timestamptz
        ) AS closed_at
      `, [review.id, review.analysis_finalized_at || null, review.updated_at || null]);
      enriched.closed_at = closedRes.rows[0]?.closed_at || null;
    } catch (_) {
      enriched.closed_at = review.analysis_finalized_at || review.updated_at || null;
    }
    const rj = parseReportJson(review.report_json);
    const thread_unread = await loadThreadUnreadCount(db, tenderId, userId);
    const tenderRow = await db.query(`
      SELECT t.id, t.customer_name, t.tender_title, t.tender_price, t.docs_deadline,
             t.registry_status, t.purchase_url, t.calculator_user_id, t.created_by,
             cb.name AS created_by_name,
             calc.name AS calculator_user_name
      FROM tenders t
      LEFT JOIN users cb ON cb.id = t.created_by
      LEFT JOIN users calc ON calc.id = t.calculator_user_id
      WHERE t.id = $1
    `, [tenderId]);
    const tender = tenderRow.rows[0] || null;

    // Self-heal осиротевшего просчёта: дежурный РП, открывший карточку, становится владельцем.
    try {
      review = await ensureCalcOwner(db, { review, tender, duty, actorUserId: userId, log: request.log });
    } catch (_) { /* ignore */ }

    const { phase, ownerUserId } = await resolveFinalOwner(db, review, tender, duty?.pm_user_id);
    const isFinalOwner = ownerUserId != null && Number(ownerUserId) === userId;
    const isToRole = ['TO', 'HEAD_TO'].includes(userRole);
    const isWide = ['ADMIN', 'HEAD_PM', 'HEAD_TO', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(userRole);

    let my_draft = null;
    let team_drafts = [];
    try {
      const rawMine = await getMyDraft(db, review.id, userId, phase);
      my_draft = rawMine ? await enrichDraft(db, rawMine) : null;
      // TO sees team drafts only via history labels — not full content in main payload
      if (!isToRole || isWide || isFinalOwner || await isCollaborator(db, tenderId, userId) || (duty && Number(duty.pm_user_id) === userId)) {
        if (!isToRole || isWide) {
          const rawTeam = await listTeamDrafts(db, review.id, phase, { excludeAuthorId: userId });
          team_drafts = await Promise.all(rawTeam.map((d) => enrichDraft(db, d)));
          // Strip draft_json content for pure TO (not wide) — only meta
          if (isToRole && !isWide) {
            team_drafts = team_drafts.map((d) => ({
              id: d.id,
              author_user_id: d.author_user_id,
              author_name: d.author_name,
              phase: d.phase,
              status: d.status,
              updated_at: d.updated_at,
              has_estimate: !!d.estimate_file_id,
              has_report: !!d.report_file_id
            }));
          }
        } else {
          const rawTeam = await listTeamDrafts(db, review.id, phase, { excludeAuthorId: userId });
          team_drafts = await Promise.all(rawTeam.map((d) => enrichDraft(db, d)));
        }
      }
    } catch (err) {
      request.log.warn({ err }, 'rp-review drafts load skipped (migration?)');
    }

    const team_summary = {
      collaborators_count: collabs.rows.length,
      drafts_count: team_drafts.length + (my_draft ? 1 : 0),
      ready_count: [my_draft, ...team_drafts].filter((d) => d && d.status === 'ready').length
    };

    return {
      review: enriched,
      tender,
      // Снимок берём из enriched: он собирается выше, если анализа ещё нет
      // или готового снимка не было (ТО видел пустые объёмы — 21.11.2026).
      // `rj` здесь — исходный report_json и снимка в нём может не быть.
      analysis_snapshot: enriched.analysis_snapshot || rj.analysis_snapshot || null,
      logs: logs.rows,
      collaborators: collabs.rows,
      estimate_file,
      report_file,
      tkp_file,
      tender_files: tenderFiles,
      // Порог согласования директора — из settings, чтобы фронт не хардкодил 10 млн (D-185).
      director_threshold: await getDirectorThreshold(db),
      thread_unread,
      phase,
      final_owner_user_id: ownerUserId,
      final_owner_name: ownerUserId ? (userMap[ownerUserId] || (Number(tender?.calculator_user_id) === ownerUserId ? tender?.calculator_user_name : null) || null) : null,
      is_final_owner: isFinalOwner || isWide,
      is_real_final_owner: isFinalOwner,
      can_finalize: (isFinalOwner || isWide) && !review.is_final,
      my_draft,
      team_drafts,
      team_summary
    };
  });

  /**
   * POST /:id/rp-review/calc-plan — план по позициям карточки, без сессии.
   *
   * Нужен, когда анализ вёл дежурный РП или он уже закрыт: своей сессии у
   * текущего пользователя нет, а цифры по срокам нужны. Смету и решение
   * не трогаем — считаем только план и возвращаем, запись делает фронт
   * обычным PUT.
   */
  fastify.post('/:id/rp-review/calc-plan', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const positions = request.body && Array.isArray(request.body.positions)
      ? request.body.positions : [];
    if (!positions.length) {
      return reply.code(400).send({ ok: false, error: 'Нет позиций для плана' });
    }
    try {
      const workNorms = require('../services/work-norms');
      const stagesAi = require('../services/mimir-tender-stages-ai');
      const aiProvider = require('../services/ai-provider');
      const catalog = await workNorms.loadCatalog(db);

      const normLines = [];
      for (const p of positions) {
        if (p.norm && p.norm.code) {
          normLines.push(`${p.name}: ${p.norm.code} → ${p.norm.work_days ?? '—'} сут`);
        } else {
          normLines.push(`${p.name}: нормы нет — нужна оценка с обоснованием`);
        }
      }

      const win = request.body && request.body.date_window != null
        ? Number(request.body.date_window) : null;
      // ── Заявленное число выездов из карточки (02.12.2026) ───────────────
      // Роут считал план только по позициям и не передавал `trip_count`,
      // поэтому генератор брал 1: «5 выездов» из карточки терялись, и
      // просчёт считал дорогу за один приезд. Число берём из карточки —
      // это решение РП про деньги, а не производная от позиций.
      const reviewRow = await db.query(
        'SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1',
        [request.params.id]
      );
      const rjNow = parseReportJson(reviewRow.rows[0] && reviewRow.rows[0].report_json) || {};
      const vpNow = rjNow.visit_plan || {};
      const declaredTrips = Math.max(
        Math.round(Number(request.body && request.body.trip_count) || 0),
        Math.round(Number(vpNow.trip_count) || 0),
        Math.round(Number(rjNow.trip_count) || 0),
        Array.isArray(vpNow.visits) ? vpNow.visits.length : 0
      );
      const gen = await stagesAi.generateCalcPlan({
        aiProvider,
        positions: positions.map((p) => Object.assign({}, p, {
          norm: p.norm || null,
          category_code: p.category_code,
          method_code: p.method_code
        })),
        normPreviewMd: normLines.join('\n'),
        workersMd: '',
        dateWindow: win,
        // Число выездов — из карточки, чтобы план не считал один приезд.
        // Сервис читает `tripCount` (camelCase), не `trip_count`.
        tripCount: declaredTrips || 1,
        visits: Array.isArray(vpNow.visits) ? vpNow.visits : null,
        // Хардкод «2 поста» занижал параллельность на объектах, где реально
        // 3–6 фронтов (тендер 2138: 3 аппарата ГДО). Берём из плана позиций,
        // а если его нет — не ограничиваем сверху числом 2.
        maxParallelPosts: (() => {
          const fronts = positions.reduce((s, p) => {
            if (Array.isArray(p.objects) && p.objects.length) {
              return s + p.objects.reduce((a, o) => a + (Number(o && o.qty) || 0), 0);
            }
            return s + (Number(p.objects_count) || 0);
          }, 0);
          return fronts > 0 ? Math.min(fronts, 12) : null;
        })()
      });
      if (!gen.ok) return reply.code(502).send({ ok: false, error: gen.error });
      return { ok: true, plan: gen.plan, model: gen.model, catalog_size: (catalog.rates || []).length };
    } catch (e) {
      request.log.error({ err: e }, 'rp-review/calc-plan failed');
      return reply.code(500).send({ ok: false, error: e.message });
    }
  });

  fastify.put('/:id/rp-review', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    const collab = await isCollaborator(db, tenderId, userId);
    // customer_name / tender_title / docs_deadline / registry_no нужны дайджесту:
    // раньше SELECT тянул только calculator_* → в письмо уходила заглушка «Тендер»
    // (утренний дайджест 23.11.2026: 8 строк «Тендер» в блоке «готовы к просчёту»).
    const tenderRow = await db.query(
      `SELECT calculator_user_id, calculator_kind, registry_status,
              customer_name, tender_title, docs_deadline, registry_no
         FROM tenders WHERE id = $1`,
      [tenderId]
    );
    const tender = tenderRow.rows[0];
    const userRole = request.user.role || '';
    const isWide = ['ADMIN', 'HEAD_TO', 'HEAD_PM'].includes(userRole);

    let review = await ensureReview(db, tenderId, userId);
    const b = request.body || {};

    // Self-heal осиротевшего просчёта ДО проверки прав: дежурный становится владельцем,
    // иначе PUT отбивается «Полный просчёт ведёт назначенный РП» и карточку не сдвинуть.
    try {
      review = await ensureCalcOwner(db, { review, tender, duty, actorUserId: userId, log: request.log });
    } catch (_) { /* ignore */ }
    const isCalc = Number(tender && tender.calculator_user_id) === userId;

    // Optimistic lock до любых мутаций — иначе ensureAnalysisOwner ломает токен
    if (b.expected_updated_at && review.updated_at) {
      const cur = new Date(review.updated_at).toISOString();
      const exp = new Date(b.expected_updated_at).toISOString();
      if (cur !== exp) {
        return reply.code(409).send({
          error: 'Отчёт изменился у другого пользователя. Обновите форму и повторите.',
          code: 'REVIEW_CONFLICT',
          updated_at: review.updated_at
        });
      }
    }

    const isParticipant = await isReviewParticipant(db, tenderId, userId);

    try {
      // При записи дежурный/считающий/участник может стать analysis_owner, если ещё не назначен
      review = await ensureAnalysisOwner(db, review, userId, duty?.pm_user_id, {
        allowActorFallback: !!(isDuty || isCalc || isParticipant)
      });
    } catch (_) { /* ignore */ }
    if (review.is_final) {
      return reply.code(409).send({ error: 'Отчёт уже закрыт' });
    }

    const { ownerUserId, phase: ownerPhase } = await resolveFinalOwner(db, review, tender, duty?.pm_user_id);
    const isRealOwner = ownerUserId != null && Number(ownerUserId) === userId;
    // Текущий дежурный всегда может закрыть открытый анализ (handoff при смене смены).
    const isFinalOwner = isRealOwner || isWide
      || (ownerPhase === 'analysis' && isDuty && !review.analysis_finalized_at);

    const isFinal = !!b.finalize;
    const analysisOpen = !review.analysis_finalized_at;
    // Пока анализ открыт — общий отчёт правят дежурный, участник, collab, wide
    const canSharedAnalysisEdit = analysisOpen
      && (isDuty || isParticipant || collab || isWide || isCalc);

    if (isFinal) {
      if (!isFinalOwner) {
        return reply.code(403).send({
          error: 'Вы готовите личный черновик. Сохраняйте через «Мой черновик». Закрыть анализ/отчёт может только хозяин фазы.',
          use_my_draft: true
        });
      }
    } else if (!canSharedAnalysisEdit && !isFinalOwner) {
      return reply.code(403).send({
        error: 'Вы готовите личный черновик. Сохраняйте через «Мой черновик». Закрыть анализ/отчёт может только хозяин фазы.',
        use_my_draft: true
      });
    }

    // ADMIN/HEAD пишет чужой финал — только с явным override_as_admin
    // (для совместного редактирования открытого анализа override не нужен)
    if (isWide && !isRealOwner && ownerUserId && !b.override_as_admin) {
      if (isFinal || !canSharedAnalysisEdit) {
        return reply.code(403).send({
          error: 'Вы не хозяин фазы. Подтвердите перезапись финального отчёта.',
          need_override: true,
          final_owner_user_id: ownerUserId
        });
      }
    }

    let report_json = b.report_json !== undefined ? b.report_json : review.report_json;
    if (typeof report_json === 'string') {
      try { report_json = JSON.parse(report_json); } catch (_) { report_json = {}; }
    }
    const rj = parseReportJson(report_json);
    // Режим берём из тела, если он там явно указан, иначе из сохранённого
    // отчёта. Дефект 07.11: после первой неудачной попытки в report_json
    // оставался mode='calc', и закрыть АНАЛИЗ было уже невозможно —
    // эндпоинт требовал цену и смету («Для финализации «подаём» нужна
    // цена или смета»), хотя РП закрывал именно анализ.
    const mode = (b.mode === 'analysis' || b.mode === 'calc') ? b.mode : (rj.mode || 'calc');

    // Суть, выполнимость и объёмы анализ сохраняет в состоянии этапа
    // (tkp_quick_sessions.stage_state), а не в report_json. Дефект 07.11:
    // проверка финализации читала только rj и отвечала «укажите суть»,
    // хотя суть уже была сформирована Мимиром и лежала в состоянии.
    try {
      const stageRow = await db.query(
        `SELECT stage_state FROM tkp_quick_sessions
          WHERE tender_id = $1 AND stage_state IS NOT NULL
          ORDER BY id DESC LIMIT 1`, [request.params.id]);
      const st = (stageRow.rows[0] && stageRow.rows[0].stage_state) || {};
      for (const k of ['summary', 'volume_summary', 'feasibility', 'feasibility_note',
        'competition', 'risks', 'decision_recommend', 'questions_for_customer', 'schedule',
        // 01.12.2026: разбор по инженерным вопросам (что за работа, где, когда,
        // чем, каким оборудованием, какая квалификация). Без этих ключей
        // карточка РП теряла половину разбора, хотя модель её написала.
        'work_summary', 'place', 'timeline', 'technology', 'equipment',
        'qualification', 'customer', 'basis_estimates', 'commercial_terms',
        'documents_read', 'data_gaps',
        // Диагностика полноты разбора: без неё в карточке не видно, что модель
        // прочитала половину ведомости. Копируем в отчёт тем же проходом.
        'incomplete', 'incomplete_note', 'expected_rows', 'found_positions',
        'valid_positions', 'generation_rounds', 'review_hint', 'source_positions_count']) {
        const v = st[k];
        const empty = rj[k] == null || (typeof rj[k] === 'string' && !rj[k].trim());
        if (empty && v != null && v !== '') rj[k] = v;
      }
    } catch (e) {
      request.log.warn({ err: e }, 'не удалось подтянуть суть анализа из состояния этапа');
    }
    const decision = b.decision || review.decision;

    if (review.analysis_finalized_at && mode === 'calc') {
      const canEditCalc = isCalc || collab || isWide || ['HEAD_PM'].includes(userRole);
      if (!canEditCalc) {
        return reply.code(403).send({
          error: 'Полный просчёт ведёт назначенный РП. Дождитесь назначения от ТО.'
        });
      }
    } else if (!canSharedAnalysisEdit && !isDuty && !collab && !isCalc && !isWide && !isParticipant) {
      return reply.code(403).send({ error: 'Нет доступа к редактированию отчёта' });
    }

    if (review.analysis_finalized_at && mode === 'analysis') {
      return reply.code(409).send({ error: 'Анализ уже закрыт. Откройте вкладку «Просчёты» для полного просчёта.' });
    }

    if (isFinal && !isRealOwner && !isWide) {
      return reply.code(403).send({
        error: ownerPhase === 'analysis'
          ? 'Закрыть анализ может только хозяин анализа (дежурный / инициатор)'
          : 'Закрыть отчёт может только назначенный считающий'
      });
    }

    if (isFinal && decision === 'submit') {
      if (mode === 'analysis') {
        if (!String(rj.summary || '').trim()) {
          return reply.code(400).send({ error: 'Для финализации укажите «Суть для ТО»' });
        }
        if (!rj.feasibility) {
          return reply.code(400).send({ error: 'Укажите выполнимость (да / условно / нет)' });
        }
      } else if (!b.work_price && !review.work_price && !review.estimate_file_id && !b.estimate_file_id) {
        return reply.code(400).send({ error: 'Для финализации «подаём» нужна цена или смета' });
      } else {
        const tkpId = b.tkp_file_id || review.tkp_file_id;
        if (!tkpId) {
          return reply.code(400).send({ error: 'Приложите ТКП к отчёту просчёта' });
        }
      }
    }

    const report_kind = b.report_kind || review.report_kind || (decision === 'reject' ? 'reject' : 'work');
    const work_price = b.work_price !== undefined ? b.work_price : review.work_price;
    const missing_info_flags = b.missing_info_flags || review.missing_info_flags;

    let registry_status = null;
    let setFinal = false;
    let analysisFinalizedAt = review.analysis_finalized_at;
    let analysisFinalizedBy = review.analysis_finalized_by_user_id;
    let logAction = isFinal ? 'finalize' : 'save_draft';
    let notifyToAt = review.to_notify_at;
    let directorReviewStatus = review.director_review_status || null;
    let directorNotifyAt = review.director_notify_at || null;
  // Канон D-173: `work_price` — цена БЕЗ НДС. Пару пишем согласованно, иначе получаем
  // «полу-легаси» строку, которую `resolveWorkPrice` прочитает по заниженной ветке:
  //  • цена в запросе задана → это НОВАЯ запись в каноне: `work_price_ex_vat = work_price`;
  //  • клиент явно прислал legacy-пару (ex_vat строго меньше цены) → сохраняем как есть,
  //    чтобы исторические карточки 2025 г. не удвоили цену от одной перезаписи;
  //  • цену не меняют → `null`: SQL оставляет прежнее значение (COALESCE).
  // Раньше ветка `reject`/`save_draft` не трогала `work_price_ex_vat` вовсе, и он оставался
  // NULL/устаревшим (нашёл L3-верификатор, 16.09).
  let workPriceExVat = null;
  if (b.work_price !== undefined && Number(work_price) > 0) {
    const wpNum = Number(work_price);
    const explicitEx = Number(b.work_price_ex_vat);
    workPriceExVat = Number.isFinite(explicitEx) && explicitEx > 0 && explicitEx < wpNum ? explicitEx : wpNum;
  } else {
    workPriceExVat = computeWorkPriceExVat(work_price, review.work_price_ex_vat);
  }
  let pendingDirector = false;
  let approvalRecipients = null;

  // Техплан: форма может прислать его явно (вкладка «Бригада и МТР»),
  // иначе собираем из сметы — чтобы карточки ТО/анализа не отставали.
  let techJsonPatch = null;
  try {
    const techSvc = require('../services/rp-tech-plan');
    if (b.tech_json && typeof b.tech_json === 'object') {
      techJsonPatch = JSON.stringify(Object.assign({}, b.tech_json, {
        filled_by: b.tech_json.filled_by || 'rp',
        updated_at: new Date().toISOString()
      }));
    } else if (report_json && report_json.asgard_smeta) {
      const sm = report_json.asgard_smeta;
      const plan = {
        schedule: sm.schedule || {},
        crew: Array.isArray(sm.crew) ? sm.crew : [],
        mtr: Array.isArray(sm.mtr) ? sm.mtr : [],
        man_hours_total: (sm.totals && sm.totals.man_hours != null) ? sm.totals.man_hours : null,
        filled_by: 'rp',
        updated_at: new Date().toISOString()
      };
      if (techSvc.hasContent(plan)) techJsonPatch = JSON.stringify(plan);
    }
  } catch (_) { /* техплан — обогащение, не блокер сохранения */ }

    if (isFinal && mode === 'analysis') {
      // D-203: анализ нельзя закрыть без заполненного чек-листа (10 базовых вопросов).
      const checklistSvc = require('../services/analysis-checklist');
      const clRow = await db.query(
        'SELECT answers FROM tender_analysis_checklists WHERE tender_id = $1',
        [tenderId]
      );
      const clTemplate = await checklistSvc.getTemplate(db);
      const clCheck = checklistSvc.validateAnswers(clTemplate, clRow.rows[0]?.answers || {});
      if (!clCheck.ok) {
        return reply.code(400).send({
          error: 'Заполните чек-лист анализа перед закрытием',
          code: 'CHECKLIST_REQUIRED',
          missing: clCheck.missing
        });
      }
      const userName = request.user.name || '';
      if (decision === 'reject') {
        // Не кидаем в архив сразу: ТО видит «не подаём» в активном реестре и сам жмёт «В архив».
        // Анализ при этом ЗАКРЫТ — иначе рейтинг/фаза считают отказ «брошенным».
        setFinal = true;
        registry_status = null;
        analysisFinalizedAt = new Date();
        analysisFinalizedBy = userId;
        notifyToAt = new Date();
        logAction = 'finalize_reject';
        // ── Snapshot и при отказе (15.12.2026) ───────────────────────────
        // ДЕФЕКТ: здесь стояло `report_json = { ...rj, mode: 'analysis' }`,
        // то есть snapshot НЕ создавался вовсе. Карточка читает решение из
        // `analysis_snapshot` (или из плоских полей), а их при отказе не
        // было — поэтому РП видел старое «Рекомендация: подаём» Мимира и не
        // видел своей причины отказа. Воспринималось как «решение не
        // применилось».
        //
        // Теперь фиксируем и решение, и совет Мимира, и причину — на карточке
        // один главный вердикт (решение РП), совет вторичен.
        const rejectSnapshot = buildAnalysisSnapshot(
          Object.assign({}, rj, {
            reject_reason: b.reject_reason || b.reject_comment || b.comment || rj.reject_reason || ''
          }),
          decision, userId, userName
        );
        report_json = {
          ...rj,
          mode: 'analysis',
          analysis_snapshot: rejectSnapshot,
          decision: 'reject',
          reject_reason: rejectSnapshot.reject_reason,
          analysis_finalized_at: rejectSnapshot.finalized_at
        };
      } else {
        const snapshot = buildAnalysisSnapshot(rj, decision, userId, userName);
        // Цепочка «анализ → просчёт»: структурную смету (`asgard_smeta`), собранную Мимиром
        // на анализе, переносим через `...rj` в фазу calc — иначе просчёт сеет дефолтный скелет
        // и показывает одну и ту же сумму у всех карточек (никакого «ручного» копирования нет).
        report_json = {
          ...rj,
          mode: 'calc',
          analysis_snapshot: snapshot,
          scope: rj.scope || '',
          duration_days: rj.duration_days ?? null,
          resources: rj.resources || '',
          questions_for_customer: rj.questions_for_customer || []
        };
        // Смета из анализа: если Мимир её уже собрал — берём как есть.
        // Если нет — собираем здесь из плана просчёта (calc.positions).
        // Дефект 07.11: asgard_smeta создавался ТОЛЬКО в mimir-apply, а
        // закрытие анализа шло другим путём. В итоге в report_json лежал
        // mode='calc' без asgard_smeta, и модалка просчёта писала
        // «Смета не рассчитана. В карточке нет расчёта из анализа» —
        // при том что анализ был закрыт и позиции посчитаны.
        let smeta = rj.asgard_smeta || null;
        if (!smeta) {
          try {
            smeta = await buildSmetaFromStage(db, tenderId, rj, request);
          } catch (e) {
            request.log.warn({ err: e.message }, 'смета из анализа не собрана');
          }
        }
        if (smeta) report_json.asgard_smeta = smeta;
        setFinal = false;
        analysisFinalizedAt = new Date();
        analysisFinalizedBy = userId;
        logAction = 'finalize_analysis';
        notifyToAt = new Date();
      }
    } else if (isFinal) {
      setFinal = true;
      notifyToAt = new Date();
      // Без закрытого анализа is_final=true даёт зомби: API «отчёт закрыт»,
      // а напоминалки/фаза анализа смотрят analysis_finalized_at → вечный черновик.
      if (!analysisFinalizedAt) {
        analysisFinalizedAt = new Date();
        analysisFinalizedBy = userId;
      }
      if (decision === 'reject') {
        // Аналогично: финальный отказ РП → рекомендация ТО, не авто-архив.
        registry_status = null;
        logAction = 'finalize_reject';
      } else if (decision === 'submit') {
        const threshold = await getDirectorThreshold(db);
        // Канон: `workPriceExVat` уже посчитан выше (цена без НДС) — и он же уходит
        // в `work_price_ex_vat`, так что порог и запись в БД не могут разъехаться.
        //
        // D-342 (23.10.2026, требование заказчика): до порога согласование НЕ нужно
        // вовсе; свыше порога — только если РП сам запросил (галочка «отправить на
        // согласование»). Раньше порог был жёстким триггером: выше 10 млн согласование
        // навязывалось, а без получателей эндпоинт отвечал 400 — отказаться было нельзя.
        const aboveThreshold = needsDirectorApproval(workPriceExVat, threshold);
        const wantsApproval = b.request_director_approval === true;
        if (aboveThreshold && wantsApproval) {
          approvalRecipients = normalizeApprovalRecipients(b.approval_recipients);
          if (!approvalRecipients) {
            return reply.code(400).send({
              error: 'Выберите хотя бы одного получателя согласования (ген. директор / развитие / коммерческий / рук. ТО)'
            });
          }
          directorReviewStatus = 'pending';
          directorNotifyAt = new Date();
          pendingDirector = true;
        } else {
          // Ниже порога — согласование не требуется. Выше порога, но галочки нет —
          // РП решил не отправлять, идём дальше без согласования.
          registry_status = 'готовим';
        }
      }
      report_json = { ...rj, mode: 'calc' };
    }

    // Explicit casts on every $1 use — without them Postgres fails with
    // "inconsistent types deduced for parameter $1" (varchar vs text) when
    // the same param is assigned to a varchar column AND compared to a text literal.
    const expectedAt = b.expected_updated_at
      ? new Date(b.expected_updated_at)
      : null;
    const expectedAtValid = expectedAt && Number.isFinite(expectedAt.getTime()) ? expectedAt : null;
    let r;
    try {
      r = await db.query(`
        UPDATE tender_rp_reviews SET
          decision = $1::varchar,
          report_kind = $2,
          report_json = $3,
          missing_info_flags = $4,
          work_price = $5,
          estimate_file_id = COALESCE($6, estimate_file_id),
          tkp_file_id = COALESCE($13, tkp_file_id),
          is_final = $7,
          analysis_finalized_at = COALESCE($8, analysis_finalized_at),
          analysis_finalized_by_user_id = COALESCE($9, analysis_finalized_by_user_id),
          started_by_user_id = COALESCE(started_by_user_id, $10),
          analysis_started_at = COALESCE(analysis_started_at, NOW()),
          finalized_by_user_id = CASE WHEN $7 THEN $10 ELSE finalized_by_user_id END,
          calculator_user_id = CASE
            WHEN $7 AND $1::text = 'submit' THEN $10
            ELSE calculator_user_id
          END,
          to_notify_at = COALESCE($12, to_notify_at),
          director_review_status = COALESCE($14, director_review_status),
          director_notify_at = COALESCE($15, director_notify_at),
          work_price_ex_vat = COALESCE($16, work_price_ex_vat),
          -- Техплан: если форма его прислала — пишем как есть; иначе собираем из
          -- сметы (crew/mtr/schedule), чтобы после правки просчёта он не отставал.
          tech_json = COALESCE($18::jsonb, tech_json),
          updated_at = NOW()
        WHERE tender_id = $11
          -- JSON/JS Date only has ms; PG NOW() keeps µs → exact '=' never matches after round-trip
          AND ($17::timestamptz IS NULL
               OR date_trunc('milliseconds', updated_at)
                  = date_trunc('milliseconds', $17::timestamptz))
        RETURNING *
      `, [
        decision, report_kind, JSON.stringify(report_json),
        missing_info_flags, work_price, b.estimate_file_id || null,
        setFinal, analysisFinalizedAt, analysisFinalizedBy,
        userId, tenderId, notifyToAt,
        b.tkp_file_id || null,
        directorReviewStatus,
        directorNotifyAt,
        workPriceExVat,
        expectedAtValid,
        techJsonPatch
      ]);
    } catch (err) {
      request.log.error({ err }, 'rp-review save failed');
      return reply.code(500).send({ error: err.message || 'Ошибка сохранения отчёта' });
    }
    if (!r.rows[0]) {
      return reply.code(409).send({
        error: 'Отчёт изменился у другого пользователя. Обновите форму и повторите.',
        code: 'REVIEW_CONFLICT'
      });
    }

    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: userId,
      action: logAction,
      payload: { decision, report_kind, mode }
    });

    if (logAction === 'finalize_analysis' && decision !== 'reject') {
      // Анализ закрыт «подаём»: по умолчанию просчёт сразу за дежурным РП — тот же
      // человек продолжает, без ручного назначения. Если дежурный не назначен,
      // остаётся актор.
      //
      // ТО «считаю сам» (D-537): если карточку ведёт ТО (`calculator_kind='to'`),
      // закрытие анализа НЕ должно переводить просчёт на дежурного РП. Иначе ТО
      // проработал тендер, а владельцем встаёт дежурный — просчёт уходит ЕМУ.
      // Наружу это выглядело как «хосе нажал считаю сам, посчитал — а просчёт за мной».
      //
      // Карточку ТО НЕ ПЕРЕХВАТЫВАЕМ, если она уже помечена `kind='to'` и за ней есть
      // хозяин-ТО (или её закрывает сам ТО/HEAD_TO). Это закрывает и подмену при болезни
      // (карточку закрывает другой ТО), и ADMIN-override: владелец-ТО сохраняется.
      // Признак строится на `kind` + владельце + роли, а не только на «владелец = я»:
      // `calculator_user_id` ставит назначение считающего ПОЗЖЕ (после анализа),
      // а «Анализирую сам» пишет только `kind`.
      const alreadyToOwned = !!tender && tender.calculator_kind === 'to'
        && Number(tender.calculator_user_id) > 0;
      const isToActor = ['TO', 'HEAD_TO'].includes(userRole);
      const keepToOwner = !!tender && tender.calculator_kind === 'to'
        && (alreadyToOwned || isToActor);

      let ownerId;
      if (keepToOwner) {
        // Владельца-ТО сохраняем; если его ещё нет (kind='to' без владельца, закрывает ТО) —
        // закрепляем актора. Пишем в ОБЕ таблицы: иначе `tender_rp_reviews.calculator_user_id`
        // останется NULL, и реестр покажет «считает дежурный РП».
        ownerId = alreadyToOwned ? Number(tender.calculator_user_id) : Number(userId);
        await db.query(`
          UPDATE tenders SET calculator_user_id = $1, calculator_kind = 'to', updated_at = NOW()
          WHERE id = $2
        `, [ownerId, tenderId]);
        await db.query(`
          UPDATE tender_rp_reviews SET calculator_user_id = $1, updated_at = NOW()
          WHERE tender_id = $2
        `, [ownerId, tenderId]);
      } else {
        ownerId = (duty && duty.pm_user_id) ? Number(duty.pm_user_id) : Number(userId);
        await db.query(`
          UPDATE tenders SET calculator_user_id = $1, calculator_kind = 'pm', updated_at = NOW()
          WHERE id = $2
        `, [ownerId, tenderId]);
        await db.query(`
          UPDATE tender_rp_reviews SET calculator_user_id = $1, updated_at = NOW()
          WHERE tender_id = $2
        `, [ownerId, tenderId]);
      }

      // ── Событие в единый дайджест ────────────────────────────────────────
      // Раньше об этом слалось отдельное письмо в момент закрытия. Теперь
      // событие копится в очереди и уходит одним дайджестом в окно 09–10
      // или 17–18 МСК. Ошибку не пробрасываем: бизнес-операция важнее.
      try {
        const digestRunner = require('../services/tender-digest-runner');
        const { cleanName } = require('../lib/clean-name');
        // Как в stale-cron: заказчик понятнее предмета; без названия — null,
        // а не «Тендер» (заглушку рисует только шаблон письма).
        const titleRaw = (tender && (tender.customer_name || tender.tender_title)) || null;
        const title = titleRaw
          ? String(cleanName(titleRaw) || titleRaw).slice(0, 200)
          : null;
        await digestRunner.enqueueEvent(db, {
          kind: 'analysis',
          tender_id: Number(tenderId),
          title,
          deadline: tender && tender.docs_deadline ? tender.docs_deadline : null,
          payload: {
            decision,
            owner: ownerId,
            tender_no: tender && tender.registry_no != null ? String(tender.registry_no) : null
          }
        });
      } catch (e) {
        request.log.warn({ err: e }, '[digest] анализ не поставлен в очередь');
      }
    } else if (mode === 'calc' && logAction !== 'finalize_analysis') {
      await syncCalculatorActor(db, tenderId, userId, userRole, tender, { isDuty });
    }

    if (registry_status) {
      await applyRegistryStatus(db, tenderId, registry_status, !!analysisFinalizedAt);
    }

    if (notifyToAt && (logAction === 'finalize_analysis' || logAction === 'finalize_reject' || (isFinal && setFinal))) {
      if (pendingDirector) {
        notifyDirectorsOnReviewPending(db, {
          tenderId: parseInt(tenderId, 10),
          actorName: request.user.name || request.user.login,
          workPriceExVat,
          log: request.log
        }).catch(() => {});
        notifyToOnDirectorPending(db, {
          tenderId: parseInt(tenderId, 10),
          actorName: request.user.name || request.user.login,
          log: request.log
        }).catch(() => {});
        try {
          const tenderDirectorMail = require('../services/tender-director-mail');
          // Ждём запись получателей/токенов; SMTP dry_run быстрый. Fire-and-forget ломал адресное согласование.
          await tenderDirectorMail.sendDirectorMail(db, parseInt(tenderId, 10), {
            log: request.log,
            recipients: approvalRecipients
          });
        } catch (e) {
          request.log.warn({ err: e, tenderId }, 'tender director mail failed');
        }
      } else {
        notifyToOnReviewReady(db, {
          tenderId: parseInt(tenderId, 10),
          kind: logAction === 'finalize_analysis' ? 'analysis'
            : (logAction === 'finalize_reject' ? 'reject' : 'report'),
          actorName: request.user.name || request.user.login,
          log: request.log
        }).catch(() => {});
      }
    }

    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    // ── Отдаём ФАКТИЧЕСКИЙ updated_at (21.11.2026) ───────────────────────
    // `RETURNING *` снимался до побочных UPDATE этой же ручки (например
    // `calculator_user_id = ... , updated_at = NOW()` при закрытии анализа).
    // В ответ уходил `updated_at` на 10–15 мс старее, чем в БД, и следующее
    // сохранение с этим токеном получало 409 «Отчёт изменился у другого
    // пользователя» — хотя ничего не менялось. РП видел «Не сохранено».
    let reviewOut = r.rows[0];
    try {
      const fresh = await db.query(
        'SELECT * FROM tender_rp_reviews WHERE id = $1', [reviewOut.id]);
      if (fresh.rows[0]) reviewOut = fresh.rows[0];
    } catch (_) { /* ignore: отдаём то, что есть */ }
    return { review: reviewOut };
  });

  /**
   * POST /:id/rp-review/clear-analysis — обнулить отчёт анализа «с нуля».
   *
   * 03.12.2026: после инцидента с чужим текстом (#2233 → #2234 и др.) РП
   * нужна явная кнопка «стереть и начать заново». Документы тендера и
   * вложения файлов сметы/ТКП не трогаем — только содержимое report_json
   * анализа + tech_json. Закрытый анализ и финальный отчёт — отказ.
   */
  fastify.post('/:id/rp-review/clear-analysis', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    const collab = await isCollaborator(db, tenderId, userId);
    const isParticipant = await isReviewParticipant(db, tenderId, userId);
    const tenderRow = await db.query(
      'SELECT calculator_user_id FROM tenders WHERE id = $1', [tenderId]
    );
    const tender = tenderRow.rows[0];
    const userRole = request.user.role || '';
    const isWide = ['ADMIN', 'HEAD_TO', 'HEAD_PM'].includes(userRole);
    const isCalc = Number(tender && tender.calculator_user_id) === userId;

    let review = await ensureReview(db, tenderId, userId);
    if (review.is_final) {
      return reply.code(409).send({ error: 'Отчёт уже закрыт — очистить нельзя' });
    }
    if (review.analysis_finalized_at) {
      return reply.code(409).send({
        error: 'Анализ уже закрыт. Очистить отчёт можно только до «Закрыть анализ».'
      });
    }

    try {
      review = await ensureAnalysisOwner(db, review, userId, duty?.pm_user_id, {
        allowActorFallback: !!(isDuty || isCalc || isParticipant)
      });
    } catch (_) { /* ignore */ }

    const { ownerUserId, phase: ownerPhase } = await resolveFinalOwner(
      db, review, tender, duty?.pm_user_id
    );
    const isRealOwner = ownerUserId != null && Number(ownerUserId) === userId;
    const canClear = isRealOwner || isWide
      || (ownerPhase === 'analysis' && isDuty)
      || collab || isParticipant || isCalc;
    if (!canClear) {
      return reply.code(403).send({ error: 'Нет прав очистить отчёт анализа' });
    }

    const emptyRj = {
      mode: 'analysis',
      summary: '',
      scope: '',
      risks: '',
      recommendation: '',
      questions_for_customer: [],
      call_questions: [],
      missing_info: [],
      feasibility: '',
      competition: '',
      volume_summary: '',
      history_block: '',
      decision_recommend: '',
      place: '',
      timeline: '',
      technology: '',
      equipment: '',
      qualification: '',
      basis_estimates: '',
      commercial_terms: '',
      data_gaps: '',
      dv_positions: [],
      visit_plan: null,
      trip_count: null,
      visit_mode: null,
      analysis_crew: null,
      tech_json: null,
      mtr: [],
      mtr_suggestions: [],
      schedule: null,
      schedule_days: null,
      norm_summary: null,
      norm_hint: null,
      contact: null,
      incomplete: false,
      incomplete_note: '',
      review_hint: '',
      expected_rows: 0,
      found_positions: 0,
      valid_positions: 0,
      price_range_min: null,
      price_range_max: null,
      cost_without_vat: null,
      duration_days: null,
      resources: '',
      reject_preset: '',
      points: []
    };

    const prevKeys = (() => {
      try {
        const rj = typeof review.report_json === 'string'
          ? JSON.parse(review.report_json || '{}')
          : (review.report_json || {});
        return Object.keys(rj || {}).length;
      } catch (_) { return 0; }
    })();

    const upd = await db.query(`
      UPDATE tender_rp_reviews SET
        report_json = $1::jsonb,
        tech_json = NULL,
        decision = 'pending',
        report_kind = 'work',
        missing_info_flags = '[]'::jsonb,
        updated_at = NOW()
      WHERE id = $2
      RETURNING *
    `, [JSON.stringify(emptyRj), review.id]);

    await writeReviewLog(db, {
      reviewId: review.id,
      tenderId,
      actorUserId: userId,
      action: 'clear_analysis_report',
      payload: { prev_keys: prevKeys, cleared: true }
    });

    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    return { ok: true, review: upd.rows[0] };
  });

  fastify.post('/:id/rp-review/estimate', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    const collab = await isCollaborator(db, tenderId, userId);
    const isParticipant = await isReviewParticipant(db, tenderId, userId);
    const tenderRow = await db.query('SELECT calculator_user_id FROM tenders WHERE id = $1', [tenderId]);
    const tender = tenderRow.rows[0];
    const isWide = ['ADMIN', 'HEAD_TO', 'HEAD_PM'].includes(request.user.role);
    let review = await ensureReview(db, tenderId, userId);
    // Self-heal: осиротевший просчёт забирает дежурный РП (ручное назначение в фазе calc отключено).
    try {
      review = await ensureCalcOwner(db, { review, tender, duty, actorUserId: userId, log: request.log });
    } catch (_) { /* ignore */ }
    const isCalc = Number(tender && tender.calculator_user_id) === userId;
    try {
      review = await ensureAnalysisOwner(db, review, userId, duty?.pm_user_id, {
        allowActorFallback: !!(isDuty || isCalc || isParticipant)
      });
    } catch (_) { /* ignore */ }
    const { ownerUserId } = await resolveFinalOwner(db, review, tender, duty?.pm_user_id);
    const isFinalOwner = (ownerUserId && Number(ownerUserId) === userId) || isWide;
    const calcOwnerless = !!review.analysis_finalized_at
      && !review.calculator_user_id && !Number(tender && tender.calculator_user_id);
    const access = assertFinalFileUploadAccess({
      review, isDuty, isParticipant, collab, isCalc, isWide, isFinalOwner, calcOwnerless
    });
    if (!access.ok) return reply.code(access.code).send(access.body);

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Файл обязателен' });
    const buffer = await data.toBuffer();
    const uploadRoot = process.env.UPLOAD_DIR || './uploads';
    const dir = path.join(uploadRoot, 'rp_estimates', String(tenderId));
    await fs.mkdir(dir, { recursive: true });
    // D-220 (20.09): расширение из белого списка (MIME → каноничный ext), не из имени клиента.
    // `uploads/rp_estimates/*` раздаётся статикой → `.html` исполнялся в домене CRM.
    const { safeStoredExt } = require('../lib/upload-ext');
    const ext = safeStoredExt(data.mimetype, data.filename, { allow: 'doc' });
    if (!ext) return reply.code(415).send({ error: 'Недопустимый тип файла' });
    const safeName = `${Date.now()}_${String(data.filename || 'estimate').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]*$/, '').slice(0, 100)}${ext}`;
    await fs.writeFile(path.join(dir, safeName), buffer);
    const downloadUrl = `/uploads/rp_estimates/${tenderId}/${safeName}`;
    const docRes = await db.query(`
      INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
      VALUES ($1, $2, $3, $4, 'rp_estimate', $5, $6, $7, NOW())
      RETURNING id, original_name, download_url, size, mime_type, created_at
    `, [safeName, data.filename || safeName, data.mimetype || 'application/octet-stream', buffer.length, tenderId, userId, downloadUrl]);

    const fileId = docRes.rows[0].id;
    // D-347 (29.10.2026). `updated_at` обязан вернуться клиенту: следующее сохранение
    // шлёт `expected_updated_at` (optimistic lock) и получало 409 «Отчёт изменился у
    // другого пользователя» сразу после своей же загрузки файла. РП видел «добавил ТКП —
    // отправить нельзя, вышел-зашёл — можно».
    const revRes = await db.query(
      'UPDATE tender_rp_reviews SET estimate_file_id = $1, updated_at = NOW() WHERE id = $2 RETURNING updated_at',
      [fileId, review.id]
    );
    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: userId,
      action: 'attach_estimate', payload: { file_id: fileId, name: data.filename }
    });
    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    return {
      estimate_file_id: fileId,
      estimate_file: docRes.rows[0],
      review_updated_at: revRes.rows[0] ? revRes.rows[0].updated_at : null
    };
  });

  fastify.post('/:id/rp-review/report', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    const collab = await isCollaborator(db, tenderId, userId);
    const isParticipant = await isReviewParticipant(db, tenderId, userId);
    const tenderRow = await db.query('SELECT calculator_user_id FROM tenders WHERE id = $1', [tenderId]);
    const tender = tenderRow.rows[0];
    const isWide = ['ADMIN', 'HEAD_TO', 'HEAD_PM'].includes(request.user.role);
    let review = await ensureReview(db, tenderId, userId);
    // Self-heal: осиротевший просчёт забирает дежурный РП (ручное назначение в фазе calc отключено).
    try {
      review = await ensureCalcOwner(db, { review, tender, duty, actorUserId: userId, log: request.log });
    } catch (_) { /* ignore */ }
    const isCalc = Number(tender && tender.calculator_user_id) === userId;
    try {
      review = await ensureAnalysisOwner(db, review, userId, duty?.pm_user_id, {
        allowActorFallback: !!(isDuty || isCalc || isParticipant)
      });
    } catch (_) { /* ignore */ }
    const { ownerUserId } = await resolveFinalOwner(db, review, tender, duty?.pm_user_id);
    const isFinalOwner = (ownerUserId && Number(ownerUserId) === userId) || isWide;
    const calcOwnerless = !!review.analysis_finalized_at
      && !review.calculator_user_id && !Number(tender && tender.calculator_user_id);
    const access = assertFinalFileUploadAccess({
      review, isDuty, isParticipant, collab, isCalc, isWide, isFinalOwner, calcOwnerless
    });
    if (!access.ok) return reply.code(access.code).send(access.body);

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Файл обязателен' });
    const buffer = await data.toBuffer();
    const uploadRoot = process.env.UPLOAD_DIR || './uploads';
    const dir = path.join(uploadRoot, 'rp_reports', String(tenderId));
    await fs.mkdir(dir, { recursive: true });
    // D-220 (20.09): белый список расширений (см. rp_estimates выше).
    const { safeStoredExt: safeExtRep } = require('../lib/upload-ext');
    const extRep = safeExtRep(data.mimetype, data.filename, { allow: 'doc' });
    if (!extRep) return reply.code(415).send({ error: 'Недопустимый тип файла' });
    const safeName = `${Date.now()}_${String(data.filename || 'report').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]*$/, '').slice(0, 100)}${extRep}`;
    await fs.writeFile(path.join(dir, safeName), buffer);
    const downloadUrl = `/uploads/rp_reports/${tenderId}/${safeName}`;
    const docRes = await db.query(`
      INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
      VALUES ($1, $2, $3, $4, 'rp_report', $5, $6, $7, NOW())
      RETURNING id, original_name, download_url, size, mime_type, created_at
    `, [safeName, data.filename || safeName, data.mimetype || 'application/octet-stream', buffer.length, tenderId, userId, downloadUrl]);

    const fileId = docRes.rows[0].id;
    // D-347: `updated_at` возвращаем клиенту — иначе следующее сохранение ловит 409.
    const revRes = await db.query(
      'UPDATE tender_rp_reviews SET report_file_id = $1, updated_at = NOW() WHERE id = $2 RETURNING updated_at',
      [fileId, review.id]
    );
    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: userId,
      action: 'attach_report', payload: { file_id: fileId, name: data.filename }
    });
    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    return {
      report_file_id: fileId,
      report_file: docRes.rows[0],
      review_updated_at: revRes.rows[0] ? revRes.rows[0].updated_at : null
    };
  });

  fastify.post('/:id/rp-review/tkp', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    const collab = await isCollaborator(db, tenderId, userId);
    const isParticipant = await isReviewParticipant(db, tenderId, userId);
    const tenderRow = await db.query('SELECT calculator_user_id FROM tenders WHERE id = $1', [tenderId]);
    const tender = tenderRow.rows[0];
    const isWide = ['ADMIN', 'HEAD_TO', 'HEAD_PM'].includes(request.user.role);
    let review = await ensureReview(db, tenderId, userId);
    // Self-heal: осиротевший просчёт забирает дежурный РП (ручное назначение в фазе calc отключено).
    try {
      review = await ensureCalcOwner(db, { review, tender, duty, actorUserId: userId, log: request.log });
    } catch (_) { /* ignore */ }
    const isCalc = Number(tender && tender.calculator_user_id) === userId;
    try {
      review = await ensureAnalysisOwner(db, review, userId, duty?.pm_user_id, {
        allowActorFallback: !!(isDuty || isCalc || isParticipant)
      });
    } catch (_) { /* ignore */ }
    const { ownerUserId } = await resolveFinalOwner(db, review, tender, duty?.pm_user_id);
    const isFinalOwner = (ownerUserId && Number(ownerUserId) === userId) || isWide;
    const calcOwnerless = !!review.analysis_finalized_at
      && !review.calculator_user_id && !Number(tender && tender.calculator_user_id);
    const access = assertFinalFileUploadAccess({
      review, isDuty, isParticipant, collab, isCalc, isWide, isFinalOwner, calcOwnerless
    });
    if (!access.ok) return reply.code(access.code).send(access.body);

    const data = await request.file();
    if (!data) return reply.code(400).send({ error: 'Файл обязателен' });
    const buffer = await data.toBuffer();
    const uploadRoot = process.env.UPLOAD_DIR || './uploads';
    const dir = path.join(uploadRoot, 'rp_tkp', String(tenderId));
    await fs.mkdir(dir, { recursive: true });
    // D-220 (20.09): белый список расширений (см. rp_estimates выше).
    const { safeStoredExt: safeExtTkp } = require('../lib/upload-ext');
    const extTkp = safeExtTkp(data.mimetype, data.filename, { allow: 'doc' });
    if (!extTkp) return reply.code(415).send({ error: 'Недопустимый тип файла' });
    const safeName = `${Date.now()}_${String(data.filename || 'tkp').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]*$/, '').slice(0, 100)}${extTkp}`;
    await fs.writeFile(path.join(dir, safeName), buffer);
    const downloadUrl = `/uploads/rp_tkp/${tenderId}/${safeName}`;
    const docRes = await db.query(`
      INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
      VALUES ($1, $2, $3, $4, 'rp_tkp', $5, $6, $7, NOW())
      RETURNING id, original_name, download_url, size, mime_type, created_at
    `, [safeName, data.filename || safeName, data.mimetype || 'application/octet-stream', buffer.length, tenderId, userId, downloadUrl]);

    const fileId = docRes.rows[0].id;
    // D-347: `updated_at` возвращаем клиенту — иначе следующее сохранение ловит 409.
    const revRes = await db.query(
      'UPDATE tender_rp_reviews SET tkp_file_id = $1, updated_at = NOW() WHERE id = $2 RETURNING updated_at',
      [fileId, review.id]
    );
    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: userId,
      action: 'attach_tkp', payload: { file_id: fileId, name: data.filename }
    });
    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    return {
      tkp_file_id: fileId,
      tkp_file: docRes.rows[0],
      review_updated_at: revRes.rows[0] ? revRes.rows[0].updated_at : null
    };
  });

  fastify.get('/:id/rp-review/history', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request) => {
    const review = await ensureReview(db, request.params.id, request.user.id);
    const logs = await db.query(`
      SELECT l.*, u.name AS actor_name FROM tender_rp_review_log l
      LEFT JOIN users u ON u.id = l.actor_user_id
      WHERE l.review_id = $1 ORDER BY l.created_at ASC
    `, [review.id]);
    return { logs: logs.rows };
  });

  fastify.post('/:id/rp-review/invite', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const { pm_user_id } = request.body || {};
    if (!pm_user_id) return reply.code(400).send({ error: 'pm_user_id обязателен' });

    const duty = await getCurrentDuty(db);
    const isDuty = duty && Number(duty.pm_user_id) === request.user.id;
    const tenderRow = await db.query(
      'SELECT calculator_user_id FROM tenders WHERE id = $1',
      [tenderId]
    );
    const isCalc = tenderRow.rows[0] && Number(tenderRow.rows[0].calculator_user_id) === request.user.id;
    const review = await ensureReview(db, tenderId, request.user.id);
    try {
      await ensureAnalysisOwner(db, review, request.user.id, duty?.pm_user_id);
    } catch (_) { /* ignore */ }
    const { ownerUserId } = await resolveFinalOwner(db, review, tenderRow.rows[0], duty?.pm_user_id);
    const isOwner = ownerUserId && Number(ownerUserId) === request.user.id;
    if (!isDuty && !isCalc && !isOwner && !['ADMIN', 'HEAD_TO'].includes(request.user.role)) {
      return reply.code(403).send({ error: 'Приглашать может хозяин фазы, дежурный или считающий' });
    }

    const r = await db.query(`
      INSERT INTO tender_rp_review_collaborators (review_id, tender_id, pm_user_id, invited_by_user_id)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (review_id, pm_user_id) DO UPDATE SET revoked_at = NULL, invited_at = NOW()
      RETURNING *
    `, [review.id, tenderId, pm_user_id, request.user.id]);

    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: request.user.id,
      action: 'invite_collaborator', payload: { pm_user_id }
    });

    const tInfo = await db.query(
      'SELECT id, customer_name, tender_title FROM tenders WHERE id = $1',
      [tenderId]
    );
    const { notifyPmCalcEvent } = require('../services/tender-assign-notify');
    await notifyPmCalcEvent(db, {
      userId: pm_user_id,
      kind: 'invite',
      tender: tInfo.rows[0] || { id: tenderId },
      actorName: request.user.name || 'РП',
      link: '#/pm-calculations',
      log: request.log
    });

    return { collaborator: r.rows[0] };
  });

  /**
   * POST /:id/rp-review/reopen-analysis — вернуть тендер на этап «Анализ».
   *
   * Зачем отдельный роут (D-450, 26.11.2026): штатный `rework` от ТО теперь сам
   * переоткрывает анализ, но:
   *   1. Есть карточки, застрявшие ДО фикса — у них `analysis_finalized_at`
   *      заполнен при `mode='analysis'` и `is_final=false` («зомби»). Ни одна
   *      кнопка их не двигала, лечились SQL'ом (см. tools/reopen_tender_1930.sql,
   *      тендер #2197).
   *   2. РП/рук.ТО должен уметь вернуть анализ к правке без посредника, когда
   *      ТО уже подтвердил «подаём», но обнаружилась ошибка в объёмах.
   *
   * Права: хозяин анализа, назначенный считающий, дежурный РП, HEAD_TO/HEAD_PM,
   * ADMIN/директора. `reopen` не трогает поля анализа — только снимает признак
   * закрытия, поэтому заполненное содержимое остаётся как есть.
   */
  fastify.post('/:id/rp-review/reopen-analysis', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const role = request.user.role || '';
    const { reason } = request.body || {};

    const review = await ensureReview(db, tenderId, userId);
    if (!review.analysis_finalized_at) {
      // Уже открыт — отвечаем 200, а не ошибкой: повторное нажатие не должно
      // показывать красный тост, действие идемпотентно.
      return { ok: true, already_open: true, review };
    }
    if (review.is_final) {
      return reply.code(409).send({
        error: 'Отчёт финализирован. Сначала верните его на доработку, затем откройте анализ.'
      });
    }

    const duty = await getCurrentDuty(db);
    const isDuty = !!(duty && Number(duty.pm_user_id) === Number(userId));
    const isWide = ['ADMIN', 'HEAD_TO', 'HEAD_PM', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV'].includes(role);
    const isAnalysisOwner = Number(review.analysis_owner_user_id) === Number(userId);
    const isCalc = Number(review.calculator_user_id) === Number(userId);
    const collab = await isCollaborator(db, tenderId, userId);
    if (!isWide && !isAnalysisOwner && !isCalc && !isDuty && !collab) {
      return reply.code(403).send({
        error: 'Вернуть на анализ может хозяин анализа, считающий, дежурный РП или рук.ТО'
      });
    }

    const rj = (() => {
      const raw = review.report_json;
      if (!raw) return {};
      try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return {}; }
    })();

    // Снимок закрытия — системный артефакт той фазы. В журнал, не в мусор.
    const prevSnapshot = rj.analysis_snapshot || null;
    if (prevSnapshot) {
      const archive = Array.isArray(rj.analysis_snapshots_archive) ? rj.analysis_snapshots_archive : [];
      archive.push({
        snapshot: prevSnapshot,
        archived_at: new Date().toISOString(),
        archived_by: userId,
        reason: 'manual_reopen_analysis'
      });
      rj.analysis_snapshots_archive = archive.slice(-10);
      delete rj.analysis_snapshot;
    }
    rj.mode = 'analysis';

    await db.query(`
      UPDATE tender_rp_reviews SET
        analysis_finalized_at = NULL,
        analysis_finalized_by_user_id = NULL,
        to_notify_at = NULL,
        is_final = false,
        report_json = $2::jsonb,
        updated_at = NOW()
      WHERE tender_id = $1
    `, [tenderId, JSON.stringify(rj)]);

    await db.query(`
      UPDATE tenders SET registry_status = 'рассмотрение', updated_at = NOW()
      WHERE id = $1
    `, [tenderId]);

    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: userId,
      action: 'reopen_analysis',
      payload: {
        reason: reason || null,
        role,
        prior_finalized_at: review.analysis_finalized_at,
        snapshot_archived: !!prevSnapshot
      }
    });

    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    const updated = await db.query('SELECT * FROM tender_rp_reviews WHERE tender_id = $1', [tenderId]);
    return { ok: true, reopened: true, review: updated.rows[0] };
  });

  fastify.delete('/:id/rp-review/invite/:pmId', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const duty = await getCurrentDuty(db);
    const isDuty = duty && Number(duty.pm_user_id) === request.user.id;
    const tenderRow = await db.query('SELECT calculator_user_id FROM tenders WHERE id = $1', [tenderId]);
    const isCalc = tenderRow.rows[0] && Number(tenderRow.rows[0].calculator_user_id) === request.user.id;
    const review = await ensureReview(db, tenderId, request.user.id);
    const { ownerUserId } = await resolveFinalOwner(db, review, tenderRow.rows[0], duty?.pm_user_id);
    const isOwner = ownerUserId && Number(ownerUserId) === request.user.id;
    if (!isDuty && !isCalc && !isOwner && !['ADMIN', 'HEAD_TO'].includes(request.user.role)) {
      return reply.code(403).send({ error: 'Отозвать приглашение может хозяин фазы' });
    }
    await db.query(`
      UPDATE tender_rp_review_collaborators SET revoked_at = NOW()
      WHERE review_id = $1 AND pm_user_id = $2
    `, [review.id, request.params.pmId]);
    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: request.user.id,
      action: 'revoke_collaborator', payload: { pm_user_id: Number(request.params.pmId) }
    });
    return { ok: true };
  });

  fastify.post('/:id/rp-review/to-decision', {
    preHandler: [fastify.requireRoles(TO_DECISION_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const { action, comment, reject_reason } = request.body || {};
    if (!['accept', 'reject', 'rework'].includes(action)) {
      return reply.code(400).send({ error: 'action: accept | reject | rework' });
    }

    const review = await ensureReview(db, tenderId, userId);
    if (!review.is_final) {
      return reply.code(400).send({ error: 'Решение ТО возможно только по закрытому отчёту РП' });
    }
    if (review.director_review_status === 'pending') {
      return reply.code(409).send({ error: 'Ожидает согласования директора' });
    }

    if (action === 'accept') {
      await applyRegistryStatus(db, tenderId, 'готовим', true);
      await writeReviewLog(db, {
        reviewId: review.id, tenderId, actorUserId: userId,
        action: 'to_accept', payload: { comment: comment || null }
      });
    } else if (action === 'reject') {
      await db.query(`
        UPDATE tender_rp_reviews SET updated_at = NOW() WHERE tender_id = $1
      `, [tenderId]);
      await db.query(`
        UPDATE tenders SET registry_status = 'отмена', tender_status = 'Не подходит',
          reject_reason = COALESCE($1, reject_reason), updated_at = NOW()
        WHERE id = $2
      `, [reject_reason || comment || null, tenderId]);
      await writeReviewLog(db, {
        reviewId: review.id, tenderId, actorUserId: userId,
        action: 'to_reject', payload: { comment: comment || null, reject_reason: reject_reason || null }
      });
    } else if (action === 'rework') {
      // Возврат на доработку: отчёт снова черновик, считающий сбрасывается —
      // иначе в реестре «назначьте РП», а в колонке «Считает» остаётся прежний.
      //
      // ── Комментарий ТО должен дойти до РП (21.11.2026) ──────────────────
      // Раньше он писался ТОЛЬКО в журнал (`writeReviewLog`), а карточка
      // показывает `report_json`. РП получал «на доработку» и не видел, что
      // именно поправить — приходилось спрашивать ТО голосом.
      //
      // ── Возврат ОТКРЫВАЕТ анализ (D-450, 26.11.2026) ────────────────────
      // Дефект: `rework` снимал `is_final` и сбрасывал считающего, но НЕ
      // обнулял `analysis_finalized_at`. Фаза считается по нему
      // (`CASE WHEN analysis_finalized_at IS NULL THEN 'analysis' ELSE 'calc'`),
      // поэтому карточка оставалась в просчёте, а PUT с mode='analysis'
      // отбивался 409 «Анализ уже закрыт». РП физически не мог переделать
      // анализ — приходилось лезть в БД руками (прецеденты:
      // tools/reopen_tender_1930.sql, тендер #2197). Теперь возврат на
      // доработку = возврат на анализ.
      //
      // ЗАПОЛНЕННЫЕ ПОЛЯ СОХРАНЯЮТСЯ. Требование заказчика: «можно начать
      // с нуля, но все заполненные поля остаются». Поэтому ничего не чистим:
      // ни объёмы, ни бригаду, ни МТР, ни смету — РП правит поверх.
      //
      // Единственное, что переносим: `analysis_snapshot`. Это СИСТЕМНЫЙ снимок
      // момента закрытия анализа. Если оставить его на месте, карточка
      // анализа продолжит показывать старый снимок вместо того, что РП
      // правит сейчас, а просчёт подхватит устаревшую `asgard_smeta`.
      // Не удаляем — убираем в журнал (`analysis_snapshots_archive`), чтобы
      // история не терялась; `buildAnalysisSnapshot` создаст новый при
      // повторном закрытии.
      const rjRow = await db.query(
        'SELECT report_json FROM tender_rp_reviews WHERE tender_id = $1', [tenderId]);
      const rj = (() => {
        const raw = rjRow.rows[0] && rjRow.rows[0].report_json;
        if (!raw) return {};
        try { return typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) { return {}; }
      })();

      const prevSnapshot = rj.analysis_snapshot || null;
      const archive = Array.isArray(rj.analysis_snapshots_archive) ? rj.analysis_snapshots_archive : [];
      if (prevSnapshot) {
        archive.push({
          snapshot: prevSnapshot,
          archived_at: new Date().toISOString(),
          archived_by: userId,
          reason: 'rework_to_analysis'
        });
        // Держим последние 10 — журнал не должен пухнуть от каждой доработки.
        rj.analysis_snapshots_archive = archive.slice(-10);
        delete rj.analysis_snapshot;
      }

      if (comment) {
        rj.to_rework_comment = String(comment).slice(0, 4000);
        rj.to_rework_at = new Date().toISOString();
        rj.to_rework_by = userId;
      }
      rj.to_rework_count = (Number(rj.to_rework_count) || 0) + 1;
      // Режим возвращаем в анализ: карточка откроется в той же вкладке,
      // с которой её отправили на доработку.
      rj.mode = 'analysis';

      await db.query(`
        UPDATE tender_rp_reviews SET
          is_final = false,
          calculator_user_id = NULL,
          analysis_finalized_at = NULL,
          analysis_finalized_by_user_id = NULL,
          to_notify_at = NULL,
          report_json = $2::jsonb,
          updated_at = NOW()
        WHERE tender_id = $1
      `, [tenderId, JSON.stringify(rj)]);
      await db.query(`
        UPDATE tenders SET registry_status = 'рассмотрение', tender_status = $1,
          calculator_user_id = NULL, calculator_kind = NULL, updated_at = NOW()
        WHERE id = $2
      `, [syncTenderStatus('рассмотрение'), tenderId]);
      await writeReviewLog(db, {
        reviewId: review.id, tenderId, actorUserId: userId,
        action: 'to_rework',
        payload: {
          comment: comment || null,
          // Явно фиксируем, что анализ переоткрыт, и что с ним стало.
          reopened_analysis: true,
          snapshot_archived: !!prevSnapshot,
          rework_count: rj.to_rework_count
        }
      });
    }

    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    const updated = await db.query('SELECT * FROM tender_rp_reviews WHERE tender_id = $1', [tenderId]);
    return { review: updated.rows[0], ok: true };
  });

  fastify.post('/:id/rp-review/director-decision', {
    preHandler: [fastify.requireRoles(DIRECTOR_DECISION_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    const { action, comment } = request.body || {};
    if (!['submit', 'reject'].includes(action)) {
      return reply.code(400).send({ error: 'action: submit | reject' });
    }
    if (action === 'reject' && !String(comment || '').trim()) {
      return reply.code(400).send({ error: 'Укажите причину отказа' });
    }

    const review = await ensureReview(db, tenderId, userId);
    if (review.director_review_status !== 'pending') {
      return reply.code(409).send({ error: 'Тендер не ожидает согласования директора' });
    }

    let registry_status = null;
    let director_status = action === 'submit' ? 'approved' : 'rejected';

    if (action === 'submit') {
      registry_status = 'готовим';
      await db.query(`
        UPDATE tender_rp_reviews SET
          director_review_status = $1,
          director_review_at = NOW(),
          director_review_by_user_id = $2,
          director_review_comment = $3,
          updated_at = NOW()
        WHERE tender_id = $4
      `, [director_status, userId, comment || null, tenderId]);
      await applyRegistryStatus(db, tenderId, registry_status, true);
      await writeReviewLog(db, {
        reviewId: review.id, tenderId, actorUserId: userId,
        action: 'director_submit', payload: { comment: comment || null }
      });
    } else {
      registry_status = 'отмена';
      await db.query(`
        UPDATE tender_rp_reviews SET
          director_review_status = $1,
          director_review_at = NOW(),
          director_review_by_user_id = $2,
          director_review_comment = $3,
          updated_at = NOW()
        WHERE tender_id = $4
      `, [director_status, userId, String(comment).trim(), tenderId]);
      {
        const reason = String(comment).trim();
        const archiveReason = `Отказ директора: ${reason}`.slice(0, 500);
        await db.query(`
          UPDATE tenders SET registry_status = 'отмена', tender_status = 'Не подходит',
            reject_reason = $1,
            archived_at = NOW(), archived_by = $2, archive_reason = $3,
            updated_at = NOW()
          WHERE id = $4
        `, [reason, userId, archiveReason, tenderId]);
      }
      await writeReviewLog(db, {
        reviewId: review.id, tenderId, actorUserId: userId,
        action: 'director_reject', payload: { comment: String(comment).trim() }
      });
    }

    notifyOnDirectorDecision(db, {
      tenderId: parseInt(tenderId, 10),
      action,
      comment: comment || null,
      directorName: request.user.name || request.user.login,
      log: request.log
    }).catch(() => {});

    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    const updated = await db.query('SELECT * FROM tender_rp_reviews WHERE tender_id = $1', [tenderId]);
    return { review: updated.rows[0], ok: true };
  });

  fastify.get('/:id/rp-review/messages', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    if (!(await canAccessReviewThread(db, tenderId, request.user))) {
      return reply.code(403).send({ error: 'Нет доступа к чату отчёта' });
    }
    const review = await ensureReview(db, tenderId, request.user.id);
    const r = await db.query(`
      SELECT m.*, u.name AS user_name, u.role AS user_role
      FROM tender_rp_review_messages m
      JOIN users u ON u.id = m.user_id
      WHERE m.review_id = $1 AND m.deleted_at IS NULL
      ORDER BY m.created_at ASC
    `, [review.id]);
    const msgIds = r.rows.map((m) => m.id);
    let filesByMsg = {};
    if (msgIds.length) {
      const fr = await db.query(`
        SELECT mf.message_id, d.id, d.original_name, d.download_url, d.size, d.mime_type
        FROM tender_rp_review_message_files mf
        JOIN documents d ON d.id = mf.document_id
        WHERE mf.message_id = ANY($1::int[])
      `, [msgIds]);
      for (const f of fr.rows) {
        if (!filesByMsg[f.message_id]) filesByMsg[f.message_id] = [];
        filesByMsg[f.message_id].push({
          id: f.id,
          original_name: f.original_name,
          download_url: f.download_url,
          preview_url: threadFilePreviewUrl(tenderId, f.id),
          size: f.size,
          mime_type: f.mime_type
        });
      }
    }
    const messages = r.rows.map((m) => ({
      ...m,
      files: enrichThreadFiles(tenderId, filesByMsg[m.id] || [])
    }));
    const lastId = messages.length ? messages[messages.length - 1].id : null;
    await markThreadSeen(db, tenderId, request.user.id, lastId);
    return { messages, thread_unread: 0 };
  });

  fastify.post('/:id/rp-review/messages', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const userId = request.user.id;
    if (!(await canAccessReviewThread(db, tenderId, request.user))) {
      return reply.code(403).send({ error: 'Нет доступа к чату отчёта' });
    }
    const review = await ensureReview(db, tenderId, userId);
    if (review.is_final && !threadOpenDuringDirectorReview(review.director_review_status)) {
      return reply.code(409).send({ error: 'Чат закрыт: отчёт финализирован' });
    }

    let bodyText = '';
    const uploadedFiles = [];
    const uploadRoot = process.env.UPLOAD_DIR || './uploads';
    const dir = path.join(uploadRoot, 'rp_thread', String(tenderId));
    await fs.mkdir(dir, { recursive: true });

    if (request.isMultipart && request.isMultipart()) {
      const parts = request.parts();
      for await (const part of parts) {
        if (part.type === 'field' && part.fieldname === 'body') {
          bodyText = String((await part.value) || '').trim();
        } else if (part.type === 'file' && part.file) {
          const buffer = await part.toBuffer();
          // D-220 (20.09): белый список расширений (см. rp_estimates выше).
          const { safeStoredExt: safeExtThread } = require('../lib/upload-ext');
          const extThread = safeExtThread(part.mimetype, part.filename, { allow: 'doc' });
          if (!extThread) return reply.code(415).send({ error: 'Недопустимый тип файла' });
          const safeName = `${Date.now()}_${String(part.filename || 'file').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]*$/, '').slice(0, 100)}${extThread}`;
          await fs.writeFile(path.join(dir, safeName), buffer);
          const downloadUrl = `/uploads/rp_thread/${tenderId}/${safeName}`;
          uploadedFiles.push({
            safeName,
            originalName: part.filename || safeName,
            mime: part.mimetype || 'application/octet-stream',
            size: buffer.length,
            downloadUrl
          });
        }
      }
    } else {
      bodyText = String((request.body || {}).body || '').trim();
    }

    if (!bodyText && !uploadedFiles.length) {
      return reply.code(400).send({ error: 'Укажите текст или прикрепите файл' });
    }

    const ins = await db.query(`
      INSERT INTO tender_rp_review_messages (review_id, tender_id, user_id, body)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [review.id, tenderId, userId, bodyText]);

    const message = ins.rows[0];
    const docRows = [];
    for (const f of uploadedFiles) {
      const docRes = await db.query(`
        INSERT INTO documents (filename, original_name, mime_type, size, type, tender_id, uploaded_by, download_url, created_at)
        VALUES ($1, $2, $3, $4, 'rp_thread_file', $5, $6, $7, NOW())
        RETURNING id, original_name, download_url, size, mime_type
      `, [f.safeName, f.originalName, f.mime, f.size, tenderId, userId, f.downloadUrl]);
      const doc = docRes.rows[0];
      await db.query(
        'INSERT INTO tender_rp_review_message_files (message_id, document_id) VALUES ($1, $2)',
        [message.id, doc.id]
      );
      docRows.push(doc);
      await writeReviewLog(db, {
        reviewId: review.id, tenderId, actorUserId: userId,
        action: 'thread_attach', payload: { message_id: message.id, file_id: doc.id, name: f.originalName }
      });
    }

    await writeReviewLog(db, {
      reviewId: review.id, tenderId, actorUserId: userId,
      action: 'thread_message', payload: { message_id: message.id, has_files: docRows.length > 0 }
    });

    const userRow = await db.query('SELECT name, role FROM users WHERE id = $1', [userId]);
    const sender = userRow.rows[0] || {};

    notifyOnThreadMessage(db, {
      tenderId: parseInt(tenderId, 10),
      messageId: message.id,
      senderUserId: userId,
      senderName: sender.name || request.user.name,
      senderRole: sender.role || request.user.role,
      body: bodyText,
      files: docRows,
      log: request.log
    }).catch(() => {});

    broadcast('tender:registry:changed', { id: parseInt(tenderId, 10) });
    broadcast('rp_review_thread', { tender_id: parseInt(tenderId, 10), message_id: message.id });

    return {
      message: {
        ...message,
        user_name: sender.name,
        user_role: sender.role,
        files: enrichThreadFiles(tenderId, docRows)
      }
    };
  });

  fastify.get('/:id/rp-review/files/:docId/preview', {
    preHandler: [fastify.requireRoles(PM_ROLES)]
  }, async (request, reply) => {
    const tenderId = request.params.id;
    const docId = parseInt(request.params.docId, 10);
    if (!Number.isFinite(docId)) {
      return reply.code(400).send({ error: 'Некорректный id файла' });
    }
    if (!(await canAccessReviewThread(db, tenderId, request.user))) {
      return reply.code(403).send({ error: 'Нет доступа к файлу' });
    }
    const doc = await loadThreadDocument(db, tenderId, docId);
    if (!doc) return reply.code(404).send({ error: 'Файл не найден' });

    const uploadRoot = process.env.UPLOAD_DIR || './uploads';
    const filePath = resolveThreadDocPath(uploadRoot, doc);
    let buffer;
    try {
      buffer = await fs.readFile(filePath);
    } catch (_) {
      return reply.code(404).send({ error: 'Файл не найден на диске' });
    }

    // D-220b: тип из БД (client-supplied) + image/svg+xml в inline-списке → svg со <script>
    // исполнялся. Тип считаем по расширению реального файла; исполняемое не рендерим.
    const { safeContentType, inlineSafetyHeaders: ishPm } = require('../lib/upload-ext');
    const name = doc.original_name || doc.filename || 'file';
    const ext = path.extname(name).toLowerCase();
    const mime = safeContentType(ext, doc.mime_type);
    const isBinaryInline = mime === 'application/pdf' || mime.startsWith('image/');

    if (isBinaryInline) {
      const outPm = reply
        .header('Content-Type', mime)
        .header('Content-Length', buffer.length)
        .header('Content-Disposition', `inline; filename="${encodeURIComponent(name)}"`)
        .header('Cache-Control', 'private, max-age=600');
      for (const [k, v] of Object.entries(ishPm(ext))) outPm.header(k, v);
      return outPm.send(buffer);
    }

    try {
      const html = await buildThreadFilePreviewHtml(buffer, mime, name);
      if (html) {
        return reply
          .header('Content-Type', 'text/html; charset=utf-8')
          .header('Cache-Control', 'private, max-age=600')
          .send(html);
      }
    } catch (err) {
      request.log.warn({ err, docId, tenderId }, 'rp-review thread preview failed');
      return reply.code(500).send({ error: 'Не удалось сформировать предпросмотр' });
    }

    return reply.code(415).send({ error: 'Предпросмотр недоступен для этого типа файла' });
  });

  registerRpReviewCollabRoutes(fastify);
}

module.exports = routes;
module.exports.reviewRoutes = reviewRoutes;
module.exports.needsDirectorApproval = needsDirectorApproval;
module.exports.computeWorkPriceExVat = computeWorkPriceExVat;
