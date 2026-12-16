'use strict';
/**
 * Job-обёртка для длинного stage/analyze.
 *
 * Без отдельной таблицы: прогресс живёт в stage_state._analyze_job.
 * Close модалки не должен убивать разбор и не должен стартовать второй.
 */

const STALE_MINUTES = 45;

function readJob(state) {
  const s = state && typeof state === 'object' ? state : {};
  const j = s._analyze_job;
  return j && typeof j === 'object' ? j : null;
}

function withJob(state, job) {
  const s = Object.assign({}, state && typeof state === 'object' ? state : {});
  if (job == null) {
    delete s._analyze_job;
  } else {
    s._analyze_job = job;
  }
  return s;
}

async function loadSession(db, sessionUid) {
  const { rows } = await db.query(
    `SELECT session_uid, tender_id, author_id, stage, stage_state, stage_version, status
       FROM tkp_quick_sessions WHERE session_uid = $1 LIMIT 1`,
    [sessionUid]
  );
  return rows[0] || null;
}

function isProcessAlive(pid) {
  if (!(Number(pid) > 0)) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (_) {
    return false;
  }
}

function isStale(job) {
  if (!job || job.status !== 'running') return false;
  if (job.pid && !isProcessAlive(job.pid)) return true;
  const started = Date.parse(job.started_at || '');
  if (!Number.isFinite(started)) return true;
  return (Date.now() - started) > STALE_MINUTES * 60 * 1000;
}

/**
 * Пометить analyze как running. Если уже running и не stale → { conflict:true }.
 */
async function beginAnalyze(db, sessionUid) {
  const sess = await loadSession(db, sessionUid);
  if (!sess) return { ok: false, error: 'session_not_found' };
  let state = sess.stage_state || {};
  let job = readJob(state);
  if (job && job.status === 'running' && !isStale(job)) {
    return { ok: false, conflict: true, job, version: sess.stage_version };
  }
  job = {
    status: 'running',
    pct: 1,
    message: 'Старт анализа',
    positions: 0,
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    finished_at: null,
    pid: process.pid,
    error: null
  };
  state = withJob(state, job);
  // stage остаётся read/intake — constraint не знает analyzing.
  const { rows } = await db.query(
    `UPDATE tkp_quick_sessions
        SET stage_state = $2::jsonb,
            stage_version = stage_version + 1,
            stage_updated_at = NOW(),
            updated_at = NOW()
      WHERE session_uid = $1
      RETURNING stage_version, stage_state`,
    [sessionUid, JSON.stringify(state)]
  );
  return {
    ok: true,
    job,
    version: rows[0].stage_version,
    tender_id: sess.tender_id
  };
}

async function patchAnalyzeProgress(db, sessionUid, patch) {
  const sess = await loadSession(db, sessionUid);
  if (!sess) return null;
  const prev = readJob(sess.stage_state) || {};
  if (prev.status !== 'running') return prev;
  const job = Object.assign({}, prev, patch || {}, {
    updated_at: new Date().toISOString(),
    status: 'running',
    pid: process.pid
  });
  const state = withJob(sess.stage_state, job);
  await db.query(
    `UPDATE tkp_quick_sessions
        SET stage_state = $2::jsonb, updated_at = NOW()
      WHERE session_uid = $1`,
    [sessionUid, JSON.stringify(state)]
  );
  return job;
}

async function finishAnalyze(db, sessionUid, { error, resultMeta } = {}) {
  const sess = await loadSession(db, sessionUid);
  if (!sess) return null;
  const prev = readJob(sess.stage_state) || {};
  const job = Object.assign({}, prev, {
    status: error ? 'error' : 'done',
    error: error ? String(error).slice(0, 500) : null,
    finished_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    pct: error ? prev.pct : 100,
    message: error ? String(error).slice(0, 200) : 'Разбор сохранён',
    result_meta: resultMeta || null,
    pid: null
  });
  const state = withJob(sess.stage_state, job);
  await db.query(
    `UPDATE tkp_quick_sessions
        SET stage_state = $2::jsonb, updated_at = NOW()
      WHERE session_uid = $1`,
    [sessionUid, JSON.stringify(state)]
  );
  return job;
}

