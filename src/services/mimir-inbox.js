'use strict';
/**
 * mimir-inbox.js — входящие сообщения беседы во время активного хода (D-580, WP5).
 *
 * Проблема: второй вопрос во время ответа отбрасывался 409 RUN_IN_PROGRESS,
 * сообщение терялось. Теперь сообщения во время хода:
 *   mode='steer' (по умолчанию) — вклиниваются в текущий ход на следующем
 *     шаге (как Cursor «Steer without interrupting»);
 *   mode='queue' — ждут окончания текущего ответа и обрабатываются следующим
 *     ходом в том же SSE-потоке.
 *
 * Таблица `mimir_message_inbox` (V580). Ошибки таблицы (42P01) не валят чат.
 */
const MAX_PENDING = 10;

async function enqueue(db, { conversationId, userId, runId, mode, text, attachments, messageId }) {
  const convId = Number(conversationId) || 0;
  if (!convId) return { ok: false, error: 'нужен conversation_id' };
  const m = String(mode || 'steer') === 'queue' ? 'queue' : 'steer';
  const t = String(text || '').trim();
  if (!t) return { ok: false, error: 'пустое сообщение' };
  try {
    const cnt = await db.query(
      `SELECT count(*)::int AS n FROM mimir_message_inbox
        WHERE conversation_id = $1 AND status = 'pending'`, [convId]
    );
    const pending = Number((cnt.rows[0] && cnt.rows[0].n) || 0);
    if (pending >= MAX_PENDING) {
      return { ok: false, code: 'INBOX_FULL', error: 'Слишком много сообщений в очереди (максимум ' + MAX_PENDING + ')' };
    }
    const r = await db.query(
      `INSERT INTO mimir_message_inbox
         (conversation_id, user_id, run_id, mode, status, text, attachments, message_id)
       VALUES ($1,$2,$3,$4,'pending',$5,$6::jsonb,$7)
       RETURNING id, mode, status, text, created_at`,
      [convId, Number(userId) || 0, runId || null, m, t.slice(0, 20000),
        attachments ? JSON.stringify(attachments) : null, messageId || null]
    );
    return { ok: true, row: r.rows[0] };
  } catch (e) {
    if (String(e.code || '') === '42P01') {
      return { ok: false, code: 'NO_TABLE', error: 'таблица inbox не применена (V580)' };
    }
    return { ok: false, error: e.message || 'ошибка записи в inbox' };
  }
}

async function pendingByMode(db, conversationId, mode) {
  const convId = Number(conversationId) || 0;
  if (!convId) return [];
  try {
    const r = await db.query(
      `SELECT id, user_id, run_id, mode, text, attachments, message_id, created_at
         FROM mimir_message_inbox
        WHERE conversation_id = $1 AND status = 'pending' AND mode = $2
        ORDER BY id ASC LIMIT 10`,
      [convId, String(mode) === 'queue' ? 'queue' : 'steer']
    );
    return r.rows || [];
  } catch (e) {
    if (String(e.code || '') === '42P01') return [];
    throw e;
  }
}

async function pendingSteer(db, conversationId) { return pendingByMode(db, conversationId, 'steer'); }
async function pendingQueue(db, conversationId) { return pendingByMode(db, conversationId, 'queue'); }

async function markDelivered(db, id) {
  const iid = Number(id) || 0;
  if (!iid) return false;
  try {
    const r = await db.query(
      `UPDATE mimir_message_inbox
          SET status = 'delivered', delivered_at = NOW()
        WHERE id = $1 AND status = 'pending'`, [iid]
    );
    return (r.rowCount || 0) > 0;
  } catch (_) { return false; }
}

async function cancel(db, id, reason) {
  const iid = Number(id) || 0;
  if (!iid) return false;
  try {
    const r = await db.query(
      `UPDATE mimir_message_inbox
          SET status = 'cancelled', delivered_at = COALESCE(delivered_at, NOW())
        WHERE id = $1 AND status = 'pending'`, [iid]
    );
    void reason;
    return (r.rowCount || 0) > 0;
  } catch (_) { return false; }
}

async function pendingCount(db, conversationId) {
  const convId = Number(conversationId) || 0;
  if (!convId) return 0;
  try {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM mimir_message_inbox
        WHERE conversation_id = $1 AND status = 'pending'`, [convId]
    );
    return Number((r.rows[0] && r.rows[0].n) || 0);
  } catch (_) { return 0; }
}

/** Забрать все pending (steer+queue) при старте нового хода, чтобы не потерять. */
async function drainPending(db, conversationId) {
  const convId = Number(conversationId) || 0;
  if (!convId) return [];
  try {
    const r = await db.query(
      `UPDATE mimir_message_inbox
          SET status = 'delivered', delivered_at = NOW()
        WHERE conversation_id = $1 AND status = 'pending'
        RETURNING id, mode, text, attachments, message_id, created_at`,
      [convId]
    );
    return r.rows || [];
  } catch (_) { return []; }
}

/** Отменить pending старше 30 минут (sweeper: честно, не обработано). */
async function expireOld(db) {
  try {
    const r = await db.query(
      `UPDATE mimir_message_inbox
          SET status = 'cancelled', delivered_at = COALESCE(delivered_at, NOW())
        WHERE status = 'pending' AND created_at < NOW() - INTERVAL '30 minutes'`
    );
    return r.rowCount || 0;
  } catch (_) { return 0; }
}

module.exports = {
  MAX_PENDING, enqueue, pendingSteer, pendingQueue, markDelivered, cancel,
  pendingCount, drainPending, expireOld,
};
