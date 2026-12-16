'use strict';
/**
 * Автозаполнение опросного листа по расшифровке разговора.
 *
 * Два шага, оба дешёвые:
 *   1. Определить услугу (20 названий, ~150 токенов).
 *   2. Заполнить поля ОДНОГО листа (56-75 вопросов этого листа).
 *
 * 1228 вопросов в промпт не попадают никогда — они в базе.
 *
 * ВАЖНО: если клиент не просит работу (предлагает услуги, спам, ошиблись
 * номером), лист НЕ создаётся. Это проверяется дважды: в промпте выбора и
 * в shouldCreateSheet().
 */

const selectPrompt = require('../prompts/questionnaire-select-prompt');
const fillPrompt = require('../prompts/questionnaire-fill-prompt');
const q = require('./questionnaire');
const store = require('./questionnaire-store');
const { resolveOwner } = require('./questionnaire-owner');

/** Достаём JSON из ответа модели, даже если она обернула его в ```json. */
function parseJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch (_) { /* ниже попытки починки */ }
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try { return JSON.parse(fenced[1].trim()); } catch (_) {}
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(s.slice(first, last + 1)); } catch (_) {}
  }
  return null;
}

async function callModel(aiProvider, { system, user }, maxTokens) {
  const completeFn = aiProvider.completeAnalytics || aiProvider.complete || aiProvider;
  const res = await completeFn({
    system,
    messages: [{ role: 'user', content: user }],
    maxTokens: maxTokens || 4000,
    temperature: 0.1,
    model: process.env.QUESTIONNAIRE_MODEL || process.env.CALL_ANALYSIS_MODEL || 'yandex-pro',
    reasoning: { enabled: false },
  });
  const text = typeof res === 'string' ? res : (res && (res.text || res.content || res.message)) || '';
  return parseJson(text);
}

/**
 * Шаг 1: какая услуга. Возвращает {shouldCreate, code, confidence, reason}.
 */
async function detectTemplate(aiProvider, { transcript, companyHint, templates }) {
  const list = templates || q.listTemplates();
  if (!transcript || String(transcript).trim().length < 40) {
    return { shouldCreate: false, reason: 'слишком короткая расшифровка' };
  }
  const prompt = selectPrompt.buildSelectPrompt({ templates: list, transcript, companyHint });
  let raw = null;
  try {
    raw = await callModel(aiProvider, prompt, 600);
  } catch (e) {
    return { shouldCreate: false, reason: 'ошибка модели: ' + e.message };
  }
  const verdict = selectPrompt.shouldCreateSheet(raw);
  return { ...verdict, raw };
}

/**
 * Шаг 2: заполнить поля листа.
 * Возвращает {answers, uncertain} в формате {qid: {value, quote, confident}}.
 */
async function fillByTranscript(aiProvider, { template, transcript, currentAnswers }) {
  const prompt = fillPrompt.buildFillPrompt({ template, transcript, currentAnswers });
  let raw = null;
  try {
    raw = await callModel(aiProvider, prompt, 6000);
  } catch (e) {
    return { answers: {}, uncertain: [], error: e.message };
  }
  const answers = fillPrompt.normalizeAnswers(raw, template);
  return { answers, uncertain: (raw && raw.uncertain) || [] };
}

/**
 * Полный проход: определить услугу -> создать/найти лист -> заполнить ->
 * слить (пустое заполняем, расхождения помечаем).
 *
 * @param {object} opts
 * @param {object} opts.db
 * @param {object} opts.aiProvider
 * @param {object} opts.call — строка call_history (id, transcript, answered_by, started_at, pbx_uid)
 * @param {number|null} opts.preTenderId
 * @param {string|null} opts.forceCode — оператор уже выбрал услугу вручную
 * @returns {object} отчёт
 */
async function autofillFromCall(opts) {
  const { db, aiProvider, call } = opts;
  const transcript = call && call.transcript;
  if (!transcript) return { ok: false, reason: 'нет расшифровки' };

  // Услуга: либо задана оператором, либо определяем.
  let code = opts.forceCode || null;
  let confidence = 'forced';
  let reason = 'услуга задана вручную';

  if (!code) {
    const det = await detectTemplate(aiProvider, {
      transcript,
      companyHint: call.company_hint || null,
    });
    if (!det.shouldCreate) {
      return { ok: false, skipped: true, reason: det.reason, raw: det.raw };
    }
    code = det.code;
    confidence = det.confidence;
    reason = det.reason || (det.raw && det.raw.reason) || '';
  }

  // Низкая уверенность: лист создаём, но не открываем автоматически.
  const autoOpen = confidence === 'high' || confidence === 'forced';

  const template = await store.getTemplateFromDb(db, code);
  if (!template) return { ok: false, reason: 'нет шаблона ' + code };

  // Владелец листа — тот, кто закончил разговор.
  let ownerId = null;
  let ownerReason = '';
  try {
    let segments = call.transcript_segments;
    if (typeof segments === 'string') {
      try { segments = JSON.parse(segments); } catch (_) { segments = []; }
    }
    const key = String(call.pbx_uid || call.call_id || '').replace(/^pbx_/, '');
    const tr = key ? await db.query(
      `SELECT l.started_at, l.user_id, u.name
         FROM pbx_call_legs l
         LEFT JOIN users u ON u.id = l.user_id
        WHERE (l.call_id = $1 OR l.call_id = ('pbx_' || $1))
          AND l.role IN ('transfer_blind', 'transfer_consult')
        ORDER BY l.started_at ASC`,
      [key]
    ) : { rows: [] };

    const owner = resolveOwner({
      segments: Array.isArray(segments) ? segments : [],
      transfers: tr.rows.map((r) => ({ at: r.started_at, userId: r.user_id, name: r.name })),
      firstAnsweredBy: call.answered_by || null,
      callStartedAt: call.started_at || null,
    });
    ownerId = owner.userId;
    ownerReason = owner.reason;
  } catch (_) { /* владелец не критичен для заполнения */ }

  const fill = await store.getOrCreateFill(db, {
    preTenderId: opts.preTenderId || null,
    callId: call.id,
    code,
    userId: ownerId || call.answered_by || null,
  });

  // Заполнение.
  const filled = await fillByTranscript(aiProvider, {
    template,
    transcript,
    currentAnswers: fill.answers || {},
  });

  const result = await store.applyAiAnswers(db, fill.id, filled.answers, {
    ownerUserId: ownerId,
  });

  return {
    ok: true,
    fillId: fill.id,
    code,
    confidence,
    autoOpen,
    reason,
    ownerId,
    ownerReason,
    changed: result.changed,
    conflicts: result.conflictsAdded,
    uncertain: filled.uncertain || [],
    error: filled.error || null,
  };
}

module.exports = {
  parseJson,
  callModel,
  detectTemplate,
  fillByTranscript,
  autofillFromCall,
};