async function cancelAnalyze(db, sessionUid) {
  const sess = await loadSession(db, sessionUid);
  if (!sess) return { ok: false, error: 'session_not_found' };
  const prev = readJob(sess.stage_state);
  if (!prev || prev.status !== 'running') {
    return { ok: true, job: prev, cancelled: false };
  }
  const job = Object.assign({}, prev, {
    status: 'error',
    error: 'Отменено РП',
    message: 'Анализ отменён',
    finished_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    pid: null
  });
  const state = withJob(sess.stage_state, job);
  await db.query(
    `UPDATE tkp_quick_sessions
        SET stage_state = $2::jsonb, updated_at = NOW()
      WHERE session_uid = $1`,
    [sessionUid, JSON.stringify(state)]
  );
  return { ok: true, job, cancelled: true };
}

/**
 * Серверный merge результата анализа в tender_rp_reviews.report_json,
 * чтобы карточка обновилась даже если UI закрыли до SSE result.
 */
async function commitAnalyzeToReview(db, tenderId, payload) {
  if (!(Number(tenderId) > 0) || !payload) return { ok: false };
  const { rows } = await db.query(
    `SELECT id, report_json FROM tender_rp_reviews
      WHERE tender_id = $1 ORDER BY id DESC LIMIT 1`,
    [tenderId]
  );
  if (!rows[0]) return { ok: false, error: 'review_not_found' };
  const rj = Object.assign({}, rows[0].report_json || {});
  const st = payload.state || {};
  const positions = Array.isArray(st.positions) ? st.positions
    : (Array.isArray(payload.positions) ? payload.positions : null);

  if (payload.summary) rj.summary = String(payload.summary).trim();
  if (payload.volume_summary) rj.volume_summary = String(payload.volume_summary).trim();
  if (payload.feasibility) rj.feasibility = payload.feasibility;
  if (payload.feasibility_note) rj.feasibility_note = String(payload.feasibility_note).trim();
  if (payload.competition) rj.competition = payload.competition;
  if (payload.risks) rj.risks = String(payload.risks).trim();
  if (payload.decision_recommend) rj.decision_recommend = payload.decision_recommend;
  if (Array.isArray(payload.call_questions)) rj.call_questions = payload.call_questions;
  if (payload.contact) rj.contact = payload.contact;
  if (payload.incomplete != null) rj.incomplete = !!payload.incomplete;
  if (payload.incomplete_note) rj.incomplete_note = String(payload.incomplete_note);
  if (payload.review_hint) rj.review_hint = String(payload.review_hint);
  if (payload.expected_rows != null) rj.expected_rows = Number(payload.expected_rows) || 0;
  if (payload.found_positions != null) rj.found_positions = Number(payload.found_positions) || 0;
  if (payload.valid_positions != null) rj.valid_positions = Number(payload.valid_positions) || 0;

  // ── Повторный анализ НЕ затирает правки РП (02.12.2026) ────────────────
  // Здесь стояла безусловная перезапись:
  //   rj.visit_plan = vp; rj.trip_count = vp.trip_count || 1;
  // РП заявил 5 выездов и развёл график, нажал «Analyze» ещё раз — разбор
  // вернул 3, и число, влияющее на дорогу и проживание, стало 3.
  // Замер верификатора: −791 406 ₽ без НДС на одном тендере.
  //
  // Модуль `visit-plan-core` ровно для этого и написан (склейка «3 стороны»:
  // сохранённое / новый разбор / правка РП), покрыт тестом 23/23 — но не был
  // подключён НИГДЕ в src/. Подключаем здесь, на пути коммита анализа.
  const vpIncoming = payload.visit_plan || st.visit_plan;
  if (vpIncoming || (rj.visit_plan && Array.isArray(rj.visit_plan.visits))) {
    const core = require('./visit-plan-core');
    const basePlan = (rj.visit_plan && typeof rj.visit_plan === 'object') ? rj.visit_plan : {};
    const incomingPlan = (vpIncoming && typeof vpIncoming === 'object') ? vpIncoming
      : { visits: [], trip_count: 0 };
    // Сохранённый план считаем «ручным», если РП его подтверждал или у него
    // уже есть заезды: разбор не должен молча переписывать число выездов.
    const baseForMerge = Object.assign({}, basePlan);
    if (!baseForMerge.source && Array.isArray(basePlan.visits) && basePlan.visits.length) {
      baseForMerge.source = 'rp';
    }
    const merged2 = core.mergeVisitPlan({ basePlan: baseForMerge, incomingPlan });
    const planOut = merged2.plan || {};
    // Число выездов — максимум из сохранённого и пришедшего: уменьшать его
    // разбором нельзя (решение про деньги принимает человек).
    const baseTrips = Math.round(Number(basePlan.trip_count) || 0);
    const incTrips = Math.round(Number(incomingPlan.trip_count) || 0);
    const mergedTrips = Math.round(Number(planOut.trip_count) || 0);
    planOut.trip_count = Math.max(1, baseTrips, incTrips, mergedTrips);
    rj.visit_plan = planOut;
    rj.visit_mode = planOut.mode || null;
    rj.trip_count = planOut.trip_count;
    // Конфликты склейки сохраняем — РП увидит, что его правка удержала иное.
    if (Array.isArray(merged2.conflicts) && merged2.conflicts.length) {
      rj.visit_plan.conflicts = (Array.isArray(basePlan.conflicts) ? basePlan.conflicts : [])
        .concat(merged2.conflicts.map((c) => ({
          kind: 'merge',
          message: 'Разбор предложил другое, оставлена правка РП: '
            + (c.diffs || []).map((d) => d.field).join(', ')
        })));
    }
  }
  const mtrRaw = Array.isArray(payload.mtr_suggestions) ? payload.mtr_suggestions
    : (Array.isArray(st.mtr_suggestions) ? st.mtr_suggestions : []);
  if (mtrRaw.length) {
    rj.mtr_suggestions = mtrRaw;
    if (!Array.isArray(rj.mtr) || !rj.mtr.length) {
      rj.mtr = mtrRaw.map((x) => ({
        name: x.name,
        qty: x.qty,
        unit: x.unit,
        note: x.purpose || x.note,
        source: x.source,
        // ── Тип ресурса и цена (18.11.2026) ─────────────────────────────
        // Без `kind` смета не отличала установку от ветоши, а без `price`
        // уходила в раздел F «справочно» и G/H оставались нулями.
        kind: x.kind || null,
        price: x.price != null ? x.price : null,
        price_confirmed: x.price_confirmed === true
      }));
    }
  }
  const qs = Array.isArray(payload.questions_for_customer) ? payload.questions_for_customer
    : (Array.isArray(st.questions_for_customer) ? st.questions_for_customer : null);
  if (qs && qs.length) rj.questions_for_customer = qs;
  if (positions && positions.length) {
    rj.dv_positions = positions;
    // ── Сводка норм для ТО (18.11.2026) ───────────────────────────────────
    // ТО открывал анализ и не видел ни чел·ч, ни суток, ни людей: в карточке
    // были только объёмы. Считаем сводку здесь, чтобы ТО и РП смотрели на
    // одни и те же цифры — без открытия просчёта.
    const withMh = positions.filter((p) => Number(p.mh) > 0);
    rj.norm_summary = {
      positions: positions.length,
      with_mh: withMh.length,
      man_hours: Math.round(withMh.reduce((s, p) => s + Number(p.mh), 0) * 10) / 10,
      work_days: Math.round(positions.reduce((s, p) => s + (Number(p.days) || 0), 0) * 10) / 10,
      people_peak: positions.reduce((m, p) => Math.max(m, Number(p.people) || 0), 0)
    };
  }
  if (payload.schedule || st.schedule) rj.schedule = payload.schedule || st.schedule;
  if (payload.schedule_days != null || st.schedule_days != null) {
    rj.schedule_days = payload.schedule_days != null ? payload.schedule_days : st.schedule_days;
  }

  // ── Бригада и техплан для ТО ДО просчёта (18.11.2026) ─────────────────
  // Вкладка «Бригада и МТР» у ТО была пустой: `tech_json` писался только
  // при сборке просчёта (`rp-review-drafts`), а анализ закрывался раньше.
  // ТО видел «Техплан ещё не заполнен» и не мог ничего проверить.
  //
  // Собираем техплан здесь из того, что уже посчитано (нормы, ДВ, МТР).
  // Правку РП не перезаписываем: если `tech_json.filled_by === 'rp'` или
  // `crew` уже непуст и помечен РП — оставляем как есть.
  try {
    const prevTj = (rj.tech_json && typeof rj.tech_json === 'object') ? rj.tech_json : null;
    const rpEdited = !!prevTj && (prevTj.filled_by === 'rp'
      || prevTj.crew_source === 'rp'
      || (Array.isArray(prevTj.crew) && prevTj.crew.some((c) => c && c.source === 'rp')));
    if (!rpEdited) {
      const tech = require('./rp-tech-plan');
      const crewState = (st.crew && typeof st.crew === 'object') ? st.crew : null;
      const plan = tech.buildTechPlan({
        estimate: {
          crew: crewState && Array.isArray(crewState.roles)
            ? crewState.roles.map((r) => ({
              role: r.role, role_code: r.role_code, count: r.count,
              shifts_per_day: r.shifts_per_day, shifts_locked: r.shifts_locked
            }))
            : undefined,
          schedule: (crewState && crewState.work_days)
            ? {
              work_days: crewState.work_days,
              shift_mode: String(crewState.shifts_per_day || ''),
              shift_hours: crewState.shift_hours || null
            }
            : undefined,
          mtr_suggestions: Array.isArray(rj.mtr_suggestions) ? rj.mtr_suggestions : [],
          ai_meta: {}
        },
        smeta: {},
        stock: null,
        ctx: {},
        filledBy: 'mimir'
      });
      if (tech && tech.hasContent !== false
        && (Array.isArray(tech.crew) && tech.crew.length
          || (tech.schedule && Number(tech.schedule.work_days) > 0))) {
        rj.tech_json = {
          schedule: tech.schedule,
          crew: tech.crew,
          mtr: tech.mtr,
          man_hours_total: tech.man_hours_total != null
            ? tech.man_hours_total
            : (rj.norm_summary ? rj.norm_summary.man_hours : null),
          filled_by: 'mimir',
          crew_source: crewState && crewState.source ? crewState.source : 'analysis',
          updated_at: new Date().toISOString()
        };
      }
    }
  } catch (e) {
    // Техплан — обогащение: без него анализ закрывается, деньги не едут.
    console.warn('[analyze-job] tech_json skipped:', e.message);
  }

  await db.query(
    `UPDATE tender_rp_reviews SET report_json = $1::jsonb, updated_at = NOW() WHERE id = $2`,
    [JSON.stringify(rj), rows[0].id]
  );
  return { ok: true, review_id: rows[0].id };
}

async function getAnalyzeStatus(db, sessionUid) {
  const sess = await loadSession(db, sessionUid);
  if (!sess) return { ok: false, error: 'session_not_found' };
  let job = readJob(sess.stage_state);
  if (job && job.status === 'running' && isStale(job)) {
    await finishAnalyze(db, sessionUid, { error: 'Анализ прерван (процесс не отвечает)' });
    job = readJob((await loadSession(db, sessionUid)).stage_state);
  }
  return {
    ok: true,
    stage: sess.stage,
    version: sess.stage_version,
    job: job || null,
    running: !!(job && job.status === 'running'),
    done: !!(job && job.status === 'done'),
    state: sess.stage_state
  };
}

module.exports = {
  beginAnalyze,
  patchAnalyzeProgress,
  finishAnalyze,
  cancelAnalyze,
  commitAnalyzeToReview,
  getAnalyzeStatus,
  readJob,
  STALE_MINUTES
};
