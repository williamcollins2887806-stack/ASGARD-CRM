'use strict';

/**
 * ASGARD CRM — Telephony Job Queue
 * PostgreSQL-based async job processing with retry and monitoring
 */

class TelephonyJobQueue {
  constructor(db, logger) {
    this.db = db;
    this.logger = logger || console;
    this._running = false;
    this._pollInterval = null;
    this._pollMs = 5000;
    this._handlers = {};
    // D-578: circuit breaker для мёртвого STT (402 / нет провайдеров).
    // Без него infra-retry с откатом attempts давал delay=10с навечно и
    // забивал лог (12.12.2026: ~28k «whisper failed» за двое суток).
    this._sttCircuitUntil = 0;
    this._sttCircuitLogged = false;
    this._dbBackoffUntil = 0;
    this._dbBackoffMs = 0;
  }

  register(jobType, handler) {
    this._handlers[jobType] = handler;
  }

  async enqueue(jobType, callId, payload = {}, scheduledAt = null) {
    try {
      // Не плодим второй активный job того же типа на звонок (uq_telephony_jobs_active_per_call_type).
      if (callId != null) {
        const existing = await this.db.query(
          `SELECT id FROM telephony_jobs
            WHERE call_id = $1 AND job_type = $2
              AND status IN ('pending', 'processing', 'retry')
            LIMIT 1`,
          [callId, jobType]
        );
        if (existing.rows.length) {
          this.logger.info(`[JobQueue] Skip enqueue ${jobType} for call ${callId}: already active #${existing.rows[0].id}`);
          return existing.rows[0].id;
        }
      }

      const result = await this.db.query(
        `INSERT INTO telephony_jobs (job_type, call_id, payload, scheduled_at)
         VALUES ($1, $2, $3, COALESCE($4, NOW()))
         RETURNING id`,
        [jobType, callId, JSON.stringify(payload), scheduledAt]
      );
      this.logger.info(`[JobQueue] Enqueued ${jobType} for call ${callId}, job #${result.rows[0].id}`);
      return result.rows[0].id;
    } catch (err) {
      // unique violation — другой воркер успел вставить
      if (err && (err.code === '23505' || /unique/i.test(err.message || ''))) {
        this.logger.info(`[JobQueue] Enqueue race for ${jobType} call ${callId}: ${err.message}`);
        return null;
      }
      throw err;
    }
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.logger.info('[JobQueue] Worker started');
    // D-543: перед стартом вернуть в очередь задания, зависшие в 'processing'.
    // Если процесс убили (OOM/deploy/ребут) в момент работы, job навсегда
    // остаётся 'processing': _processNext берёт только pending/retry, а
    // enqueue блокирует дубли по uq_telephony_jobs_active_per_call_type.
    // Итог — звонок больше НИКОГДА не расшифруется (на проде 06.12.2026:
    // job #187 висел 29 дней, #401 — 4 дня).
    this._reclaimStuck().catch((e) =>
      this.logger.error('[JobQueue] reclaim stuck failed: ' + (e && e.message)));
    this._pollInterval = setInterval(() => this._processNext(), this._pollMs);
    this._processNext();
  }

  /**
   * D-543: вернуть в 'retry' задания, застрявшие в 'processing' дольше порога.
   * Порог 30 минут: реальная расшифровка + анализ укладываются в минуты;
   * всё, что висит дольше, — следствие жёсткого убийства процесса.
   */
  async _reclaimStuck() {
    const { rows } = await this.db.query(
      `UPDATE telephony_jobs
         SET status = CASE WHEN attempts < max_attempts THEN 'retry' ELSE 'failed' END,
             error = COALESCE(NULLIF(error, ''), 'reclaimed: stuck processing'),
             scheduled_at = CASE WHEN attempts < max_attempts THEN NOW() ELSE scheduled_at END,
             completed_at = CASE WHEN attempts < max_attempts THEN completed_at ELSE NOW() END
       WHERE status = 'processing'
         AND started_at < NOW() - INTERVAL '30 minutes'
       RETURNING id, status`
    );
    if (rows.length) {
      const back = rows.filter((r) => r.status === 'retry').map((r) => r.id);
      const dead = rows.filter((r) => r.status === 'failed').map((r) => r.id);
      this.logger.info(
        `[JobQueue] зависшие processing возвращены в очередь: ${back.length}`
        + (back.length ? ` (#${back.join(', #')})` : '')
        + (dead.length ? `; помечены failed (попытки исчерпаны): ${dead.length} (#${dead.join(', #')})` : '')
      );
    }
    return rows.length;
  }

