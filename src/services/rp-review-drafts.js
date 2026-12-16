'use strict';

/**
 * Helpers for RP-review participant drafts + Mimor apply + final-owner checks.
 */

const asgardSmeta = require('./asgard-smeta');

function parseJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw || '{}'); } catch (_) { return {}; }
}

function reportMode(reportJson) {
  const rj = parseJson(reportJson);
  return rj.mode === 'analysis' ? 'analysis' : 'calc';
}

function purposeForPhase(phase) {
  return phase === 'calc' ? 'rp_review_calc' : 'rp_review_analysis';
}

/**
 * Хозяин финала текущей фазы.
 * analysis → analysis_owner_user_id || started_by || current duty
 *   (текущий дежурный дополнительно получает право финала в pm-duty PUT —
 *    иначе смена дежурства оставляет чужие черновики без хозяина в очереди)
 * calc → calculator_user_id (tender or review)
 */
async function resolveFinalOwner(db, review, tender, dutyPmUserId) {
  const phase = review.analysis_finalized_at ? 'calc' : 'analysis';
  if (phase === 'analysis') {
    const ownerId = review.analysis_owner_user_id
      || review.started_by_user_id
      || dutyPmUserId
      || null;
    return { phase, ownerUserId: ownerId ? Number(ownerId) : null };
  }
  const calcId = tender?.calculator_user_id || review.calculator_user_id || null;
  return { phase, ownerUserId: calcId ? Number(calcId) : null };
}

/**
 * При смене дежурного: открытые анализы в «рассмотрение», где хозяин не новый
 * дежурный, переводим analysis_owner на нового. Не трогаем финализированные.
 */
async function transferOpenAnalysesToDuty(db, newDutyPmUserId, { fromPmUserId = null } = {}) {
  if (!newDutyPmUserId) return { transferred: 0 };
  const params = [newDutyPmUserId];
  let ownerFilter = 'AND rev.analysis_owner_user_id IS DISTINCT FROM $1';
  if (fromPmUserId) {
    params.push(fromPmUserId);
    ownerFilter = 'AND rev.analysis_owner_user_id = $2';
  }
  const r = await db.query(`
    UPDATE tender_rp_reviews rev
       SET analysis_owner_user_id = $1,
           updated_at = NOW()
      FROM tenders t
     WHERE t.id = rev.tender_id
       AND t.deleted_at IS NULL
       AND t.registry_status = 'рассмотрение'
       AND rev.analysis_finalized_at IS NULL
       AND (rev.is_final IS NULL OR rev.is_final = false)
       AND COALESCE(t.calculator_kind, '') <> 'to'
       ${ownerFilter}
     RETURNING rev.tender_id, rev.id
  `, params);
  return { transferred: r.rowCount || 0, tender_ids: r.rows.map((x) => x.tender_id) };
}

/**
 * Терминальный статус реестра/архива → закрыть висящий анализ, чтобы не копился
 * «открытый черновик» у бывших дежурных.
 */
async function finalizeOpenAnalysisOnTerminal(db, tenderId, actorUserId, reason) {
  if (!tenderId) return { closed: false };
  const reportPatch = {
    auto_closed: true,
    auto_closed_reason: reason || 'terminal_status'
  };
  const r = await db.query(`
    UPDATE tender_rp_reviews
       SET analysis_finalized_at = COALESCE(analysis_finalized_at, NOW()),
           analysis_finalized_by_user_id = COALESCE(analysis_finalized_by_user_id, $2),
           decision = CASE
             WHEN decision IS NULL OR decision = 'pending' THEN 'reject'
             ELSE decision
           END,
           report_kind = CASE
             WHEN decision IS NULL OR decision IN ('pending', 'reject') THEN 'reject'
             ELSE COALESCE(report_kind, 'work')
           END,
           report_json = COALESCE(report_json, '{}'::jsonb) || $3::jsonb,
           updated_at = NOW()
     WHERE tender_id = $1
       AND analysis_finalized_at IS NULL
     RETURNING tender_id, decision
  `, [tenderId, actorUserId || null, JSON.stringify(reportPatch)]);
  return { closed: !!r.rows[0], row: r.rows[0] || null };
}

