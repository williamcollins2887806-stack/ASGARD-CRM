'use strict';
/**
 * Хранилище опросных листов: чтение, запись ответов, слияние с ИИ.
 *
 * Разделение с questionnaire.js:
 *   questionnaire.js       — чистая логика (шаблон, слияние, проценты), без БД
 *   questionnaire-store.js — БД: создать, прочитать, сохранить, разрешить конфликт
 *
 * Это позволяет тестировать слияние без базы и не тащить SQL в тесты.
 */

const q = require('./questionnaire');

/** Шаблон берём из БД (он там обновляется сидером), JSON — запасной вариант. */
async function getTemplateFromDb(db, code) {
  try {
    const { rows } = await db.query(
      'SELECT code, title, purpose, blocks, version FROM questionnaire_templates WHERE code = $1 AND is_active = true',
      [String(code)]
    );
    if (rows.length) {
      const r = rows[0];
      const blocks = typeof r.blocks === 'string' ? JSON.parse(r.blocks) : r.blocks;
      return { code: r.code, title: r.title, purpose: r.purpose, blocks: blocks || [], version: r.version };
    }
  } catch (_) { /* таблицы может не быть — падаем на JSON */ }
  return q.getTemplate(code);
}

/**
 * Найти или создать лист для заявки/звонка.
 * Идемпотентно: один звонок = один лист (уникальный индекс по call_id).
 */
async function getOrCreateFill(db, { preTenderId, callId, code, userId }) {
  if (!code) throw new Error('code обязателен');
  const template = await getTemplateFromDb(db, code);
  if (!template) throw new Error('Нет шаблона ' + code);

  // Ищем по звонку — самый точный ключ.
  if (callId) {
    const { rows } = await db.query(
      'SELECT * FROM questionnaire_fills WHERE call_id = $1 LIMIT 1',
      [callId]
    );
    if (rows.length) {
      // Лист уже есть. Привязку к заявке дозаполняем, если появилась.
      if (preTenderId && !rows[0].pre_tender_id) {
        await db.query(
          'UPDATE questionnaire_fills SET pre_tender_id = $2, updated_at = NOW() WHERE id = $1',
          [rows[0].id, preTenderId]
        );
        rows[0].pre_tender_id = preTenderId;
      }
      return rows[0];
    }
  }

  // По заявке (когда звонка нет — лист открыт вручную из карточки).
  if (preTenderId) {
    const { rows } = await db.query(
      'SELECT * FROM questionnaire_fills WHERE pre_tender_id = $1 ORDER BY id DESC LIMIT 1',
      [preTenderId]
    );
    if (rows.length) return rows[0];
  }

  const { rows } = await db.query(
    `INSERT INTO questionnaire_fills
       (template_code, template_version, pre_tender_id, call_id, answers, owner_user_id,
        filled_by, filled_via, status)
     VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, $5, 'operator', 'draft')
     RETURNING *`,
    [code, template.version || 1, preTenderId || null, callId || null, userId || null]
  );

  const fill = rows[0];
  await syncPretenderMirror(db, fill, template);
  return fill;
}

/** Сохранить ответы оператора. Валидирует qid по шаблону. */
async function saveAnswers(db, fillId, answers, { userId, via = 'operator' } = {}) {
  const { rows } = await db.query('SELECT * FROM questionnaire_fills WHERE id = $1', [fillId]);
  if (!rows.length) throw new Error('Лист не найден');
  const fill = rows[0];
  const template = await getTemplateFromDb(db, fill.template_code);
  if (!template) throw new Error('Нет шаблона ' + fill.template_code);

  const valid = q.knownQids(template);
  const clean = {};
  for (const [qid, v] of Object.entries(answers || {})) {
    if (!valid.has(qid)) continue;                       // вопроса нет в листе
    clean[qid] = typeof v === 'string' ? v.trim() : v;
  }

  // Мержим с текущими: частичное сохранение не должно стирать остальное.
  const merged = { ...(fill.answers || {}), ...clean };
  const status = fill.status === 'sent' || fill.status === 'returned'
    ? fill.status                                        // клиентский контур не сбиваем
    : q.computeStatus(template, merged);

  const { rows: upd } = await db.query(
    `UPDATE questionnaire_fills
        SET answers = $2::jsonb, status = $3, filled_by = COALESCE($4, filled_by),
            filled_via = $5, updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [fillId, JSON.stringify(merged), status, userId || null, via]
  );

  const out = upd[0];
  await syncPretenderMirror(db, out, template);
  return out;
}

/**
 * Слияние ответов ИИ. Никогда не перезаписывает заполненное человеком —
 * расхождения уходят в conflicts и ждут решения.
 */
async function applyAiAnswers(db, fillId, aiAnswers, { ownerUserId } = {}) {
  const { rows } = await db.query('SELECT * FROM questionnaire_fills WHERE id = $1', [fillId]);
  if (!rows.length) throw new Error('Лист не найден');
  const fill = rows[0];
  const template = await getTemplateFromDb(db, fill.template_code);
  if (!template) throw new Error('Нет шаблона ' + fill.template_code);

  const merged = q.mergeAiAnswers(fill, template, aiAnswers);
  const status = fill.status === 'sent' || fill.status === 'returned'
    ? fill.status
    : q.computeStatus(template, merged.answers);

  const { rows: upd } = await db.query(
    `UPDATE questionnaire_fills
        SET answers = $2::jsonb,
            ai_filled = $3::jsonb,
            ai_suggested = $4::jsonb,
            conflicts = $5::jsonb,
            owner_user_id = COALESCE($6, owner_user_id),
            filled_via = CASE WHEN filled_via = 'client' THEN filled_via ELSE 'ai' END,
            status = $7,
            updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [
      fillId,
      JSON.stringify(merged.answers),
      JSON.stringify(merged.aiFilled),
      JSON.stringify(merged.aiSuggested),
      JSON.stringify(merged.conflicts),
      ownerUserId || null,
      status,
    ]
  );

  const out = upd[0];
  await syncPretenderMirror(db, out, template);
  return { fill: out, changed: merged.changed, conflictsAdded: merged.conflictsAdded };
}