  stop() {
    this._running = false;
    if (this._pollInterval) {
      clearInterval(this._pollInterval);
      this._pollInterval = null;
    }
    this.logger.info('[JobQueue] Worker stopped');
  }

  /** Деньги / 402 / казна провайдера пуста. */
  _isFundsError(err) {
    const code = String((err && err.code) || '').toLowerCase();
    const msg = String((err && err.message) || '');
    const status = Number(err && (err.status || err.statusCode)) || 0;
    if (code === 'insufficient_funds') return true;
    if (status === 402) return true;
    if (/недостаточно средств|insufficient.*(funds|balance|credit)|payment required|\b402\b/i.test(msg)) return true;
    return false;
  }

  /**
   * STT полностью мёртв: все провайдеры упали / нет локального whisper /
   * ключ SpeechKit 401. Это не «подожди 10с» — нужен circuit breaker.
   */
  _isSttDeadError(err) {
    if (this._isFundsError(err)) return true;
    const code = String((err && err.code) || '').toLowerCase();
    const msg = String((err && err.message) || '');
    const status = Number(err && (err.status || err.statusCode)) || 0;
    if (status === 401 || code === 'auth' || code === 'unauthorized') {
      if (/speechkit|stt|whisper|routerai|transcrib/i.test(msg) || /speechkit|stt/i.test(code)) return true;
    }
    if (/STT:\s*ни один провайдер|whisper failed|whisper produced no|ffmpeg convert failed/i.test(msg)) return true;
    if (/Unknown api key|UNAUTHORIZED/i.test(msg) && /speech|stt|yandex/i.test(msg)) return true;
    return false;
  }

  _openSttCircuit(err, ttlMs = 30 * 60 * 1000) {
    const until = Date.now() + ttlMs;
    if (until > this._sttCircuitUntil) this._sttCircuitUntil = until;
    if (!this._sttCircuitLogged) {
      this._sttCircuitLogged = true;
      this.logger.error(
        `[JobQueue] STT circuit OPEN на ${Math.round(ttlMs / 60000)} мин: ${String((err && err.message) || err).slice(0, 180)}`
      );
    }
  }

  _retryDelaySeconds(job, err) {
    const attempts = Math.max(Number(job.attempts) || 1, 1);
    if (this._isFundsError(err) || this._isSttDeadError(err)) {
      // Деньги/мёртвый STT — 15–60 мин, не 10с
      const n = Math.min(attempts, 4);
      return [900, 1800, 2700, 3600][n - 1] || 3600;
    }
    const code = String((err && err.code) || '').toLowerCase();
    const msg = String((err && err.message) || '');
    if (code === 'rate_limit' || /rate.?limit/i.test(msg)) {
      return Math.min(Math.pow(2, attempts) * 30, 600);
    }
    // default exponential: 10s, 20s, 40s…
    return Math.pow(2, attempts) * 10;
  }

  _shouldCountAttempt(err) {
    // Сеть / rate-limit / таймаут пула — infra, не жжём max_attempts.
    // provider_error / empty_response / whisper failed — СЧИТАЕМ: иначе
    // attempts откатывается в 0 → delay всегда 10с → шторм логов.
    if (this._isFundsError(err)) return false;
    const code = String((err && err.code) || '').toLowerCase();
    if (['rate_limit', 'timeout', 'network'].includes(code)) return false;
    const msg = String((err && err.message) || '');
    if (/rate.?limit|ECONN|ETIMEDOUT|socket hang up|connection (terminated|timeout)|timeout exceeded when trying to connect/i.test(msg)) {
      return false;
    }
    // Мёртвый STT без 402 — считаем попытку (быстрый fail после max_attempts),
    // плюс открываем circuit, чтобы sweep не крутил очередь каждые 5с.
    return true;
  }

  /** Потолок возраста infra-retry: funds/STT — 6ч, прочая сеть — 24ч. */
  _infraMaxAgeHours(err) {
    if (this._isFundsError(err) || this._isSttDeadError(err)) return 6;
    return 24;
  }