async function ensureAnalysisOwner(db, review, actorUserId, dutyPmUserId, { allowActorFallback = false } = {}) {
  if (review.analysis_owner_user_id) return review;
  // Не отдаём ownership случайному зрителю GET — только started_by / текущий дежурный,
  // либо actor при явной записи (PUT/start), если allowActorFallback.
  const owner = review.started_by_user_id
    || dutyPmUserId
    || (allowActorFallback ? actorUserId : null)
    || null;
  if (!owner) return review;
  const r = await db.query(`
    UPDATE tender_rp_reviews
    SET analysis_owner_user_id = COALESCE(analysis_owner_user_id, $1),
        started_by_user_id = COALESCE(started_by_user_id, $1)
    WHERE id = $2
      AND analysis_owner_user_id IS NULL
    RETURNING *
  `, [owner, review.id]);
  return r.rows[0] || review;
}

async function upsertMyDraft(db, {
  reviewId, tenderId, authorUserId, phase, draftJson, status,
  estimateFileId, reportFileId, tkpFileId, mimirSessionUid, expectedUpdatedAt
}) {
  const existing = await db.query(`
    SELECT * FROM tender_rp_review_participant_drafts
    WHERE review_id = $1 AND author_user_id = $2 AND phase = $3
  `, [reviewId, authorUserId, phase]);

  if (existing.rows[0] && expectedUpdatedAt) {
    const cur = new Date(existing.rows[0].updated_at).toISOString();
    const exp = new Date(expectedUpdatedAt).toISOString();
    // ── Конфликт только между РАЗНЫМИ людьми (01.12.2026) ────────────────
    // Черновик принадлежит одному автору: `author_user_id` входит в ключ
    // (`review_id, author_user_id, phase`). Если версия разошлась, но
    // пишет тот же автор — это его же предыдущий автосейв или обновление
    // страницы. Отбивать такой запрос 409 значит ТЕРЯТЬ свежие правки:
    // именно так автосохранение ломалось на втором тике — первый сохранил,
    // второй получил 409, индикатор сказал «Не сохранено», и всё после
    // этого молчало.
    //
    // Защиту от чужой перезаписи держим на уровне ключа: другой человек в
    // этот черновик писать не может (WHERE author_user_id = текущий).
    // Поэтому расхождение версии у СВОЕГО черновика — не конфликт.
    if (cur !== exp && Number(existing.rows[0].author_user_id) !== Number(authorUserId)) {
      const err = new Error('draft_conflict');
      err.code = 'DRAFT_CONFLICT';
      err.current = existing.rows[0];
      throw err;
    }
  }

  // null draftJson = не трогать существующий JSON (важно для start-quick / file upload).
  // {} на INSERT — пустой черновик; на UPDATE пустой объект НЕ затирает поля.
  const hasDraftPatch = draftJson != null;
  const draftParam = hasDraftPatch ? JSON.stringify(draftJson) : null;
  const emptyPatch = hasDraftPatch && typeof draftJson === 'object'
    && !Array.isArray(draftJson) && Object.keys(draftJson).length === 0;

  const r = await db.query(`
    INSERT INTO tender_rp_review_participant_drafts
      (review_id, tender_id, author_user_id, phase, draft_json, status,
       estimate_file_id, report_file_id, tkp_file_id, mimir_session_uid, updated_at)
    VALUES ($1, $2, $3, $4, COALESCE($5::jsonb, '{}'::jsonb), COALESCE($6, 'working'),
            $7, $8, $9, $10, NOW())
    ON CONFLICT (review_id, author_user_id, phase) DO UPDATE SET
      draft_json = CASE
        WHEN $5::jsonb IS NULL THEN tender_rp_review_participant_drafts.draft_json
        WHEN $11::boolean THEN tender_rp_review_participant_drafts.draft_json
        ELSE $5::jsonb
      END,
      status = COALESCE($6, tender_rp_review_participant_drafts.status),
      estimate_file_id = COALESCE($7, tender_rp_review_participant_drafts.estimate_file_id),
      report_file_id = COALESCE($8, tender_rp_review_participant_drafts.report_file_id),
      tkp_file_id = COALESCE($9, tender_rp_review_participant_drafts.tkp_file_id),
      mimir_session_uid = COALESCE($10, tender_rp_review_participant_drafts.mimir_session_uid),
      -- ── updated_at двигается только при РЕАЛЬНОЙ правке (01.12.2026) ──
      -- Здесь стояло безусловное NOW(). Служебный start-quick (карточка
      -- зовёт его при каждом открытии, чтобы получить uid сессии для норм)
      -- проходил через этот upsert и «омолаживал» черновик, не меняя ни
      -- байта содержимого. Из-за этого проверка «хозяин обновил позже» у
      -- привлечённого РП срабатывала через раз (3 из 5 прогонов): он сам
      -- поднимал свою дату до открытия карточки и оставался со старой
      -- структурой (2 заезда вместо 3 у хозяина). Деньги считались по ней.
      --
      -- Теперь дата трогается только когда: пришёл новый draft_json
      -- (не пустая заглушка), сменился статус или приложен файл. Иначе
      -- остаётся прежняя — и сравнение версий работает.
      updated_at = CASE
        WHEN ($5::jsonb IS NOT NULL AND NOT $11::boolean) THEN NOW()
        -- $6 нужен явный тип: IS DISTINCT FROM не выводит его из
        -- COALESCE($6, ...), и Postgres падал с «could not determine data
        -- type of parameter $6» на КАЖДОМ upsert черновика (поймано живой
        -- проверкой 01.12.2026 — черновик вообще не сохранялся).
        WHEN $6::text IS NOT NULL
          AND $6::text IS DISTINCT FROM tender_rp_review_participant_drafts.status THEN NOW()
        WHEN $7::int IS NOT NULL OR $8::int IS NOT NULL OR $9::int IS NOT NULL THEN NOW()
        ELSE tender_rp_review_participant_drafts.updated_at
      END
    RETURNING *
  `, [
    reviewId, tenderId, authorUserId, phase,
    draftParam,
    status || null,
    estimateFileId ?? null,
    reportFileId ?? null,
    tkpFileId ?? null,
    mimirSessionUid || null,
    !!emptyPatch
  ]);
  return r.rows[0];
}

