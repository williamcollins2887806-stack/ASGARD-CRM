'use strict';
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
    feasibility: rj.feasibility || '',
    competition: rj.competition || '',
    price_range_min: rj.price_range_min ?? null,
    price_range_max: rj.price_range_max ?? null,
    summary: rj.summary || '',
    risks: rj.risks || '',
    recommendation: rj.recommendation || '',
    missing_info: Array.isArray(rj.missing_info) ? rj.missing_info : [],
    reject_preset: rj.reject_preset || '',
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
      ORDER BY id DESC LIMIT 1`, [tenderId]);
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
  // Фолбэк 2: плана нет, но бригада уже есть в прошлой смете — берём её,
  // иначе смета не соберётся (без бригады движок отказывается).
  const crewSource = planCrew.length ? planCrew
    : (analysisCrew.length ? analysisCrew : prevCrew);
  const workDays = Number((st.calc && st.calc.work_days) || 0)
    // Срок из анализа: ровно то, что РП видел в карточке при правке бригады.
    || Number(st.crew && st.crew.work_days)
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
  // Число выездов из графика. Если в графике перечислены сами заезды, оно
  // равно их числу: расхождение «trip_count 5, заездов 1» умножало дорогу и
  // проживание на 5 при одном приезде (дефект #2138, 12.11.2026).
  const planVisitsCount = Array.isArray(visitPlan && visitPlan.visits) ? visitPlan.visits.length : 0;
  const visitTrips = planVisitsCount > 0
    ? planVisitsCount
    : (Number(visitPlan && visitPlan.trip_count) || 0);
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
    // Разрез по заездам: сколько человек реально едет в каждый.
    // Без него смета считает дорогу и проживание как `crew × trips` — то есть
    // на маленький заезд «едет» вся бригада, и логистика раздувается кратно
    // (дефект 12.11.2026). Смета берёт отсюда `people` и `work_days`.
    visits_work: (() => {
      const fromPlan = Array.isArray(st.calc && st.calc.visits_work)
        ? st.calc.visits_work : [];
      if (fromPlan.length) return fromPlan;
      const fromReport = Array.isArray(rj && rj.calc_plan && rj.calc_plan.visits_work)
        ? rj.calc_plan.visits_work : [];
      if (fromReport.length) return fromReport;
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
      const dayCount = (a, b) => {
        const s = String(a || '').slice(0, 10);
        const e = String(b || '').slice(0, 10) || s;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !/^\d{4}-\d{2}-\d{2}$/.test(e)) return 0;
        const t1 = Date.parse(s + 'T00:00:00Z');
        const t2 = Date.parse(e + 'T00:00:00Z');
        if (!Number.isFinite(t1) || !Number.isFinite(t2) || t2 < t1) return 0;
        return Math.round((t2 - t1) / 86400000) + 1;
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
      return out;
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


module.exports.__buildSmetaFromStage = buildSmetaFromStage;