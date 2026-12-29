'use strict';
/**
 * ASGARD CRM — Мимир Live: роут голосового разговора.
 *
 * GET /api/mimir-live/session  (WebSocket)
 *   Аутентификация ДО апгрейда: Bearer в заголовке, а для телефона — ?token=.
 *   Слабого места нет: это тот же JWT, что и в остальных роутах.
 *
 * GET  /api/mimir-live/config   — что включено и сколько стоит (для экрана)
 * POST /api/mimir-live/close    — принудительно закрыть свой сеанс
 * GET  /api/mimir-live/history  — история голосовых разговоров (только выводы)
 *
 * Протокол к клиенту — свои события, не сырые кадры шлюза:
 *   {type:'ready', model, voice, price_per_min}
 *   {type:'state', state:'listening'|'thinking'|'speaking'|'idle'}
 *   {type:'transcript', who:'user'|'olav', text, final}
 *   {type:'audio', delta}          — base64 PCM16 24кГц моно
 *   {type:'preview', block}        — что показать на экране
 *   {type:'usage', seconds, cost_rub, limit_rub}
 *   {type:'error', code, message}
 *   {type:'closed', reason}
 */

const WebSocket = require('ws');
const live = require('../services/mimir-live');
const { namePatronymic } = require('../lib/person-name');
const liveErrors = require('../services/mimir-live-errors');
const voiceLint = require('../services/mimir-voice-lint');
const billingSvc = require('../services/mimir-billing');

const CLIENT_AUDIO_CHUNK_MAX = 24000 * 2 * 5; // 5 секунд PCM16 24кГц

/** D-580 (WP3-3.1): cooldown терминальных ошибок шлюза (code → until ms). */
const TERMINAL_COOLDOWN = new Map();

function terminalCooldownRemainSec(code) {
  const until = Number(TERMINAL_COOLDOWN.get(code) || 0);
  const left = until - Date.now();
  return left > 0 ? Math.ceil(left / 1000) : 0;
}

function setTerminalCooldown(code, sec) {
  if (!code || !sec) return;
  TERMINAL_COOLDOWN.set(code, Date.now() + Number(sec) * 1000);
}

/** D-580 (WP3-3.3): seatle-сессии connecting/active старше N минут → error. */
async function sweepStaleLiveSessions(db, log) {
  try {
    const r = await db.query(
      `UPDATE mimir_live_sessions
          SET status = 'error',
              error_text = COALESCE(error_text, 'Сеанс не закрыт (stale): связь потеряна или рестарт'),
              ended_at = COALESCE(ended_at, NOW()),
              active_seconds = COALESCE(active_seconds, 0),
              billed_seconds = COALESCE(billed_seconds, 0)
        WHERE status IN ('connecting','active')
          AND started_at < NOW() - INTERVAL '3 hours'`
    );
    if ((r.rowCount || 0) > 0 && log) log.warn('[MimirLive] закрыто stale-сеансов: ' + r.rowCount);
    return r.rowCount || 0;
  } catch (e) {
    if (String(e.code || '') !== '42P01' && log) log.warn({ err: e.message }, '[MimirLive] sweepStaleLiveSessions');
    return 0;
  }
}