async function getMyDraft(db, reviewId, authorUserId, phase) {
  const r = await db.query(`
    SELECT d.*, u.name AS author_name
    FROM tender_rp_review_participant_drafts d
    JOIN users u ON u.id = d.author_user_id
    WHERE d.review_id = $1 AND d.author_user_id = $2 AND d.phase = $3
  `, [reviewId, authorUserId, phase]);
  return r.rows[0] || null;
}

async function listTeamDrafts(db, reviewId, phase, { excludeAuthorId } = {}) {
  const r = await db.query(`
    SELECT d.*, u.name AS author_name
    FROM tender_rp_review_participant_drafts d
    JOIN users u ON u.id = d.author_user_id
    WHERE d.review_id = $1 AND d.phase = $2
      AND ($3::int IS NULL OR d.author_user_id != $3)
    ORDER BY
      CASE WHEN d.status = 'ready' THEN 0 ELSE 1 END,
      d.updated_at DESC
  `, [reviewId, phase, excludeAuthorId || null]);
  return r.rows;
}

async function loadDocMeta(db, fileId) {
  if (!fileId) return null;
  const r = await db.query(
    'SELECT id, original_name, download_url, size, mime_type, created_at FROM documents WHERE id = $1',
    [fileId]
  );
  return r.rows[0] || null;
}

async function enrichDraft(db, draft) {
  if (!draft) return null;
  const [estimate_file, report_file, tkp_file] = await Promise.all([
    loadDocMeta(db, draft.estimate_file_id),
    loadDocMeta(db, draft.report_file_id),
    loadDocMeta(db, draft.tkp_file_id)
  ]);
  return {
    ...draft,
    draft_json: parseJson(draft.draft_json),
    estimate_file,
    report_file,
    tkp_file
  };
}

