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

/**
 * Допустимые статусы трассы (D-580, WP1-1.3).
 * `running` — идёт; `done`/`error`/`cancelled` — закрыта; `interrupted` —
 * прервана рестартом/свипером; `awaiting_confirm`/`awaiting_user` — ждёт
 * решения РП. Всё остальное не пишем: иначе опечатка в статусе оставит
 * трассу навсегда «активной» и экран «Прогоны Мимира» будет врать.
 */
const TRACE_STATUSES = new Set([
  'running', 'done', 'error', 'interrupted', 'awaiting_confirm', 'awaiting_user', 'cancelled',
]);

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
  if (p.level != null) put('level', String(p.level).slice(0, 8));
  if (p.status != null) {
    const st = String(p.status).slice(0, 32);
    if (TRACE_STATUSES.has(st)) put('status', st);
  }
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

/**
 * Закрыть «зависшие» трассы (D-580, WP1-1.3).
 *
 * Почему: `sweepStaleRuns` закрывал прогоны в `mimir_chat_runs`, а
 * `mimir_chat_traces` не трогал — trace 6 навсегда оставался `running`,
 * trace 1 — `awaiting_confirm`. На экране «Прогоны Мимира» это выглядит как
 * вечно идущий разбор.
 *
 * Правила:
 *  - трасса ссылается на мёртвый прогон (`run_id` нет среди `running`-прогонов
 *    либо прогон уже не `running`) → `interrupted`;
 *  - `running` старше 10 минут без обновления → `interrupted`;
 *  - `awaiting_confirm`/`awaiting_user` старше 60 минут → `interrupted`.
 *
 * @returns {Promise<{closed:number}>}
 */
async function sweepStaleTraces(db, log, opts) {
  const logger = log || { warn: () => {}, info: () => {} };
  const o = opts || {};
  const runningStaleMin = Number(o.runningStaleMin) || 10;
  const awaitingStaleMin = Number(o.awaitingStaleMin) || 60;
  if (!db) return { closed: 0 };
  try {
    let closed = 0;
    // 1) По мёртвым run_id: трасса running, а прогон уже не running/нет его.
    try {
      const r1 = await db.query(
        `UPDATE mimir_chat_traces t
            SET status = 'interrupted',
                error_text = COALESCE(t.error_text, 'Трасса закрыта: прогон уже не выполняется'),
                finished_at = COALESCE(t.finished_at, NOW()),
                updated_at = NOW()
          WHERE t.status = 'running'
            AND t.run_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM mimir_chat_runs r WHERE r.id = t.run_id AND r.status = 'running'
            )`
      );
      closed += r1.rowCount || 0;
    } catch (e) {
      if (String(e.code || '') !== '42P01') logger.warn('[mimir-chat] sweepStaleTraces by run: ' + e.message);
    }
    // 2) По возрасту: running > N минут, awaiting_* > M минут.
    try {
      const r2 = await db.query(
        `UPDATE mimir_chat_traces
            SET status = 'interrupted',
                error_text = COALESCE(error_text, 'Трасса закрыта по возрасту: ответ не завершён'),
                finished_at = COALESCE(finished_at, NOW()),
                updated_at = NOW()
          WHERE (status = 'running' AND updated_at < NOW() - ($1::int * INTERVAL '1 minute'))
             OR (status IN ('awaiting_confirm','awaiting_user')
                 AND updated_at < NOW() - ($2::int * INTERVAL '1 minute'))`,
        [runningStaleMin, awaitingStaleMin]
      );
      closed += r2.rowCount || 0;
    } catch (e) {
      if (String(e.code || '') !== '42P01') logger.warn('[mimir-chat] sweepStaleTraces by age: ' + e.message);
    }
    if (closed > 0) logger.warn('[mimir-chat] sweepStaleTraces: закрыто трасс ' + closed);
    return { closed };
  } catch (e) {
    if (String(e.code || '') !== '42P01') logger.warn('[mimir-chat] sweepStaleTraces: ' + e.message);
    return { closed: 0 };
  }
}

module.exports = {
  TRACE_STATUSES,
  startTrace,
  touchTrace,
  appendToolCall,
  finishTrace,
  sweepStaleTraces,
  listTraces,
  getTrace,
};
