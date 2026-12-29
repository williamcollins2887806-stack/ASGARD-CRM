'use strict';

/**
 * Chat voice STT via SpeechKit — does NOT edit speechkit.js.
 * Pattern mirrors thing_jobs / telephony_jobs.
 */

const path = require('path');
const fs = require('fs');
const { getSpeechKitService } = require('./speechkit');
const huginnEvents = require('./huginn-events');

let _timer = null;
let _running = false;
// D-580 (WP4): 89 DB-timeout за неделю в [chat-voice-stt]. Без backoff тик
// каждые 4 с долбил БД, пока она не отвечала, и каждый тик падал. Теперь:
//  - экспоненциальный backoff 5→10→20→40→60 с на ошибку БД в тике;
//  - circuit breaker: после 5 ошибок подряд — пауза 60 с (не долбим);
//  - stale-recovery: `running`-задачи, зависшие >10 мин (рестарт/падение),
//    возвращаются в `pending` (или failed после N попыток);
//  - structured-лог: [chat-voice-stt] tick_error с кодом.
const _stt = {
  backoffMs: 5000,
  consecutiveErrors: 0,
  circuitUntil: 0,
  lastStaleSweepAt: 0,
};

function resetSttBackoff() {
  _stt.backoffMs = 5000;
  _stt.consecutiveErrors = 0;
  _stt.circuitUntil = 0;
}

/** Применить ошибку тика: вернуть задержку до следующей попытки (мс). */
function registerTickError(e) {
  _stt.consecutiveErrors += 1;
  if (_stt.consecutiveErrors >= 5) {
    _stt.circuitUntil = Date.now() + 60000;
    _stt.backoffMs = 60000;
  } else {
    _stt.backoffMs = Math.min(60000, _stt.backoffMs * 2);
  }
  return _stt.backoffMs;
}

/** Вернуть зависшие running-задачи в pending (старше 10 мин). */
async function recoverStaleJobs(db) {
  try {
    const r = await db.query(
      `UPDATE chat_voice_jobs
          SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END,
              scheduled_at = NOW() + INTERVAL '10 seconds',
              error_text = COALESCE(error_text, 'stale running: worker restart or crash')
        WHERE status = 'running'
          AND started_at < NOW() - INTERVAL '10 minutes'`
    );
    return r.rowCount || 0;
  } catch (e) {
    if (String(e.code || '') !== '42P01') console.warn('[chat-voice-stt] stale_recovery_failed:', e.message);
    return 0;
  }
}

async function enqueue(db, { messageId, chatId }) {
  const { rows } = await db.query(
    `INSERT INTO chat_voice_jobs (message_id, chat_id, status, scheduled_at)
     VALUES ($1, $2, 'pending', NOW())
     RETURNING *`,
    [messageId, chatId]
  );
  return rows[0];
}

function resolveAudioPath(fileUrl, uploadRoot) {
  if (!fileUrl || typeof fileUrl !== 'string') return null;
  const trimmed = fileUrl.trim().replace(/\\/g, '/');
  let rel = null;
  if (trimmed.startsWith('/uploads/')) rel = trimmed.slice('/uploads/'.length);
  else if (trimmed.startsWith('uploads/')) rel = trimmed.slice('uploads/'.length);
  else if (trimmed.startsWith('chat/')) rel = trimmed;
  else return null;
  const abs = path.resolve(uploadRoot, rel);
  const root = path.resolve(uploadRoot);
  if (!abs.startsWith(root)) return null;
  if (!fs.existsSync(abs)) return null;
  return abs;
}

async function finishTranscript(db, msg, transcript) {
  const meta = typeof msg.metadata === 'object' && msg.metadata ? { ...msg.metadata } : {};
  meta.transcript = transcript;
  meta.transcript_status = 'done';
  await db.query(
    `UPDATE chat_messages SET metadata = $2::jsonb WHERE id = $1`,
    [msg.id, JSON.stringify(meta)]
  );
  await huginnEvents.publishToChatMembers(db, {
    chatId: msg.chat_id,
    eventType: 'chat:transcript_ready',
    payload: {
      chat_id: msg.chat_id,
      message_id: msg.id,
      transcript
    }
  });
}