/**
 * Структурная смета `asgard_v1` из расчёта Мимира.
 *
 * Зачем: анализ и просчёт — две фазы одного отчёта (`tender_rp_reviews.report_json`).
 * Мимир считает расчёт в `tkp_quick_sessions.estimate_draft`, но `mimir-apply` клал в отчёт
 * только числа (`work_price`/`cost_without_vat`) и приложенный XLSX. Ключа `asgard_smeta`
 * (строки + параметры) там не было, поэтому просчёт (`rp_calc_modal.js`) при открытии не находил
 * смету и сеял дефолтный скелет — «у всех просчётов одна и та же сумма» (2 818 084,50 ₽).
 *
 * Здесь расчёт превращается в `asgard_v1`:
 *  - `estimate.template === 'asgard_v1'` с непустыми `rows` → берём как есть (recalc);
 *  - иначе (AI-форма с `ai_meta`) → `composeFromRecomputed`.
 * Возвращает `null`, когда собрать нечего — вызывающий код тогда просто не пишет поле.
 */
function buildSmetaFromMimir(estimate) {
  if (!estimate || typeof estimate !== 'object') return null;
  try {
    if (estimate.template === 'asgard_v1' && Array.isArray(estimate.rows) && estimate.rows.length) {
      return asgardSmeta.recalcAsgardSmeta(estimate);
    }
    const aiMeta = estimate.ai_meta;
    if (aiMeta && typeof aiMeta === 'object') {
      // Пустой/битый AI-расчёт отдал бы скелет с DEFAULT_PARAMS (та же «чужая» сумма) —
      // лучше не писать смету вовсе, чем подсунуть её. Осмысленным считаем расчёт,
      // где есть параметры (`ai_meta.estimate`) или хотя бы одна строка калькуляции.
      const estKeys = aiMeta.estimate && typeof aiMeta.estimate === 'object' ? Object.keys(aiMeta.estimate).length : 0;
      const calc = (aiMeta.calculation && typeof aiMeta.calculation === 'object') ? aiMeta.calculation : {};
      const calcRows = ['personnel', 'current_costs', 'travel', 'transport', 'chemistry']
        .reduce((n, k) => n + (Array.isArray(calc[k]) ? calc[k].length : 0), 0);
      if (!estKeys && !calcRows) return null;
      // Форма вызова — ровно как в эталонной генерации XLSX Мимира
      // (`src/services/mimir-tkp-quick.js` `_xlsxFromEstimateDraft`): ai = { estimate: ai_meta.estimate },
      // recomputed = { calculation, totals, settings }. Иначе `composeFromRecomputed` читает
      // `ai.estimate` и берёт дефолты → смета разъезжается с расчётом Мимира.
      const settingsFromMeta = (aiMeta.settings && typeof aiMeta.settings === 'object' && Object.keys(aiMeta.settings).length)
        ? aiMeta.settings
        : null;
      const composed = asgardSmeta.composeFromRecomputed(
        { estimate: aiMeta.estimate || estimate, customer_name: '' },
        {
          settings: settingsFromMeta || {},
          calculation: aiMeta.calculation || {},
          totals: aiMeta.totals || {}
        }
      );
      return asgardSmeta.recalcAsgardSmeta(composed);
    }
  } catch (_) {
    return null; // смета — обогащение: без неё числа work_price/cost всё равно уезжают
  }
  return null;
}

