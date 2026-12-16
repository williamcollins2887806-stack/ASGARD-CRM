'use strict';
/**
 * Планировщик живого распознавания во время звонка.
 *
 * Что делает: раз в N секунд смотрит на активные звонки, для каждого решает
 * «пора ли резать» и, если пора, снимает транскрипт куска записи, определяет
 * услугу и открывает лист.
 *
 * ЧТО НЕ ДЕЛАЕТ: не пишет в базу до определения услуги. Лишний лист по
 * «предлагаем вам реагенты» не создаётся — отсечение внутри autofill.
 *
 * СТОИМОСТЬ. Каждый срез — вызов STT (деньги). Поэтому:
 *   - первый на 40-й секунде: к этому времени услугу обычно уже назвали;
 *   - повтор только пока услуга не определена;
 *   - максимум 6 срезов;
 *   - как только услуга определена — стоп.
 */

const live = require('./live-call-transcribe');

class LiveQuestionnaireWatcher {
  /**
   * @param {object} opts
   * @param {object} opts.db
   * @param {object} opts.speechkit
   * @param {object} opts.aiProvider
   * @param {function} opts.onDetected — (callId, code, fillId) => void
   * @param {number} [opts.tickMs]
   */
  constructor(opts) {
    this.db = opts.db;
    this.speechkit = opts.speechkit;
    this.aiProvider = opts.aiProvider;
    this.onDetected = opts.onDetected || (() => {});
    this.tickMs = opts.tickMs || 10000;
    this.timer = null;
    this.busy = new Set();     // защита от параллельных проходов по одному звонку
    // pino (fastify.log) не имеет .log()/.warn() в привычном виде для console:
    // у него .info/.warn/.error. Оборачиваем в совместимый адаптер, чтобы
    // модуль можно было запускать и с console, и с fastify.log.
    const raw = opts.log || console;
    this.log = {
      log: (...a) => (raw.info ? raw.info(...a) : raw.log(...a)),
      warn: (...a) => (raw.warn ? raw.warn(...a) : raw.log(...a)),
      error: (...a) => (raw.error ? raw.error(...a) : raw.log(...a)),
    };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((e) => this.log.warn('[LiveQm] tick:', e.message));
    }, this.tickMs);
    if (this.timer.unref) this.timer.unref();
    this.log.log(`[LiveQm] планировщик запущен, интервал ${this.tickMs} мс`);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Найти звонки, которые ИДУТ ПРЯМО СЕЙЧАС и у которых есть файл записи.
   *
   * Признак «идёт»: status='answered'/'ringing' и нет ended_at, либо
   * record_path есть, а transcript_status ещё 'none'. Второй вариант
   * надёжнее: если запись уже привязана, но расшифровки нет — разговор мог
   * идти, и файл растёт.
   */
  async findLiveCalls() {
    try {
      const { rows } = await this.db.query(
        `SELECT id, pbx_uid, call_id, record_path, answered_by, started_at,
                transcript_status, pre_tender_id
           FROM call_history
          WHERE record_path IS NOT NULL
            AND record_path <> ''
            AND (transcript_status IS NULL OR transcript_status IN ('none', 'pending'))
            AND COALESCE(started_at, created_at) > NOW() - INTERVAL '30 minutes'
            AND COALESCE(ended_at, started_at, created_at) IS NOT NULL
          ORDER BY id DESC
          LIMIT 20`
      );
      return rows;
    } catch (_) {
      return [];
    }
  }

  async tick() {
    const calls = await this.findLiveCalls();
    for (const call of calls) {
      if (this.busy.has(call.id)) continue;
      this.busy.add(call.id);
      try {
        await this.processCall(call);
      } catch (e) {
        this.log.warn(`[LiveQm] звонок #${call.id}:`, e.message);
      } finally {
        this.busy.delete(call.id);
      }
    }
  }

  async processCall(call) {
    const startedMs = call.started_at ? new Date(call.started_at).getTime() : null;
    if (!startedMs) return;
    const elapsedSec = Math.floor((Date.now() - startedMs) / 1000);

    const st = live.getState(call.id);
    const decision = live.shouldSlice({
      callId: call.id,
      elapsedSec,
      alreadyDetected: !!st.templateCode,
    });
    if (!decision.ok) return;

    // Запись могла ещё не появиться на диске (MixMonitor создаёт файл сразу,
    // но путь в БД пишется после ответа). Проверяем существование внутри
    // transcribeSlice — он вернёт ok:false, если файла нет.
    const res = await live.transcribeSlice({
      callId: call.id,
      recordPath: call.record_path,
      speechkit: this.speechkit,
    });
    if (!res.ok) {
      this.log.log(`[LiveQm] #${call.id}: срез не вышел — ${res.reason}`);
      return;
    }

    this.log.log(
      `[LiveQm] #${call.id}: срез ${res.sliceIndex}/${live.CFG.maxSlices}, ` +
      `${Math.round(res.duration)} с записи, ${res.text.length} символов текста`
    );

    // Определяем услугу по накопленному тексту.
    const autofill = require('./questionnaire-autofill');
    const det = await autofill.detectTemplate(this.aiProvider, { transcript: res.text });
    if (!det.shouldCreate) {
      this.log.log(`[LiveQm] #${call.id}: лист не нужен — ${det.reason}`);
      // Не останавливаем: следующий срез может содержать запрос работы.
      return;
    }

    // Услуга определена — создаём лист и наполняем тем, что уже слышно.
    live.markDetected(call.id, det.code);
    try {
      const store = require('./questionnaire-store');
      const fill = await store.getOrCreateFill(this.db, {
        preTenderId: call.pre_tender_id || null,
        callId: call.id,
        code: det.code,
        userId: call.answered_by || null,
      });
      const template = await store.getTemplateFromDb(this.db, det.code);
      const filled = await autofill.fillByTranscript(this.aiProvider, {
        template,
        transcript: res.text,
        currentAnswers: fill.answers || {},
      });
      await store.applyAiAnswers(this.db, fill.id, filled.answers, {});
      this.log.log(
        `[LiveQm] #${call.id}: лист #${fill.id} (${det.code}) создан, ` +
        `заполнено ${Object.keys(filled.answers || {}).length} полей`
      );
      this.onDetected(call.id, det.code, fill.id);
    } catch (e) {
      this.log.warn(`[LiveQm] #${call.id}: лист не создан —`, e.message);
    }
  }
}

module.exports = { LiveQuestionnaireWatcher };
