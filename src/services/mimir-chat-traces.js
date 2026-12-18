'use strict';
/**
 * mimir-chat-traces.js — запись трассы хода Мимира (V575).
 * Для экрана «Прогоны Мимира» и живых проверок навигации.
 */

async function startTrace(db, {
  runId, conversationId, userId, level, question,
}) {
  if (!db) return null;
  try {
    const r = await db.query(
      `INSERT INTO mimir_chat_traces
         (run_id, conversation_id, user_id, level, question, status, started_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,'running',NOW(),NOW())
       RETURNING id`,
      [
        runId || null,
        Number(conversationId) || 0,
        Number(userId) || 0,
        String(level || 'L1').slice(0, 8),
        String(question || '').slice(0, 2000),
      ]
    );
    return r.rows[0] ? Number(r.rows[0].id) : null;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    return null;
  }
}

async function touchTrace(db, traceId, patch) {
  if (!db || !traceId) return;
  const p = patch || {};
  const sets = [];
  const vals = [traceId];
  const put = (col, val, cast) => {
    vals.push(val);
    sets.push(col + ' = $' + vals.length + (cast || ''));
  };
  if (p.iterations != null) put('iterations', Number(p.iterations) || 0);
  if (p.status != null) put('status', String(p.status).slice(0, 32));
  if (p.toolCalls != null) put('tool_calls', JSON.stringify(p.toolCalls), '::jsonb');
  if (p.checklist != null) put('checklist', JSON.stringify(p.checklist), '::jsonb');
  if (p.notes != null) put('notes', JSON.stringify(p.notes), '::jsonb');
  if (p.findings != null) put('findings', JSON.stringify(p.findings), '::jsonb');
  if (p.answerExcerpt != null) put('answer_excerpt', String(p.answerExcerpt).slice(0, 4000));
  if (p.tokensIn != null) put('tokens_in', Number(p.tokensIn) || 0);
  if (p.tokensOut != null) put('tokens_out', Number(p.tokensOut) || 0);
  if (p.durationMs != null) put('duration_ms', Number(p.durationMs) || 0);
  if (p.errorText != null) put('error_text', String(p.errorText).slice(0, 2000));
  if (p.finished) sets.push('finished_at = NOW()');
  if (!sets.length) return;
  sets.push('updated_at = NOW()');
  try {
    await db.query(
      'UPDATE mimir_chat_traces SET ' + sets.join(', ') + ' WHERE id = $1',
      vals
    );
  } catch (_) { /* журнал не валит ход */ }
}

async function appendToolCall(db, traceId, call, previous) {
  const list = Array.isArray(previous) ? previous.slice() : [];
  list.push({
    name: String(call.name || ''),
    ok: call.ok !== false,
    ms: Number(call.ms) || 0,
    args_brief: String(call.argsBrief || '').slice(0, 200),
    result_chars: Number(call.resultChars) || 0,
    error: call.error ? String(call.error).slice(0, 300) : undefined,
  });
  // Не раздуваем JSONB
  const trimmed = list.slice(-80);
  await touchTrace(db, traceId, { toolCalls: trimmed, iterations: trimmed.length });
  return trimmed;
}

async function finishTrace(db, traceId, patch) {
  await touchTrace(db, traceId, Object.assign({}, patch || {}, {
    finished: true,
    status: (patch && patch.status) || 'done',
  }));
}

async function listTraces(db, {
  userId, seeAll, level, since, limit,
}) {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const params = [];
  const where = [];
  if (!seeAll) {
    params.push(Number(userId) || 0);
    where.push('t.user_id = $' + params.length);
  } else if (userId) {
    params.push(Number(userId));
    where.push('t.user_id = $' + params.length);
  }
  if (level) {
    params.push(String(level));
    where.push('t.level = $' + params.length);
  }
  if (since) {
    params.push(since);
    where.push('t.started_at >= $' + params.length + '::timestamptz');
  }
  params.push(lim);
  const sql = `
    SELECT t.id, t.run_id, t.conversation_id, t.user_id, t.level, t.question,
           t.status, t.iterations, t.duration_ms, t.started_at, t.finished_at,
           jsonb_array_length(COALESCE(t.tool_calls, '[]'::jsonb)) AS tools_count,
           u.name AS user_name
      FROM mimir_chat_traces t
      LEFT JOIN users u ON u.id = t.user_id
     ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY t.id DESC
     LIMIT $${params.length}`;
  try {
    const r = await db.query(sql, params);
    return r.rows;
  } catch (e) {
    if (String(e.code || '') === '42P01') return [];
    throw e;
  }
}

async function getTrace(db, id, { userId, seeAll }) {
  try {
    const r = await db.query(
      `SELECT t.*, u.name AS user_name
         FROM mimir_chat_traces t
         LEFT JOIN users u ON u.id = t.user_id
        WHERE t.id = $1`,
      [Number(id) || 0]
    );
    const row = r.rows[0];
    if (!row) return null;
    if (!seeAll && Number(row.user_id) !== Number(userId)) return null;
    return row;
  } catch (e) {
    if (String(e.code || '') === '42P01') return null;
    throw e;
  }
}

module.exports = {
  startTrace,
  touchTrace,
  appendToolCall,
  finishTrace,
  listTraces,
  getTrace,
};