  async _processNext() {
    if (!this._running) return;
    if (Date.now() < this._dbBackoffUntil) return;
    try {
      const result = await this.db.query(
        `UPDATE telephony_jobs
         SET status = 'processing', started_at = NOW(), attempts = attempts + 1
         WHERE id = (
           SELECT id FROM telephony_jobs
           WHERE status IN ('pending', 'retry')
             AND scheduled_at <= NOW()
             AND attempts < max_attempts
           ORDER BY scheduled_at ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING *`
      );

      if (!result.rows.length) return;

      const job = result.rows[0];

      // Circuit: transcribe не трогаем, пока STT мёртв — откладываем пачкой.
      if (
        job.job_type === 'transcribe'
        && Date.now() < this._sttCircuitUntil
      ) {
        const delaySec = Math.max(60, Math.ceil((this._sttCircuitUntil - Date.now()) / 1000));
        await this.db.query(
          `UPDATE telephony_jobs
             SET status = 'retry',
                 attempts = GREATEST(attempts - 1, 0),
                 scheduled_at = NOW() + ($1 || ' seconds')::interval,
                 error = COALESCE(error, 'stt circuit open')
           WHERE id = $2`,
          [String(delaySec), job.id]
        );
        return;
      }

      const handler = this._handlers[job.job_type];

      if (!handler) {
        await this._failJob(job.id, `No handler registered for job type: ${job.job_type}`);
        return;
      }

      try {
        await handler(job);
        await this.db.query(
          `UPDATE telephony_jobs SET status = 'done', completed_at = NOW() WHERE id = $1`,
          [job.id]
        );
        this.logger.info(`[JobQueue] Job #${job.id} (${job.job_type}) completed`);
        // Успех STT — закрыть circuit
        if (job.job_type === 'transcribe' && this._sttCircuitUntil) {
          this._sttCircuitUntil = 0;
          this._sttCircuitLogged = false;
          this.logger.info('[JobQueue] STT circuit CLOSED (успешная расшифровка)');
        }
      } catch (err) {
        if (job.job_type === 'transcribe' && this._isSttDeadError(err)) {
          this._openSttCircuit(err);
        }

        const countAttempt = this._shouldCountAttempt(err);
        if (!countAttempt) {
          // откатить счётчик попыток за infra — ждём деньги/сеть
          await this.db.query(
            `UPDATE telephony_jobs SET attempts = GREATEST(attempts - 1, 0) WHERE id = $1`,
            [job.id]
          );
          job.attempts = Math.max((job.attempts || 1) - 1, 0);
        }

        const shouldRetry = (countAttempt ? job.attempts < job.max_attempts : true)
          && err.retryable !== false;
        let infraExpired = false;
        if (!countAttempt && job.created_at) {
          const ageH = (Date.now() - new Date(job.created_at).getTime()) / 3600000;
          if (ageH > this._infraMaxAgeHours(err)) infraExpired = true;
        }
        // Если STT мёртв и попытки сожжены — тоже failed
        const newStatus = (!shouldRetry || infraExpired) ? 'failed' : 'retry';
        let retryDelay = this._retryDelaySeconds(job, err);
        if (newStatus === 'retry' && this._isSttDeadError(err) && this._sttCircuitUntil) {
          retryDelay = Math.max(retryDelay, Math.ceil((this._sttCircuitUntil - Date.now()) / 1000));
        }

        await this.db.query(
          `UPDATE telephony_jobs
           SET status = $1::varchar, error = $2,
               scheduled_at = CASE WHEN $1::text = 'retry' THEN NOW() + ($3 || ' seconds')::interval ELSE scheduled_at END,
               completed_at = CASE WHEN $1::text = 'failed' THEN NOW() ELSE completed_at END
           WHERE id = $4`,
          [newStatus, err.message, String(retryDelay), job.id]
        );

        this.logger.error(`[JobQueue] Job #${job.id} (${job.job_type}) ${newStatus}: ${err.message}`);
      }

      if (this._running) setImmediate(() => this._processNext());
    } catch (err) {
      this.logger.error('[JobQueue] Worker error: ' + err.message);
      // D-578: при обрыве пула БД не долбить каждую секунду — backoff 5→60с
      const msg = String((err && err.message) || '');
      if (/connection (terminated|timeout)|timeout exceeded when trying to connect|ECONN|ETIMEDOUT/i.test(msg)) {
        this._dbBackoffMs = Math.min(Math.max(this._dbBackoffMs * 2, 5000), 60000);
        this._dbBackoffUntil = Date.now() + this._dbBackoffMs;
        this.logger.warn(`[JobQueue] DB backoff ${this._dbBackoffMs}ms`);
      } else {
        this._dbBackoffMs = 0;
      }
    }
  }

  async _failJob(jobId, error) {
    await this.db.query(
      `UPDATE telephony_jobs SET status = 'failed', error = $1, completed_at = NOW() WHERE id = $2`,
      [error, jobId]
    );
  }

  async getStats() {
    const result = await this.db.query(
      `SELECT status, COUNT(*) as count FROM telephony_jobs GROUP BY status`
    );
    const stats = {};
    result.rows.forEach(r => { stats[r.status] = parseInt(r.count); });
    return stats;
  }
}

module.exports = TelephonyJobQueue;