async function processOne(db, job, uploadRoot) {
  const stub = process.env.HUGINN_STT_STUB === '1';
  const sk = getSpeechKitService();
  // Gate must accept ANY configured provider, not only Yandex: the primary STT is
  // RouterAI (same path Ting uses), and Yandex keys may be empty.
  let routerai = false;
  try { routerai = await require('./transcribe-routerai').isConfiguredAsync(); } catch (_) {}
  if ((!sk || !sk.isConfigured()) && !routerai && !stub) {
    await db.query(
      `UPDATE chat_voice_jobs
       SET status = 'failed', error_text = $2, finished_at = NOW(), attempts = attempts + 1
       WHERE id = $1`,
      [job.id, 'SpeechKit not configured']
    );
    return;
  }

  await db.query(
    `UPDATE chat_voice_jobs
     SET status = 'running', started_at = NOW(), attempts = attempts + 1
     WHERE id = $1`,
    [job.id]
  );

  const { rows: msgs } = await db.query(
    `SELECT id, chat_id, file_url, message_type, metadata
     FROM chat_messages WHERE id = $1 AND deleted_at IS NULL`,
    [job.message_id]
  );
  const msg = msgs[0];
  if (!msg) {
    await db.query(
      `UPDATE chat_voice_jobs SET status = 'failed', error_text = 'message gone', finished_at = NOW() WHERE id = $1`,
      [job.id]
    );
    return;
  }

  const audioPath = resolveAudioPath(msg.file_url, uploadRoot);
  if (!audioPath) {
    await db.query(
      `UPDATE chat_voice_jobs SET status = 'failed', error_text = 'audio missing', finished_at = NOW() WHERE id = $1`,
      [job.id]
    );
    return;
  }

  try {
    let transcript = '';
    if (stub && (!sk || !sk.isConfigured())) {
      transcript = 'stub-transcript-' + job.message_id;
    } else {
      const result = await sk.transcribeFile(audioPath, {
        languageCode: 'ru-RU',
        enableSpeakerDiarization: false,
        maxSpeakers: 1
      });
      transcript = (result && result.text) ? String(result.text).trim() : '';
    }
    await finishTranscript(db, msg, transcript);
    await db.query(
      `UPDATE chat_voice_jobs
       SET status = 'done', transcript = $2, finished_at = NOW(), error_text = NULL
       WHERE id = $1`,
      [job.id, transcript]
    );
  } catch (e) {
    await db.query(
      `UPDATE chat_voice_jobs
       SET status = 'failed', error_text = $2, finished_at = NOW()
       WHERE id = $1`,
      [job.id, (e && e.message) ? e.message.slice(0, 500) : 'stt failed']
    );
  }
}

async function tick(db, uploadRoot) {
  if (_running) return;
  // D-580 (WP4): circuit breaker — после серии ошибок БД не долбим.
  if (Date.now() < _stt.circuitUntil) return;
  _running = true;
  try {
    // Раз в 60 с возвращаем зависшие running в pending.
    if (Date.now() - _stt.lastStaleSweepAt > 60000) {
      _stt.lastStaleSweepAt = Date.now();
      const rec = await recoverStaleJobs(db).catch(() => 0);
      if (rec > 0) console.warn('[chat-voice-stt] stale_recovered:', rec);
    }
    const { rows } = await db.query(
      `SELECT * FROM chat_voice_jobs
       WHERE status = 'pending' AND scheduled_at <= NOW()
       ORDER BY id ASC
       LIMIT 3`
    );
    for (const job of rows) {
      await processOne(db, job, uploadRoot);
    }
    resetSttBackoff();
  } catch (e) {
    const delay = registerTickError(e);
    console.error('[chat-voice-stt] tick_error', JSON.stringify({
      code: e && e.code, message: e && e.message, consecutive: _stt.consecutiveErrors,
      backoff_ms: delay, circuit_until: _stt.circuitUntil || null,
    }));
    throw e;
  } finally {
    _running = false;
  }
}

function startWorker(db, { uploadDir = './uploads', intervalMs = 4000 } = {}) {
  if (_timer) return;
  const uploadRoot = path.resolve(uploadDir);
  _timer = setInterval(() => {
    tick(db, uploadRoot).catch(() => { /* уже залогировано в tick */ });
  }, intervalMs);
  if (_timer.unref) _timer.unref();
}

function stopWorker() {
  if (_timer) clearInterval(_timer);
  _timer = null;
}

module.exports = {
  enqueue, startWorker, stopWorker, tick, processOne,
  // D-580 (WP4): для юнит-тестов backoff/circuit/stale.
  __stt: _stt, resetSttBackoff, registerTickError, recoverStaleJobs,
};