function mapAnalysisEstimateToReport(estimate) {
  const e = estimate && typeof estimate === 'object' ? estimate : {};
  const patch = {};
  const dec = String(e.decision_recommend || '').toLowerCase();
  if (dec === 'no_go') patch.decision_recommend = 'no_go';
  else if (dec === 'go') patch.decision_recommend = 'go';
  else if (dec === 'need_info') patch.decision_recommend = 'need_info';

  if (e.feasibility) patch.feasibility = e.feasibility;
  if (e.competition) patch.competition = e.competition;
  if (e.volume_summary) patch.volume_summary = String(e.volume_summary).slice(0, 2000);
  if (e.risks) patch.risks = String(e.risks).slice(0, 2000);
  if (e.summary) patch.summary = String(e.summary).slice(0, 2000);
  if (e.history_block) patch.history_block = String(e.history_block).slice(0, 2000);
  if (Array.isArray(e.questions_for_customer) && e.questions_for_customer.length) {
    patch.questions_for_customer = e.questions_for_customer.map(String).slice(0, 20);
  }
  if (e.norm_hint && e.norm_hint.days != null && Number.isFinite(Number(e.norm_hint.days))) {
    patch.norm_hint = { days: Math.round(Number(e.norm_hint.days)) };
    patch.duration_days = patch.norm_hint.days;
  }
  if (dec === 'go') patch.recommendation = patch.recommendation || 'Рекомендуем подачу (анализ Мимира)';
  else if (dec === 'no_go') patch.recommendation = patch.recommendation || 'Не рекомендуем подачу (анализ Мимира)';
  else if (dec === 'need_info') patch.recommendation = patch.recommendation || 'Нужны уточнения до решения (анализ Мимира)';
  return patch;
}