async function routes(fastify) {
  const db = fastify.db;
  // D-580: stale-сеансы закрываем на старте (пережили рестарт).
  setImmediate(() => { sweepStaleLiveSessions(db, fastify.log).catch(() => {}); });

  /** Конфиг для экрана: без ключа, только то, что можно показать. */
  fastify.get('/config', { preHandler: [fastify.authenticate] }, async (request) => {
    const cfg = await live.loadConfig(db);
    const allowed = live.canUseLive(request.user);
    const spent = await live.spentToday(db, request.user.id);
    return {
      enabled: !!cfg.enabled && !!cfg.live_api_key && allowed,
      allowed,
      has_key: !!cfg.live_api_key,
      model: cfg.live_model,
      voice: cfg.voice,
      price_per_min: Number(cfg.price_per_min_rub) || 0,
      max_session_minutes: Number(cfg.max_session_minutes) || 30,
      daily_limit_rub: Number(cfg.daily_limit_rub) || 0,
      spent_today_rub: spent,
    };
  });

  /** История голосовых разговоров: только выводы, отчёты и файлы. */
  fastify.get('/history', { preHandler: [fastify.authenticate] }, async (request) => {
    const limit = Math.min(Number(request.query.limit) || 20, 50);
    const { rows } = await db.query(
      `SELECT s.id, s.conversation_id, s.status, s.started_at, s.ended_at,
              s.active_seconds, s.cost_rub, s.delegation_count, s.error_text,
              c.title
         FROM mimir_live_sessions s
         LEFT JOIN mimir_conversations c ON c.id = s.conversation_id
        WHERE s.user_id = $1
        ORDER BY s.started_at DESC
        LIMIT $2`,
      [request.user.id, limit]
    );
    return { sessions: rows };
  });

  /** Закрыть активный сеанс (кнопка «завершить» при зависшем сокете). */
  fastify.post('/close', { preHandler: [fastify.authenticate] }, async (request, reply) => {
    try {
      const { rowCount } = await db.query(
        `UPDATE mimir_live_sessions
            SET status = 'closed', ended_at = COALESCE(ended_at, NOW())
          WHERE user_id = $1 AND status IN ('connecting','active')`,
        [request.user.id]
      );
      return { ok: true, closed: rowCount };
    } catch (e) {
      request.log.error({ err: e }, '[MimirLive] close failed');
      return reply.code(500).send({ ok: false, error: 'close_failed' });
    }
  });

  // ────────────────────────────────────────────────────────────────────────
  // WebSocket: релей к GPT-Live
  //
  // ВНИМАНИЕ по @fastify/websocket v8: обработчик получает НЕ сокет, а
  // duplex-стрим (WebSocket.createWebSocketStream), у которого настоящий
  // WebSocket лежит в `.socket`. Поэтому `socket.send()` на стриме молча
  // ничего не делает, а `socket.on('message')` не срабатывает — первая
  // версия роута из-за этого «подключалась» и молчала (06.12.2026).
  // ────────────────────────────────────────────────────────────────────────
  fastify.get('/session', {
    websocket: true,
    /**
     * Аутентификация ДО апгрейда.
     *
     * ДЕФЕКТ (найден верификатором 06.12.2026): проверка токена стояла ВНУТРИ
     * ws-обработчика. Эксперимент на @fastify/websocket 8.3.1 показал, что
     * клиент без токена получал `open` — handshake уже завершён — и только
     * потом `close 1008`. То есть неаутентифицированное соединение
     * открывалось, занимало слот и могло слать кадры до отключения.
     *
     * `preHandler` в fastify выполняется ДО `onRequest`-апгрейда, поэтому
     * с невалидным токеном сокет не поднимется вовсе: клиент получит 401 на
     * обычном HTTP, а не открытое соединение.
     */
    preHandler: async (request, reply) => {
      const token = (request.query && request.query.token)
        || (request.headers.authorization || '').replace(/^Bearer\s+/i, '');
      try {
        const decoded = fastify.jwt.verify(token);
        if (!live.canUseLive(decoded)) {
          return reply.code(403).send({ error: 'forbidden', message: 'Голосовой разговор недоступен для этой роли' });
        }
        request.user = decoded;
      } catch (_) {
        return reply.code(401).send({ error: 'unauthorized', message: 'Требуется вход в систему' });
      }
      return undefined;
    },
  }, (connection, req) => {
    const socket = connection && connection.socket ? connection.socket : connection;
    let closed = false;
    let upstream = null;
    let sessionRowId = null;
    let cfg = null;
    let lastUsageSeconds = 0;
    let createdConvId = null;
    // D-580 (WP3-3.3): фактическое время открытия сеанса — для сверки
    // billed_seconds (шлюз) с wall-clock. Раньше billed = active = usage.
    let openedAt = 0;
    // D-580 (WP3-3.3): последний чанк аудио для 1 ограниченного повтора при
    // upstream_error param=audio; отдельный счётчик от отклонённых oversized.
    let lastAudioFrame = null;
    let audioUpstreamRejects = 0;
    let audioRetried = false;
    // D-580 (WP3-3.2): сторож «пообещал → делегируй» (7 мин обещаний в сессии 28).
    let promiseGuardTimer = null;
    let promisedNoDelegate = false;
    let lastDelegationAt = 0;
    let terminalSent = false;
    // Стоимость считается от уже потраченного за день: иначе второй сеанс
    // за день не увидит первого и лимит не сработает.
    let spentBeforeToday = 0;
    // Расшифровка речи собеседника копится здесь: событие делегирования
    // содержит ТОЛЬКО метаданные (id, target, type), а не текст задачи.
    // Без этого буфера мозг получал пустой вопрос и отвечал «не расслышал»
    // (проверено на живом ключе 06.12.2026).
    let inputTranscript = '';
    let lastUserQuestion = '';
    // Состояние разговора и признак речи: нужны, чтобы кадры микрофона
    // не перебивали ответ Олава (дефект «надпись меняется каждые 10 сек»).
    let currentState = 'idle';
    let speakingNow = false;
    let speaker = null;
    let speakIdleTimer = null;
    // Время последней реальной аудио-дельты: нужно сторожу speakingNow.
    let lastAudioAt = 0;
    // Субтитры Олава — только из session.output_transcript.delta (то, что
    // Live реально произносит). Текст мозга НЕ показываем: он приходит до
    // озвучки и Live пересказывает его иначе → «ответ на экране раньше голоса».
    let outputTranscript = '';
    let olavTurnOpen = false;
    // Мозг — строго по одному на соединение. Раньше 24 делегирования шли
    // параллельно, дублировали вопрос и запускали 24 мозга (15.12.2026).
    let brainBusy = false;
    let pendingBrain = null;
    // Поколение хода: растёт при новом вопросе и при перебивании. Прогресс
    // старого поколения не отправляем — иначе устаревшие фразы Олава
    // («ищу») доезжают до пользователя после ответа (15.12.2026).
    let turnEpoch = 0;
    // Реестр обработанных delegation.id: шлюз может повторить событие.
    const seenDelegations = new Set();
    // Когда стартовал текущий turn — для троттлинга прогресса и шуток.
    let turnStartedAt = 0;
    let lastProgressAt = 0;
    let spokenProgressCount = 0;
    // Флаг: session.started пришёл, раньше команды/аудио не форвардим.
    let upstreamStarted = false;
    // Финальное закрытие по канону: session.close → ждём session.closed.
    let closeTimer = null;
    let closingGraceful = false;
    // Счётчик отклонённых аудио-чанков (диагностика param=audio).
    let audioRejects = 0;
    // Счётчик отклонённых аппендов (delegation_id). Ноль здесь = Олав
    // действительно получает вехи Мимира.
    let appendRejects = 0;
    // Последний реальный delegation_id. PlusVibe ТРЕБУЕТ строку и отклоняет
    // как null, так и выдуманный id («Unknown delegation_id», проверено
    // tools/live-append-probe.js 16.12.2026). Поэтому инструкции/аппенды
    // шлём только с настоящим id, иначе шлюз отвечает ошибкой.
    let lastDelegationId = '';
    // Токен клиента нужен инструментам мозга (search_files и подобным).
    const clientToken = (req.query && req.query.token)
      || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

    const send = (obj) => {
      if (closed) return;
      try { socket.send(JSON.stringify(obj)); } catch (_) { /* сокет ушёл */ }
    };

    /**
     * Отправка в шлюз с проверкой состояния. Раньше `upstream.send` звался
     * безусловно: на закрытом сокете это бросало исключение и ломало
     * обработчик события (потеря usage/финализации).
     */
    const sendUpstream = (obj) => {
      if (!upstream || upstream.readyState !== WebSocket.OPEN) return false;
      try { upstream.send(JSON.stringify(obj)); return true; } catch (_) { return false; }
    };

    /**
     * Сменить состояние ТОЛЬКО при реальном переходе.
     * Раньше state:listening уходил 10 раз в секунду и перебивал speaking.
     *
     * ВАЖНО (инцидент 07.12 вечер): НЕ звать session.input_audio.mute на
     * каждом speaking/thinking. Mute на шлюзе залипал, речь Олава пропала,
     * лампочка «говорит» горела от пустых audio.delta. Вход режем сами —
     * просто не форвардим audio.append, пока speakingNow.
     */
    const setStateOnce = (next) => {
      if (currentState === next) return;
      currentState = next;
      speakingNow = next === 'speaking';
      if (next !== 'speaking' && speakIdleTimer) {
        clearTimeout(speakIdleTimer);
        speakIdleTimer = null;
      }
      if (next === 'idle') finalizeOlavTurn();
      send({ type: 'state', state: next });
    };

    /** Закрыть текущую реплику Олава в субтитрах (завершённая итоговая строка). */
    const finalizeOlavTurn = () => {
      if (!olavTurnOpen) return;
      const text = outputTranscript.trim();
      outputTranscript = '';
      olavTurnOpen = false;
      if (text) send({ type: 'transcript', who: 'olav', text, final: true });
    };

    /** После реальной речи Олава — вернуть idle. */
    const armSpeakIdle = () => {
      lastAudioAt = Date.now();
      if (speakIdleTimer) clearTimeout(speakIdleTimer);
      speakIdleTimer = setTimeout(() => {
        speakIdleTimer = null;
        // Речь Олава закончилась (тишина >900 мс) — закрываем его субтитр.
        finalizeOlavTurn();
        if (currentState === 'speaking' || currentState === 'thinking') {
          setStateOnce('idle');
        }
      }, 900);
    };

    /**
     * Запустить мозг для делегирования. Асинхронно — не блокирует события
     * шлюза (audio.delta/транскрипты идут, пока мозг думает).
     */
    const startBrainTurn = (delegationId, question, epoch) => {
      brainBusy = true;
      turnStartedAt = Date.now();
      lastProgressAt = 0;
      spokenProgressCount = 0;
      const startedAt = Date.now();
      const alive = () => !closed && epoch === turnEpoch;

      // Вехи Мимира → Олаву. thinking.append = тихий контекст (Олав «видит»,
      // что Мимир размышляет и что смотрит), commentary.append = то, что он
      // говорит вслух. Троттлинг: не чаще раза в 1.6 с, не больше 2
      // озвученных фраз за turn, чтобы не задержать финальный ответ.
      const onProgress = (ev) => {
        if (!alive()) return;
        const kind = ev && ev.kind;
        const stage = (ev && ev.stage) || 'записи ASGARD';
        if (kind === 'tool_start') {
          if (Date.now() - lastProgressAt < 1600) return;
          lastProgressAt = Date.now();
          sendUpstream({
            type: 'session.thinking.append',
            event_id: 'prog_' + delegationId + '_' + Date.now(),
            delegation_id: delegationId,
            content: 'Мимир сейчас смотрит: ' + stage + '.',
          });
          // Одна короткая фраза + подкол — не на каждый шаг.
          if (spokenProgressCount < 2) {
            spokenProgressCount += 1;
            sendUpstream({
              type: 'session.commentary.append',
              event_id: 'say_' + delegationId + '_' + Date.now(),
              delegation_id: delegationId,
              content: pickWaitLine(stage),
            });
          }
          return;
        }
        if (kind === 'brain_slow') {
          if (spokenProgressCount < 2) {
            spokenProgressCount += 1;
            sendUpstream({
              type: 'session.commentary.append',
              event_id: 'slow_' + delegationId + '_' + Date.now(),
              delegation_id: delegationId,
              content: 'Мимир всё ещё копается в свитках — умный, но не быстрый.',
            });
          }
          return;
        }
        if (kind === 'brain_done' || kind === 'brain_timeout') {
          sendUpstream({
            type: 'session.thinking.append',
            event_id: 'done_' + delegationId + '_' + Date.now(),
            delegation_id: delegationId,
            content: kind === 'brain_done'
              ? 'Мимир закончил проверку, можно отвечать по его данным.'
              : 'Мимир не успел за отведённое время, данных нет.',
          });
        }
      };

      (async () => {
        try {
          const brain = require('../services/mimir-brain');
          req.log.info({
            delegationId: delegationId.slice(0, 24),
            qLen: question.length,
            qPreview: question.slice(0, 80),
          }, '[MimirLive] delegation → мозг');
          // Сразу гасим авто-подтверждение шлюза: thinking.append с пустым
          // content отменяет pending ack (канон Suppress automatic acks).
          // Пустой content — тоже валидный append, но без delegation_id шлюз
          // его отклонит, поэтому передаём реальный id.
          sendUpstream({
            type: 'session.thinking.append',
            event_id: 'start_' + delegationId,
            delegation_id: delegationId,
            content: '',
          });

          const result = await brain.runVoiceTurn({
            db,
            user,
            conversationId: createdConvId,
            log: req.log,
            question,
            speaker,
            onProgress,
            fastify,
            token: clientToken,
          });
          if (!alive()) return; // перебили / новый вопрос — старый ответ не озвучиваем
          req.log.info({
            delegationId: delegationId.slice(0, 24),
            ms: Date.now() - startedAt,
            tools: result && result.tools && result.tools.length,
          }, '[MimirLive] мозг ответил');
          if (result && result.answer) {
            // D-580 (WP3-3.3): голосовой канон до commentary.append —
            // термины/личность/латиница/числа словами (Silero режет цифры).
            const voiceText = voiceLint.sanitizeVoiceText(String(result.answer), { numbers: true });
            const lintRes = voiceLint.lintVoiceText(voiceText, { numbers: true });
            if (!lintRes.ok) req.log.warn({ violations: lintRes.violations.slice(0, 3) }, '[MimirLive] voice-lint после sanitize');
            // 500 токенов — примерно 1800 символов русского текста.
            sendUpstream({
              type: 'session.commentary.append',
              event_id: 'ans_' + delegationId,
              delegation_id: delegationId,
              content: String(voiceText).slice(0, 1800),
            });
          } else {
            sendUpstream({
              type: 'session.commentary.append',
              event_id: 'ans_' + delegationId,
              delegation_id: delegationId,
              content: 'Мимир тоже пусто. Уточни ФИО, объект или что именно нужно.',
            });
          }
          if (result && result.preview) send({ type: 'preview', block: result.preview });
          armSpeakIdle();
        } catch (e) {
          req.log.error({ err: e }, '[MimirLive] мозг упал');
          if (alive()) {
            sendUpstream({
              type: 'session.commentary.append',
              event_id: 'err_' + delegationId,
              delegation_id: delegationId,
              content: 'Не смог достать данные, скажи иначе.',
            });
          }
          setStateOnce('idle');
        } finally {
          brainBusy = false;
          const next = pendingBrain;
          pendingBrain = null;
          if (next && next.question && next.question !== question && !closed) {
            // Накопившийся вопрос — запускаем последним (актуальным).
            startBrainTurn(next.delegationId, next.question, next.epoch || turnEpoch);
          } else if (next && next.question === question) {
            req.log.info({ delegationId: next.delegationId }, '[MimirLive] дубль делегирования пропущен');
          }
        }
      })();
    };

    /** Стилизованная фраза ожидания/подкол по этапу работы Мимира. */
    function pickWaitLine(stage) {
      const s = String(stage || '').toLowerCase();
      if (/сотрудник|справочник|карточк/.test(s)) {
        return 'Спросил Мимира — он роется в справочнике, имена сверяет. Умный викинг, ждём.';
      }
      if (/табель|смен|график/.test(s)) {
        return 'Мимир пошёл в табель — считает смены, будто пальцем по строкам. Ждём.';
      }
      if (/тендер|смет/.test(s)) {
        return 'Мимир ушёл в тендеры — сейчас пересчитает всё по три раза. Ждём.';
      }
      if (/склад|документ|финанс|счёт/.test(s)) {
        return 'Глянул у Мимира — он уже в бумагах копается. Наш ручной викинг, ждём.';
      }
      const pool = [
        'Спросил Мимира — ждём, что ответит наш ручной викинг.',
        'Мимир уже размышляет, сейчас вытащит.',
        'Дал задачу Мимиру — он человек основательный, не торопится.',
      ];
      return pool[Math.floor(Math.random() * pool.length)];
    }

    /**
     * Жёсткая страховка: если шлюз однажды сказал speaking и перестал
     * присылать аудио, флаг speakingNow навсегда закрывал микрофон —
     * Олав «переставал отвечать» (замечание 08.12.2026).
     * Раз в секунду сверяем реальное время последнего аудио.
     */
    const speakWatchdog = setInterval(() => {
      if (closed) return;
      if (!speakingNow) return;
      if (!lastAudioAt || Date.now() - lastAudioAt > 1200) setStateOnce('idle');
    }, 500);
    try { socket.once('close', () => clearInterval(speakWatchdog)); } catch (_) {}

    /**
     * D-580 (WP3-3.1): закрыть сессию из-за терминальной ошибки шлюза.
     *  - запись в mimir_live_sessions: status='error', error_text, ended_at,
     *    active/billed/cost;
     *  - клиенту terminal:true (клиент не переподключается);
     *  - cooldown новых сессий на code (60 с), чтобы не долбить шлюз.
     */
    const failTerminal = async (code, message) => {
      if (terminalSent) return;
      terminalSent = true;
      const cls = liveErrors.classify({ code, message });
      setTerminalCooldown(cls.code, cls.cooldownSec);
      send({ type: 'error', code: cls.code, message: cls.message, terminal: true });
      if (sessionRowId) {
        try {
          const cost = cfg ? live.costFor(lastUsageSeconds, cfg) : 0;
          const b = billingSvc.billingCheck({ openedAt, closedAt: Date.now(), billedSeconds: lastUsageSeconds, activeSeconds: lastUsageSeconds });
          await live.touchSessionRow(db, sessionRowId, {
            status: 'error',
            error_text: cls.code + ': ' + cls.message,
            ended_at: new Date(),
            active_seconds: b.activeSeconds,
            billed_seconds: b.billedSeconds,
            cost_rub: cost,
          });
        } catch (_) { /* журнал не валит закрытие */ }
        sessionRowId = null;
      }
      try { socket.close(1008, cls.code); } catch (_) {}
      try { if (upstream) upstream.close(); } catch (_) {}
    };

    const fail = (code, message) => {
      send({ type: 'error', code, message });
      try { socket.close(1008, code); } catch (_) {}
    };

    // Пользователь уже проверен в preHandler ДО апгрейда. Здесь только
    // страховка: сюда без user попасть нельзя.
    const user = req.user;
    if (!user) {
      return fail('unauthorized', 'Требуется вход в систему');
    }

    (async () => {
      cfg = await live.loadConfig(db);
      if (!cfg.enabled) return fail('disabled', 'Голосовой режим выключен администратором');
      if (!cfg.live_api_key) return fail('no_key', 'Не настроен ключ голосового шлюза');
      // D-580 (WP3-3.1): после терминальной ошибки шлюза — cooldown, не долбим.
      for (const c of liveErrors.TERMINAL_CODES) {
        const left = terminalCooldownRemainSec(c);
        if (left > 0) {
          return failTerminal(c, 'Голосовой шлюз временно недоступен (' + c + '), повторите через ' + left + ' с');
        }
      }

      const spent = await live.spentToday(db, user.id);
      spentBeforeToday = spent;
      const limit = Number(cfg.daily_limit_rub) || 0;
      if (limit > 0 && spent >= limit) {
        return fail('limit', `Дневной лимит ${limit} ₽ исчерпан. Потрачено ${spent.toFixed(2)} ₽.`);
      }

      // ФИО + должность: Олав должен знать, с кем говорит.
      try {
        speaker = await live.resolveSpeaker(db, user);
      } catch (_) {
        speaker = { name: user.name || 'коллега', patronymic: user.patronymic || '', role: user.role, roleTitle: live.roleTitleOf(user.role) };
      }

      // Беседа голосового разговора — своя, kind='live', отдельно от чатов объектов.
      try {
        const found = await db.query(
          `SELECT id FROM mimir_conversations
            WHERE user_id = $1 AND metadata->>'kind' = 'live'
            ORDER BY id DESC LIMIT 1`,
          [user.id]
        );
        if (found.rows[0]) createdConvId = found.rows[0].id;
        else {
          const ins = await db.query(
            `INSERT INTO mimir_conversations (user_id, title, metadata, created_at, updated_at)
             VALUES ($1, 'Голосовой разговор', '{"kind":"live"}'::jsonb, NOW(), NOW())
             RETURNING id`,
            [user.id]
          );
          createdConvId = ins.rows[0].id;
        }
      } catch (e) {
        req.log.warn({ err: e }, '[MimirLive] беседа не создана');
      }

      // Строку сеанса заводим ТОЛЬКО после успешного session.started:
      // отказ шлюза (403 model_not_allowed) иначе оставлял бы вечный
      // «connecting», а частичный уникальный индекс не дал бы открыть
      // следующий сеанс.

      // ── Подключение к шлюзу ────────────────────────────────────────────
      // Адрес выбираем пробой: основной мог лежать, резервный работает.
      const liveUrl = await live.resolveLiveUrl(cfg);
      upstream = new WebSocket(liveUrl, {
        headers: { Authorization: 'Bearer ' + cfg.live_api_key },
      });

      upstream.on('open', () => {
        // Приветствие — developer-сообщением в session.input (канон
        // «Greet before the caller speaks»). Роль user смешивала стартовую
        // инструкцию с речью вызывающего и вела себя непредсказуемо.
        const history = [{
          role: 'developer',
          text: `Поздоровайся с ${(speaker && (namePatronymic(speaker.name, speaker.patronymic) || speaker.name)) || 'человеком'} по-русски одной короткой фразой и жди. Не объясняй, кто ты.`,
        }];
        const start = live.buildSessionStart(cfg, {
          instructions: live.buildInstructions({ user, speaker }),
          history,
          eventId: 'start_' + Date.now(),
        });
        upstream.send(JSON.stringify(start));
        req.log.info({
          model: cfg.live_model,
          speaker: speaker && speaker.name,
          role: speaker && speaker.roleTitle,
        }, '[MimirLive] сеанс открыт');
      });

      upstream.on('message', async (raw) => {
        let ev;
        try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
        handleUpstreamEvent(ev).catch((e) => req.log.error({ err: e }, '[MimirLive] событие'));
      });

      upstream.on('unexpected-response', (_r, res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          req.log.warn({ status: res.statusCode, body: body.slice(0, 300) }, '[MimirLive] отказ шлюза');
          let code = 'upstream';
          try {
            const j = JSON.parse(body);
            code = (j.error && (j.error.code || j.error.type)) || code;
          } catch (_) {}
          // D-580 (WP3-3.1): маппим HTTP-статус (401/402/403) и терминальные
          // коды в terminal-ошибку, иначе клиент бесконечно переподключался.
          const cls = liveErrors.classify({ code, status: res.statusCode });
          if (cls.terminal) {
            failTerminal(cls.code, cls.message);
          } else {
            fail(cls.code, cls.message);
          }
        });
      });

      upstream.on('error', (e) => {
        req.log.error({ err: e }, '[MimirLive] сбой сокета шлюза');
        fail('upstream_error', e.message || 'Сбой связи с голосовым шлюзом');
      });

      upstream.on('close', () => {
        if (closed) return;
        send({ type: 'closed', reason: 'upstream_closed' });
        try { socket.close(); } catch (_) {}
      });
    })().catch((e) => {
      req.log.error({ err: e }, '[MimirLive] старт');
      fail('start_failed', 'Не удалось начать разговор');
    });

    // ── Обработка событий шлюза ──────────────────────────────────────────
    async function handleUpstreamEvent(ev) {
      switch (ev.type) {
        case 'session.started': {
          upstreamStarted = true;
          openedAt = Date.now();
          send({ type: 'ready', model: cfg.live_model, voice: cfg.voice, price_per_min: Number(cfg.price_per_min_rub) || 0 });
          setStateOnce('idle');
          // НЕ шлём безусловный unmute: он отменял ручной mute пользователя,
          // если тот успел нажать до session.started.
          try {
            sessionRowId = await live.openSessionRow(db, {
              userId: user.id,
              conversationId: createdConvId,
              model: cfg.live_model,
              status: 'active',
            });
            if (closed) {
              // Клиент ушёл, пока мы открывали журнал, — не оставляем вечный active.
              await live.touchSessionRow(db, sessionRowId, { status: 'closed', ended_at: new Date() });
              sessionRowId = null;
            }
          } catch (e) {
            req.log.warn({ err: e }, '[MimirLive] журнал сеанса не создан');
          }
          break;
        }

        case 'session.input_audio.muted':
        case 'session.input_audio.unmuted': {
          send({ type: 'muted', muted: ev.type.endsWith('muted') && !ev.type.endsWith('unmuted') });
          break;
        }

        case 'input_audio_buffer.speech_started':
        case 'session.input_audio_buffer.speech_started': {
          // Barge-in: человек заговорил поверх Олава.
          send({ type: 'speech_started', item_id: ev.item_id || '' });
          break;
        }

        case 'input_audio_buffer.speech_stopped':
        case 'session.input_audio_buffer.speech_stopped': {
          send({ type: 'speech_stopped' });
          break;
        }

        case 'session.input_transcript.delta': {
          if (!ev.delta) break;
          // Новая реплика после закрытой: отделяем пробелом, чтобы слова
          // двух вопросов не слипались.
          if (inputTranscript && !/\s$/.test(inputTranscript)) inputTranscript += ' ';
          inputTranscript += ev.delta;
          // Длинную речь обрезаем: мозгу нужен вопрос, а не монолог.
          if (inputTranscript.length > 2000) inputTranscript = inputTranscript.slice(-2000);
          send({ type: 'transcript', who: 'user', text: ev.delta, final: false });
          break;
        }

        case 'session.output_transcript.delta': {
          const delta = ev.delta || '';
          if (!delta) break;
          // D-580 (WP3-3.3): субтитры — через голосовой канон (без API/CRM/id
          // и ложных «Мимир — это я»); числа в субтитрах оставляем цифрами
          // (человек читает, а не Silero).
          const sub = voiceLint.sanitizeVoiceText(delta, { numbers: false });
          // Субтитр Олава — ровно то, что он произносит (и в темпе речи).
          if (!olavTurnOpen) olavTurnOpen = true;
          outputTranscript += sub;
          if (outputTranscript.length > 2000) outputTranscript = outputTranscript.slice(-2000);
          send({ type: 'transcript', who: 'olav', text: sub, final: false });
          // D-580 (WP3-3.2): сторож «пообещал → делегируй»: если Олав сказал
          // «сейчас посмотрю/уточню» и через 1.5 с нет delegation.created —
          // пишем warn и подсказываем модели делегировать.
          if (!promisedNoDelegate && !brainBusy && /(?:сейчас|щас)\s+(?:уточню|посмотрю|гляну|вытащу|проверю|спрошу|подумаю)|минутку|секундочку/i.test(outputTranscript)) {
            promisedNoDelegate = true;
            if (promiseGuardTimer) clearTimeout(promiseGuardTimer);
            promiseGuardTimer = setTimeout(() => {
              promiseGuardTimer = null;
              if (closed || brainBusy || lastDelegationId && Date.now() - lastDelegationAt < 1500) return;
              req.log.warn({ promise: true, epoch: turnEpoch }, '[MimirLive] обещание без делегирования');
              send({ type: 'promise_warn' });
            }, 1500);
          }
          break;
        }

        case 'session.output_audio.delta': {
          const delta = ev.delta || '';
          // Клиенту отдаём ВСЕ чанки (тихие паузы внутри фразы нужны).
          // Раньше rms-фильтр выкидывал куски → речь обрывками (07.12.2026).
          if (!delta) break;
          lastAudioAt = Date.now();
          const itemId = ev.item_id || (ev.item && ev.item.id) || '';
          send({ type: 'audio', delta, item_id: itemId });
          let rms = 1;
          try {
            const buf = Buffer.from(delta, 'base64');
            let sum = 0;
            let n = 0;
            const step = Math.max(2, Math.floor(buf.length / 512) * 2);
            for (let i = 0; i + 1 < buf.length; i += step) {
              const v = buf.readInt16LE(i) / 32768;
              sum += v * v;
              n++;
            }
            rms = Math.sqrt(sum / Math.max(1, n));
          } catch (_) { rms = 1; }
          // UI speaking только по реальной громкости; поток аудио не режем.
          if (rms >= 0.008) {
            setStateOnce('speaking');
            armSpeakIdle();
          }
          break;
        }

        case 'session.delegation.created': {
          // Вот здесь Live просит мозг. Отвечаем ТОЛЬКО отсюда — delegation_id
          // обязателен и должен быть настоящим.
          const delegationId = String((ev.delegation && ev.delegation.id) || '');
          if (sessionRowId) {
            try {
              await db.query('UPDATE mimir_live_sessions SET delegation_count = delegation_count + 1 WHERE id = $1', [sessionRowId]);
            } catch (_) {}
          }
          if (!delegationId) {
            req.log.warn('[MimirLive] delegation без id — мозг не зовём');
            break;
          }
          if (seenDelegations.has(delegationId)) {
            // Шлюз повторил то же событие — не создаём второй turn.
            req.log.info({ delegationId }, '[MimirLive] повтор delegation.id пропущен');
            break;
          }
          seenDelegations.add(delegationId);
          lastDelegationId = delegationId;
          lastDelegationAt = Date.now();
          promisedNoDelegate = false;
          if (promiseGuardTimer) { clearTimeout(promiseGuardTimer); promiseGuardTimer = null; }
          if (seenDelegations.size > 500) seenDelegations.clear();

          // Вопрос читаем ДО любых await: иначе следующий input_transcript.delta
          // успевает дописать хвост и вопрос уезжает в мозг с мусором.
          const fresh = inputTranscript.trim();
          const question = fresh || lastUserQuestion;
          if (fresh) {
            // Закрываем реплику пользователя в субтитрах: клиент заменит
            // накопленный черновик полным текстом, иначе монолог копится
            // через все вопросы (15.12.2026).
            send({ type: 'transcript', who: 'user', text: fresh, final: true });
            lastUserQuestion = fresh;
            inputTranscript = '';
          }

          setStateOnce('thinking');
          armSpeakIdle(); // страховка: thinking не должен висеть вечно

          if (!question) {
            // Вопроса нет — просим повторить, не гоняя модель впустую.
            sendUpstream({
              type: 'session.commentary.append',
              event_id: 'ask_' + delegationId,
              delegation_id: delegationId,
              content: 'Не расслышал, повтори.',
            });
            armSpeakIdle();
            break;
          }
          if (brainBusy) {
            pendingBrain = { delegationId, question, epoch: turnEpoch };
            req.log.info({ delegationId, qPreview: question.slice(0, 60) }, '[MimirLive] delegation ждёт (мозг занят)');
            break;
          }
          startBrainTurn(delegationId, question, turnEpoch);
          break;
        }

        case 'session.usage.updated': {
          const seconds = Number((ev.usage && ev.usage.seconds) || ev.seconds || 0);
          if (seconds > lastUsageSeconds) lastUsageSeconds = seconds;
          const cost = live.costFor(lastUsageSeconds, cfg);
          const limit = Number(cfg.daily_limit_rub) || 0;
          send({ type: 'usage', seconds: lastUsageSeconds, cost_rub: cost, limit_rub: limit });
          if (sessionRowId) {
            await live.touchSessionRow(db, sessionRowId, {
              active_seconds: lastUsageSeconds,
              billed_seconds: lastUsageSeconds,
              cost_rub: cost,
            });
          }
          // Стоп по лимиту: считаем сеанс ПЛЮС потраченное сегодня до него.
          if (limit > 0 && spentBeforeToday + cost >= limit) {
            send({ type: 'error', code: 'limit', message: 'Дневной лимит исчерпан, завершаю разговор' });
            try { upstream.send(JSON.stringify({ type: 'session.close' })); } catch (_) {}
            if (sessionRowId) {
              await live.touchSessionRow(db, sessionRowId, { status: 'limit_stop', ended_at: new Date() });
            }
            break;
          }

          // ── Стоп по длительности сеанса ──────────────────────────────────
          // В плане был лимит 30 минут, но проверялся только расход в рублях.
          // На тарифе 6,77 ₽/мин 30 минут = 203 ₽: при дневном лимите 300 ₽
          // рублёвый стоп срабатывает раньше, но если лимит поднят или
          // обнулён — разговор мог идти бесконечно.
          const maxMin = Number(cfg.max_session_minutes) || 0;
          if (maxMin > 0 && lastUsageSeconds >= maxMin * 60) {
            send({ type: 'error', code: 'time_limit', message: `Лимит ${maxMin} минут на разговор исчерпан` });
            try { upstream.send(JSON.stringify({ type: 'session.close' })); } catch (_) {}
            if (sessionRowId) {
              await live.touchSessionRow(db, sessionRowId, { status: 'limit_stop', ended_at: new Date() });
            }
          }
          break;
        }

        case 'session.thinking.appended':
        case 'session.commentary.appended':
        case 'session.instructions.appended': {
          // Подтверждение доставки контекста. Без этого нельзя понять,
          // дошла ли веха Мимира до Олава (PlusVibe требует реальный
          // delegation_id и молча отклоняет иначе — ошибка приходит
          // отдельным error с client_event_id).
          req.log.info({
            kind: ev.type,
            clientEventId: ev.client_event_id || '',
            startMs: ev.start_ms,
            endMs: ev.end_ms,
          }, '[MimirLive] контекст доставлен');
          break;
        }

        case 'error': {
          const errObj = ev.error || {};
          const code = errObj.code || 'upstream';
          const type = errObj.type || '';
          const param = errObj.param || '';
          const message = errObj.message || 'Ошибка голосового шлюза';
          const clientEventId = errObj.client_event_id || '';
          // Ошибки аудио поставщика не фатальны, но их надо считать:
          // раньше просто warn, и потеря чанков оставалась незамеченной.
          if (code === 'upstream_error' && param === 'audio') {
            // D-580 (WP3-3.3): отдельный счётчик от oversized; 1 ограниченный
            // повтор последнего чанка с задержкой и логом bytes/ms.
            audioUpstreamRejects += 1;
            req.log.warn({ code, type, param, audioUpstreamRejects, bytes: lastAudioFrame ? lastAudioFrame.bytes : 0 },
              '[MimirLive] поставщик отклонил чанк аудио');
            if (lastAudioFrame && !audioRetried) {
              audioRetried = true;
              const frame = lastAudioFrame;
              setTimeout(() => {
                if (closed || !upstream || upstream.readyState !== WebSocket.OPEN) return;
                try {
                  upstream.send(JSON.stringify({ type: 'session.input_audio.append', audio: frame.b64 }));
                  req.log.info({ bytes: frame.bytes, delay_ms: 250 }, '[MimirLive] повтор чанка аудио после отказа');
                } catch (_) {}
              }, 250);
            }
            break;
          }
          // Аппенд с неверным/пустым delegation_id — отдельный класс:
          // именно он обнуляет «Олав видит мысли Мимира».
          if (param === 'delegation_id' || /delegation_id/i.test(message)) {
            appendRejects += 1;
            req.log.warn({
              code, type, param, message, clientEventId, appendRejects,
            }, '[MimirLive] аппенд отклонён: delegation_id');
            break;
          }
          // D-580 (WP3-3.1): терминальная ошибка (деньги/ключ/права) —
          // закрываем сессию в БД, отдаём terminal:true и cooldown.
          const cls = liveErrors.classify({ code: errObj.code || code, type, message });
          if (cls.terminal) {
            await failTerminal(cls.code, cls.message);
            break;
          }
          // D-580 (WP3-3.3): аудио-ошибка на тексте/субтитрах должна быть
          // слышна; прочие ошибки пропускаем после фильтрации терминальных.
          req.log.warn({ code, type, param, clientEventId }, '[MimirLive] ошибка шлюза');
          send({ type: 'error', code, type, param, message });
          break;
        }

        case 'session.closed': {
          const reason = (ev.reason) || 'closed';
          // Финальный usage приходит именно здесь — раньше его теряли.
          const sec = Number((ev.usage && ev.usage.seconds) || 0);
          if (sec > lastUsageSeconds) lastUsageSeconds = sec;
          if (sessionRowId) {
            const cost = cfg ? live.costFor(lastUsageSeconds, cfg) : 0;
            // D-580 (WP3-3.3): wall-clock отдельно от billed_seconds.
            const b = billingSvc.billingCheck({ openedAt, closedAt: Date.now(), billedSeconds: lastUsageSeconds, activeSeconds: lastUsageSeconds });
            if (b.warn) {
              req.log.warn({ wall: b.wallSeconds, billed: b.billedSeconds, pct: b.billingDeltaPct },
                '[MimirLive] billed_seconds выше wall-clock >5%');
            }
            await live.touchSessionRow(db, sessionRowId, {
              status: closingGraceful ? 'closed' : 'closed',
              ended_at: new Date(),
              active_seconds: b.activeSeconds,
              billed_seconds: b.billedSeconds,
              cost_rub: cost,
            });
            sessionRowId = null;
          }
          if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
          send({ type: 'closed', reason });
          try { upstream.close(); } catch (_) {}
          break;
        }

        default:
          // Остальные события клиенту не нужны, но в отладке полезны.
          if (process.env.MIMIR_LIVE_DEBUG === '1') {
            req.log.debug({ type: ev.type }, '[MimirLive] событие');
          }
      }
    }

    // ── Кадры от клиента ─────────────────────────────────────────────────
    socket.on('message', (raw) => {
      // Размер проверяем ДО JSON.parse: иначе огромная base64-строка
      // парсится в память и только потом отбрасывается.
      if (!raw || raw.length > 2 * 1024 * 1024) return;
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
      if (!upstream || upstream.readyState !== WebSocket.OPEN) return;

      switch (msg.type) {
        case 'audio.append': {
          // Канон: не слать аудио до session.started. Раньше первые кадры
          // уходили сразу после открытия сокета и могли теряться.
          if (!upstreamStarted) return;
          const b64 = String(msg.delta || '');
          if (!b64) return;
          // FULL DUPLEX: НЕ режем микрофон, пока Олав говорит.
          // GPT-Live слушает и говорит одновременно; прежний `if (speakingNow)
          // return` делал перебивание невозможным, а при залипшем speakingNow
          // микрофон замолкал навсегда — «Олав перестал отвечать» (08.12.2026).
          // Эхо гасит echoCancellation на клиенте, а не этот фильтр.
          const bytes = Buffer.byteLength(b64, 'base64');
          if (bytes > CLIENT_AUDIO_CHUNK_MAX) {
            audioRejects += 1;
            req.log.warn({ bytes, audioRejects }, '[MimirLive] чанк микрофона больше 5 с — пропущен');
            return;
          }
          // D-580 (WP3-3.3): запоминаем последний валидный кадр для 1 повтора.
          lastAudioFrame = { b64, bytes };
          audioRetried = false;
          try {
            upstream.send(JSON.stringify({ type: 'session.input_audio.append', audio: b64 }));
            if (!speakingNow) setStateOnce('listening');
          } catch (_) {}
          break;
        }
        case 'barge_in': {
          // Человек перебил. Локальный звук клиент уже погасил; здесь важно
          // (1) не озвучивать старый ответ и (2) попросить Live замолчать.
          // PlusVibe принимает instructions.append ТОЛЬКО с реальным
          // delegation_id: null/выдуманный → «Unknown delegation_id».
          turnEpoch += 1;
          pendingBrain = null;
          if (lastDelegationId && upstreamStarted) {
            sendUpstream({
              type: 'session.instructions.append',
              event_id: 'barge_' + Date.now(),
              delegation_id: lastDelegationId,
              content: 'Stop speaking right away and listen to the user.',
            });
          }
          req.log.info({ epoch: turnEpoch, hasDelegation: !!lastDelegationId }, '[MimirLive] barge-in');
          break;
        }
        case 'mute': {
          // Ручной mute пользователя: шлём И в шлюз, И клиент перестаёт
          // отправлять кадры (двойная защита).
          sendUpstream({ type: 'session.input_audio.mute', event_id: 'mute_' + Date.now() });
          break;
        }
        case 'truncate': {
          // Шлюз не отдаёт item_id в audio.delta, поэтому truncate сейчас
          // не отправляется — обработчик оставлен на случай, если появится.
          break;
        }
        case 'unmute': {
          sendUpstream({ type: 'session.input_audio.unmute', event_id: 'unmute_' + Date.now() });
          break;
        }
        case 'close': {
          closeGracefully('client_close');
          break;
        }
        default:
          break;
      }
    });

    /**
     * Закрытие по канону: session.close → ждём session.closed (до 15 с),
     * только потом рвём upstream. Без этого финальный usage терялся,
     * а статус сеанса оставался неполным.
     */
    const closeGracefully = (why) => {
      if (closed || closingGraceful) return;
      closingGraceful = true;
      req.log.info({ why, epoch: turnEpoch }, '[MimirLive] закрываю сеанс');
      sendUpstream({ type: 'session.close', event_id: 'close_' + Date.now() });
      closeTimer = setTimeout(() => {
        closeTimer = null;
        req.log.warn({ why }, '[MimirLive] session.closed не пришёл за 15 с');
        try { if (upstream) upstream.close(); } catch (_) {}
      }, 15000);
    };
    socket.on('close', () => {
      // Сообщаем шлюзу, что мы уходим, и даём ему финализировать usage.
      if (!closingGraceful && upstream && upstream.readyState === WebSocket.OPEN) {
        closingGraceful = true;
        sendUpstream({ type: 'session.close', event_id: 'close_' + Date.now() });
      }
    });

    // ── Разрыв: закрываем вторую сторону и фиксируем журнал ──────────────
    socket.on('close', async () => {
      if (closed) return;
      closed = true;
      if (speakIdleTimer) { clearTimeout(speakIdleTimer); speakIdleTimer = null; }
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      pendingBrain = null;
      setTimeout(() => { try { if (upstream) upstream.close(); } catch (_) {} }, 1500);
      if (sessionRowId) {
        const cost = cfg ? live.costFor(lastUsageSeconds, cfg) : 0;
        // ДЕФЕКТ (верификатор 07.12.2026): при стопе по лимиту статус
        // `limit_stop` ставился выше, но шлюз после session.close закрывает
        // сокет, и этот обработчик перезаписывал его на `closed`. Остаток:
        // в БД нельзя отличить «сам закончил» от «остановило ограничение».
        // Если статус уже финальный (limit_stop/closed/error) — не трогаем.
        const current = await db.query(
          'SELECT status FROM mimir_live_sessions WHERE id = $1', [sessionRowId]
        ).then((r) => r.rows[0] && r.rows[0].status).catch(() => null);
        const alreadyFinal = current === 'limit_stop' || current === 'closed' || current === 'error';
        // D-580 (WP3-3.3): биллинг — wall-clock отдельно от billed (шлюза);
        // при расхождении >5% — warn с числами.
        const b = billingSvc.billingCheck({ openedAt, closedAt: Date.now(), billedSeconds: lastUsageSeconds, activeSeconds: lastUsageSeconds });
        if (b.warn) {
          req.log.warn({ wall: b.wallSeconds, billed: b.billedSeconds, pct: b.billingDeltaPct },
            '[MimirLive] billed_seconds выше wall-clock >5%');
        }
        await live.touchSessionRow(db, sessionRowId, {
          status: alreadyFinal ? current : (lastUsageSeconds > 0 ? 'closed' : 'error'),
          ended_at: new Date(),
          active_seconds: b.activeSeconds,
          billed_seconds: b.billedSeconds,
          cost_rub: cost,
        });
      }
      if (promiseGuardTimer) { clearTimeout(promiseGuardTimer); promiseGuardTimer = null; }
    });
  });
}

module.exports = routes;