/**
 * Решение по расхождению: 'accept' — взять версию ИИ, 'keep' — оставить свою.
 * В обоих случаях запись убирается из conflicts: решение принято.
 */
async function resolveConflict(db, fillId, qid, choice) {
  const { rows } = await db.query('SELECT * FROM questionnaire_fills WHERE id = $1', [fillId]);
  if (!rows.length) throw new Error('Лист не найден');
  const fill = rows[0];
  const template = await getTemplateFromDb(db, fill.template_code);
  if (!template) throw new Error('Нет шаблона ' + fill.template_code);

  const answers = { ...(fill.answers || {}) };
  const suggested = { ...(fill.ai_suggested || {}) };
  const aiFilled = { ...(fill.ai_filled || {}) };
  const conflicts = (Array.isArray(fill.conflicts) ? fill.conflicts : [])
    .filter((c) => c.qid !== qid);

  if (choice === 'accept') {
    if (!suggested[qid]) throw new Error('Нет предложения ИИ для ' + qid);
    answers[qid] = suggested[qid].value;
    aiFilled[qid] = { ...suggested[qid], accepted_at: new Date().toISOString() };
    delete suggested[qid];
  } else if (choice === 'keep') {
    delete suggested[qid];
  } else {
    throw new Error('choice должен быть accept или keep');
  }

  const status = fill.status === 'sent' || fill.status === 'returned'
    ? fill.status
    : q.computeStatus(template, answers);

  const { rows: upd } = await db.query(
    `UPDATE questionnaire_fills
        SET answers = $2::jsonb, ai_suggested = $3::jsonb,
            ai_filled = $4::jsonb, conflicts = $5::jsonb,
            status = $6, updated_at = NOW()
      WHERE id = $1
      RETURNING *`,
    [fillId, JSON.stringify(answers), JSON.stringify(suggested), JSON.stringify(aiFilled),
      JSON.stringify(conflicts), status]
  );

  const out = upd[0];
  await syncPretenderMirror(db, out, template);
  return out;
}

/** Зеркало статуса и процента в pre_tender_requests — для бейджа в канбане. */
async function syncPretenderMirror(db, fill, template) {
  if (!fill || !fill.pre_tender_id) return;
  const pct = q.completionPct(template, fill.answers || {});
  try {
    await db.query(
      `UPDATE pre_tender_requests
          SET questionnaire_status = $2,
              questionnaire_code = $3,
              questionnaire_pct = $4,
              updated_at = NOW()
        WHERE id = $1`,
      [fill.pre_tender_id, fill.status, fill.template_code, pct]
    );
  } catch (_) { /* не критично: бейдж — украшение, данные целы */ }
}

/** Полный лист для отдачи на фронт: шаблон + ответы + прогресс. */
async function getFillView(db, fillId) {
  const { rows } = await db.query(
    `SELECT f.*, u.name AS owner_name
       FROM questionnaire_fills f
       LEFT JOIN users u ON u.id = f.owner_user_id
      WHERE f.id = $1`,
    [fillId]
  );
  if (!rows.length) return null;
  const fill = rows[0];
  const template = await getTemplateFromDb(db, fill.template_code);
  if (!template) return { fill, template: null, pct: 0, blocks: [] };
  return {
    fill,
    template,
    pct: q.completionPct(template, fill.answers || {}),
    blocks: q.blockProgress(template, fill.answers || {}),
  };
}

async function findByPreTender(db, preTenderId) {
  const { rows } = await db.query(
    'SELECT * FROM questionnaire_fills WHERE pre_tender_id = $1 ORDER BY id DESC LIMIT 1',
    [preTenderId]
  );
  return rows[0] || null;
}

async function findByCall(db, callId) {
  const { rows } = await db.query(
    'SELECT * FROM questionnaire_fills WHERE call_id = $1 LIMIT 1',
    [callId]
  );
  return rows[0] || null;
}

module.exports = {
  getTemplateFromDb,
  getOrCreateFill,
  saveAnswers,
  applyAiAnswers,
  resolveConflict,
  syncPretenderMirror,
  getFillView,
  findByPreTender,
  findByCall,
};