/** Best-effort field mapping from Mimor estimate + chat markdown into report fields. */
function mapMimirToReportFields(phase, estimate, chatMd) {
  const patch = {};
  const isAnalysisEstimate = estimate && (
    estimate.template === 'mimir_analysis_v1'
    || estimate.analysis_only
    || (estimate.ai_meta && estimate.ai_meta.analysis_only)
  );

  if (phase === 'analysis' || isAnalysisEstimate) {
    Object.assign(patch, mapAnalysisEstimateToReport(estimate));
    const md = String(chatMd || '').trim();
    if (md && !patch.summary) {
      const plain = md.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
      const paras = plain.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
      if (paras[0] && paras[0].length > 20) patch.summary = paras[0].slice(0, 2000);
    }
    // Техплан без сметы: только если в ответе есть несметные подсказки (crew/schedule в ai_meta.raw)
    let techPlan = null;
    try {
      const techSvc = require('./rp-tech-plan');
      techPlan = techSvc.buildTechPlan({
        estimate: {
          ai_meta: estimate.ai_meta || {},
          // МТР приходит отдельным полем модели анализа (см. PROMPT-dv-v1).
          mtr_suggestions: estimate.mtr_suggestions
            || (estimate.ai_meta && estimate.ai_meta.mtr_suggestions),
          schedule: estimate.schedule,
          crew: estimate.crew
        },
        smeta: {},
        stock: null,
        ctx: {},
        filledBy: 'mimir'
      });
      if (techPlan && !techSvc.hasContent(techPlan)) techPlan = null;
    } catch (_) {
      techPlan = null;
    }
    if (techPlan) patch.tech_json = techPlan;
    return patch;
  }

  const totals = estimate || {};
  const withVat = totals.total_with_vat != null ? Number(totals.total_with_vat)
    : (totals.totals && totals.totals.total_with_vat != null ? Number(totals.totals.total_with_vat) : null);
  const noVat = totals.total_without_vat != null ? Number(totals.total_without_vat)
    : (totals.totals && totals.totals.total_without_vat != null ? Number(totals.totals.total_without_vat) : null);
  const cost = Array.isArray(totals.items)
    ? totals.items.reduce((s, it) => {
        const q = Number(it.qty || it.quantity || 0);
        const p = Number(it.price || it.unit_price || 0);
        return s + (Number.isFinite(q * p) ? q * p : 0);
      }, 0)
    : null;

  // Канон: work_price — цена БЕЗ НДС (см. src/services/work-price.js).
  if (Number.isFinite(noVat) && noVat > 0) patch.work_price = Math.round(noVat);
  else if (Number.isFinite(withVat) && withVat > 0) patch.work_price = Math.round(withVat / 1.22);
  if (Number.isFinite(cost) && cost > 0) patch.cost_without_vat = Math.round(cost);
  else if (Number.isFinite(noVat) && noVat > 0) patch.cost_without_vat = Math.round(noVat);

  const md = String(chatMd || '').trim();
  if (md) {
    const plain = md.replace(/\*\*/g, '').replace(/^#+\s*/gm, '').trim();
    // First substantial paragraph → summary if empty
    const paras = plain.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    if (paras[0] && paras[0].length > 20) {
      patch.summary = paras[0].slice(0, 2000);
    }
    const riskMatch = plain.match(/(?:риски?|risks?)[:\s]+([^\n]{5,400})/i);
    if (riskMatch) patch.risks = riskMatch[1].trim().slice(0, 1500);
    const recMatch = plain.match(/(?:рекомендация|recommendation)[:\s]+([^\n]{5,400})/i);
    if (recMatch) patch.recommendation = recMatch[1].trim().slice(0, 1500);
  }

  // Структурная смета (asgard_v1) — чтобы просчёт не начинался с чужого скелета.
  const smetaBase = buildSmetaFromMimir(estimate);

  // GAP-5: buildCrew/buildMtr читают ключи верхнего уровня ai_meta, а не весь draft.
  const aiForTech = (estimate && estimate.ai_meta && typeof estimate.ai_meta === 'object')
    ? Object.assign({}, estimate.ai_meta, {
      analysis: estimate.ai_meta.analysis || estimate.analysis,
      purchases_needed: estimate.ai_meta.purchases_needed
        || (estimate.ai_meta.analysis && estimate.ai_meta.analysis.purchases_needed)
        || estimate.purchases_needed,
      equipment_needed: estimate.ai_meta.equipment_needed || estimate.equipment_needed,
      equipment_status: estimate.ai_meta.equipment_status || estimate.equipment_status,
      tech_plan: estimate.ai_meta.tech_plan || estimate.tech_plan,
      // Контракт модели анализа: материалы приходят отдельным полем.
      mtr_suggestions: estimate.ai_meta.mtr_suggestions || estimate.mtr_suggestions,
      warehouse: estimate.warehouse
    })
    : estimate;

  // Техплан (сроки/бригада/МТР). Раньше бригада и оборудование Мимира жили
  // только в ai_meta и терялись при переносе в отчёт: РП видел «Рабочий
  // (исполнитель)», а не «слесарь 5, сварщик 2». Собираем и пишем в отчёт.
  let techPlan = null;
  try {
    const techSvc = require('./rp-tech-plan');
    techPlan = techSvc.buildTechPlan({
      estimate: aiForTech,
      smeta: smetaBase || {},
      stock: (estimate && Array.isArray(estimate.warehouse)) ? estimate.warehouse : null,
      ctx: { work_start_plan: (estimate && (estimate.start_plan || estimate.work_start_plan)) || null },
      filledBy: 'mimir'
    });
    if (techPlan && !techSvc.hasContent(techPlan)) techPlan = null;
  } catch (e) {
    // Техплан — обогащение: без него числа work_price/cost всё равно уезжают.
    console.warn('[rp-review-drafts] tech plan skipped:', e.message);
    techPlan = null;
  }

  // Смета с бригадой по ролям и перечнем МТР. Строки A/F строятся из техплана,
  // поэтому applyToSmeta идёт ПОСЛЕ сборки: иначе в просчёте окажется
  // шаблонная «АВД высокого давления» вместо реального перечня.
  let smeta = smetaBase;
  if (techPlan && smetaBase) {
    try {
      smeta = require('./rp-tech-plan').applyToSmeta(smetaBase, techPlan);
    } catch (e) {
      console.warn('[rp-review-drafts] tech plan → smeta skipped:', e.message);
    }
  }
  if (smeta) patch.asgard_smeta = smeta;
  if (techPlan) patch.tech_json = techPlan;

  return patch;
}

module.exports = {
  parseJson,
  reportMode,
  purposeForPhase,
  resolveFinalOwner,
  ensureAnalysisOwner,
  transferOpenAnalysesToDuty,
  finalizeOpenAnalysisOnTerminal,
  upsertMyDraft,
  getMyDraft,
  listTeamDrafts,
  enrichDraft,
  loadDocMeta,
  mapMimirToReportFields,
  buildSmetaFromMimir
};
