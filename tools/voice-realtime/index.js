'use strict';
/**
 * Демон голосового ИИ-агента на Yandex Speech Realtime (WebSocket).
 *   Asterisk AudioSocket 8 кГц SLIN ↔ Yandex Realtime WS (8 кГц вход, 24 кГц выход → ресемплер 24→8).
 *
 *   - вход: framer → энергия входа → BargeDetector → RealtimeClient.appendAudio;
 *     (NLMS-AEC из тракта убран; при активной речи агента вход идёт как есть — эхо не режется);
 *   - выход: Yandex 24 кГц → StreamingResampler24to8 → Playback (пейсинг 20 мс, word-boundary fade) → sock.write;
 *   - state.js: один активный ответ, tool-loop, truncate, reconnect;
 *   - запись Asterisk ai-<uuid>.wav → tmp/calls-rt/<sid>/recording.wav и uploads/private/voice-realtime/<cam_id>.wav;
 *   - журнал: POST /api/voice-realtime/calls, tmp/olesya-calls-rt.jsonl, tmp/calls-rt/<sid>/.
 *
 * Запуск: node tools/voice-realtime/index.js --port 9093
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AudioSocketParser, KINDS, uuidHex } = require('./framer');
const { StreamingResampler24to8 } = require('./audio/resampler');
const { Playback } = require('./audio/playback');
const { rms } = require('./audio/echo');
const { BargeDetector } = require('./audio/barge');
const { RealtimeClient } = require('./realtime-client');
const { RealtimeSession } = require('./state');
const { CallLogger } = require('./store');

const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..', '..');
const PORT = Number(process.env.VOICE_REALTIME_PORT || process.env.OLESYA_PORT || 9093);
const MAX_SESSIONS = Number(process.env.VOICE_REALTIME_MAX_SESSIONS || 10);
const RX_WATCHDOG_MS = Number(process.env.VOICE_REALTIME_RX_WATCHDOG_MS || 20000);
const MAX_CALL_MS = Number(process.env.VOICE_REALTIME_MAX_CALL_MS || 900000);
const DRY_RUN = process.env.VOICE_REALTIME_DRY_RUN !== '0';
const API_URL = (process.env.VOICE_REALTIME_API_URL || `http://127.0.0.1:${process.env.PORT || 3000}`).replace(/\/$/, '');
const API_TOKEN = process.env.VOICE_REALTIME_TOKEN || '';
const RECORD_DIR = process.env.ASTERISK_RECORD_DIR || '/var/spool/asterisk/recordings';
const CASES_DIR = path.join(ROOT, 'uploads', 'private', 'voice-realtime');
const SCENARIO_ID = process.env.VOICE_REALTIME_SCENARIO || 'ov-invoices';
const FRAME_BYTES = 320; // 20 мс 8 кГц

const say = (...a) => { try { console.log(new Date().toISOString().slice(11, 23), ...a); } catch (_) {} };
function ensureDir(d) { try { fs.mkdirSync(d, { recursive: true }); } catch (_) {} }

// Локальные прегенные фразы (DNC/тишина/автоответчик): из tools/voice-realtime/audio/fallbacks/*.slin.
const FALLBACK_DIR = path.join(__dirname, 'audio', 'fallbacks');
const FALLBACK_FILES = { silence1: 'silence-check.slin', silence2: 'no-connection.slin', dnc: 'goodbye.slin', voicemail: 'voicemail.slin' };
const fallbackManifest = require('./audio/fallbacks/manifest.json');
let _lib = null;
function loadFallback(kind,text) {
  const f = FALLBACK_FILES[kind];
  const entry = Object.values(fallbackManifest).find(x=>x.file===f && x.text===text);
  if (!entry) return null;
  try {
    const pcm=fs.readFileSync(path.join(FALLBACK_DIR,f));
    return pcm.length===entry.bytes ? pcm : null;
  } catch (_) { return null; }
}
// Yandex LiveTTS отвергает текст длиннее ~240 символов (HTTP 400 «Too long text»).
// Длинные реплики (итог проекта и т.п.) режем на куски по границам предложений/слов
// и склеиваем аудио. Предел 180 символов — с запасом на нормализацию речи.
function splitForTts(text, max = 180) {
  const s = String(text || '').trim();
  if (!s) return [];
  if (s.length <= max) return [s];
  const parts = [];
  let rest = s;
  while (rest.length > max) {
    let cut = rest.lastIndexOf(' ', max);
    // предпочитаем границу предложения (точка/вопрос/восклицание) в окне 60..max
    for (const re of [/[.!?…]\s/g, /[;:]\s/g, /,\s/g]) {
      let m, best = -1;
      while ((m = re.exec(rest)) !== null && m.index + 1 <= max) best = m.index + 1;
      if (best >= max * 0.4) { cut = best; break; }
    }
    if (cut < max * 0.4) cut = max;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}
async function libSynthesizeLocal(text, speed = 1.0) {
  try {
    if (!_lib) _lib = require('../olesya-lib');
    const parts = splitForTts(text);
    if (!parts.length) return null;
    const voice = process.env.OLESYA_YANDEX_VOICE || 'denis';
    const out = [];
    for (const part of parts) {
      const r = await _lib.synthSlin(part, { voice, role: 'casual', speed });
      if (!r || !r.slin || r.slin.length % 2) return null;
      out.push(r.slin);
    }
    return Buffer.concat(out);
  } catch (_) { return null; }
}

// Потоковый синтез: каждый чанк TTS сразу уходит в воспроизведение.
// onChunk(buf) → false означает «стоп» (barge/отмена). Возвращает true, если
// синтез завершён и все части отданы целиком.
async function libStreamSynthesize(text, onChunk, speed = 1.0) {
  try {
    if (!_lib) _lib = require('../olesya-lib');
    const parts = splitForTts(text);
    if (!parts.length || typeof _lib.streamSlin !== 'function') return false;
    const voice = process.env.OLESYA_YANDEX_VOICE || 'denis';
    let total = 0;
    for (const part of parts) {
      const r = await _lib.streamSlin(part, { voice, role: 'casual', speed }, (buf) => {
        if (!buf || !buf.length) return true;
        total += buf.length;
        const cont = onChunk ? onChunk(buf) : true;
        return cont !== false;
      });
      if (r?.aborted) return false;
    }
    return total > 0;
  } catch (_) { return false; }
}

const { invoiceTools, pilotAllowed, falseSuccess } = require('./invoice-pilot');
// Локальный гейт пилота: звонок с ov-invoices вообще не стартует, если процесс
// демона не запущен в пробном режиме, не на исходящий звонок или не на
// разрешённый номер теста. Проверяем окружение процесса, а не тело запроса.
function pilotGateAllowed(env = process.env, scenarioId = SCENARIO_ID) {
  // Пилотные сценарии (счета и свободный «звонок другу») стартуют только на
  // разрешённый тестовый номер, исходящий и в dry-run. Остальные кампании — как раньше.
  if (scenarioId !== 'ov-invoices' && scenarioId !== 'friend-call' && scenarioId !== 'hr-offer') return true;
  const e = env || {};
  return e.VOICE_REALTIME_DRY_RUN === '1'
    && e.VOICE_REALTIME_PHONE === '+79160614809'
    && (e.VOICE_REALTIME_DIRECTION || 'outbound') === 'outbound';
}
function makeTurnGuard(scenario) {
  return answer => scenario?.id === 'ov-invoices' && falseSuccess(answer)
    ? 'Уточни: это учебный проект. В CRM ничего не изменилось. Не вызывай инструменты.' : null;
}

// Нормализация названий голосовых команд в значения enum (ОБС/расчётный → obs/regular).
function normalizePaymentSource(v) {
  const s = String(v || '').toLowerCase().replace(/[^a-zа-яё ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (/(расч[её]тн|расчёт|рассчет|р\s*с|regular|сч[её]т)/i.test(s)) return 'regular';
  if (/(обс|obs|омс|обэс|об\s*с)/i.test(s)) return 'obs';
  return null;
}

async function api(method, pathName, body) {
  if (!API_TOKEN) { say('api skip: VOICE_REALTIME_TOKEN пуст', method, pathName); return null; }
  try {
    const p = String(pathName || '');
    const fullPath = p.startsWith('/api/voice-realtime') ? p : '/api/voice-realtime' + (p.startsWith('/') ? p : '/' + p);
    const res = await fetch(API_URL + fullPath, {
      method, redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Voice-Token': API_TOKEN },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) say('api http', res.status, method, fullPath, json && (json.error || json.code) || '');
    if (!res.ok) return { ok:false, error:'CRM отклонила запрос', status:res.status, code:json?.code,
      ...(Array.isArray(json?.results) ? {results:json.results} : {}) };
    return json;
  } catch (e) {
    say('api fail', method, pathName, e.message);
    return null;
  }
}

const scenarios = Object.assign(
  { 'ov-invoices': require('./scenarios/ov-invoices') },
  require('./scenarios/others'),
  { 'friend-call': require('./scenarios/friend-call') },
  { 'hr-offer': require('./scenarios/hr-offer') }
);

async function buildContext(scenarioId, target, opts = {}) {
  const sc = Object.hasOwn(scenarios, scenarioId) && scenarios[scenarioId];
  if (!sc) throw new Error('Неизвестный сценарий');
  const hybrid = opts.hybrid === true || (opts.hybrid === undefined && String(process.env.VOICE_REALTIME_HYBRID || '0') === '1' && sc.id === 'ov-invoices');
  const ctx = sc.id === 'ov-invoices' ? { greeting: sc.greetingOv(), date: new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }), hybrid }
    : sc.id === 'friend-call' ? { date: new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }), friendName: target?.name || null, hybrid: false }
    : sc.id === 'hr-offer' ? { date: new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }), workerName: target?.name || 'Никита', side: opts.side === 'worker' ? 'worker' : 'hr', hybrid: false }
    : { payload: target?.payload || {}, targetName: target?.name, date: new Date().toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' }), hybrid: false };
  ctx.instructions = sc.buildInstructions ? sc.buildInstructions(ctx) : '';
  if (ctx.instructions.length > 12000) ctx.instructions = ctx.instructions.slice(0, 12000);
  return { sc, ctx };
}

function normalizeIds(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
}

function safeToolsSchema(sc) {
  // В гибриде финансовые инструменты модели не отдаём: их вызывает только FSM.
  return (sc.tools || []).filter(t => t.name === 'wait_for_user');
}

function buildTools(sessionRef, sc, ctx, logger, callId, playbackAudio, fixture) {
  const tools = Object.create(null);
  const names = (sc.tools || []).map((t) => t.name);
  const pilot = sc.id === 'ov-invoices';
  if (pilot) Object.assign(tools, invoiceTools(sessionRef, playbackAudio, ctx.greeting, fixture));
  for (const n of ['get_worker_payment_context', 'get_ticket_context', 'get_vacancy_context', 'get_site_context']) {
    if (names.includes(n)) tools[n] = async () => ({ ok: true, payload: ctx.payload || {}, name: ctx.targetName || null });
  }
  for (const n of ['record_answer', 'confirm_receipt', 'confirm_boarding', 'report_ticket_issue',
    'record_interest', 'confirm_participation', 'record_decline', 'record_lead']) {
    if (!pilot && names.includes(n)) tools[n] = async (args = {}) => ({ ok: true, recorded: true, name: n, args });
  }
  if (names.includes('schedule_callback')) {
    let pending = null, confirmed = null, scheduled = null, heard = '';
    const reset = () => { pending = confirmed = null; heard = ''; };
    sessionRef?.on?.('completed_audio', text => { heard = text; });
    sessionRef?.client?.on('response.cancelled', reset);
    sessionRef?.client?.on('close', reset);
    sessionRef?.client?.on('input_audio_buffer.speech_started', () => {
      if (sessionRef.playback?.speaking || sessionRef.activeResponseId) reset();
    });
    sessionRef?.on?.('user_text', text => {
      confirmed = null;
      if (pending && !sessionRef.playback?.speaking && !sessionRef.barged && !sessionRef._cancelling &&
          /^(да,? )?подтверждаю( перезвон)?[.!]?$/iu.test(text.trim()) && heard === pending.question) confirmed = pending;
      pending = null; heard = '';
    });
    tools.schedule_callback = async (args = {}) => {
      const phone = sessionRef?.phoneE164;
      const at = String(args.at || '');
      if (!phone || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(at) || !(Date.parse(at) > Date.now())) {
        return { ok: false, error: 'Нужны номер текущего звонка и подтверждённое будущее время с часовым поясом.' };
      }
      if (sessionRef?.dncHandled) return { ok: false, error: 'Абонент запретил перезвон.' };
      if (pilot || process.env.VOICE_REALTIME_DRY_RUN !== '0') return { ok: true, dry_run: true, scheduled: false, at };
      if (!sessionRef.targetId || sessionRef.ending || sessionRef.ended || sessionRef.voicemailHandled) return {ok:false, error:'Нет активной цели.'};
      if (scheduled?.at === at) return {...scheduled,idempotent_replay:true};
      if (confirmed?.at !== at) {
        const when = new Date(at).toLocaleString('ru-RU',{timeZone:'Europe/Moscow',dateStyle:'long',timeStyle:'short'});
        pending = {at,question:`Перезвонить ${when} по Москве? Подтверждаете?`};
        return {ok:false, scheduled:false, error:'Задай вопрос дословно. После ответа «подтверждаю» повтори вызов с тем же временем.', question:pending.question};
      }
      confirmed = null;
      const r = await api('POST', '/callbacks', {call_id:callId,confirmed:true,phone_e164:phone,at,replace_id:scheduled?.id,reason:args.reason || null});
      if (r?.ok !== true || !r.id || r.scheduled !== true || sessionRef.dncHandled || Date.parse(r.at)!==Date.parse(at)) return {ok:false,error:'Перезвон не подтверждён CRM.'};
      scheduled = {...r,at};
      return scheduled;
    };
  }
  if (names.includes('wait_for_user')) {
    tools.wait_for_user = async () => {
      if (sessionRef) {
        sessionRef._suppressResponse = true;
        // Не даём новый ответ на фоновую/пустую реплику.
        if (sessionRef.activeResponseId && sessionRef.client && typeof sessionRef.client.cancelResponse === 'function') {
          try { sessionRef.client.cancelResponse(sessionRef.activeResponseId); } catch (_) {}
        }
      }
      return { ok: true, waiting: true };
    };
  }
  if (names.includes('end_call')) {
    tools.end_call = async (args = {}) => {
      if (sessionRef) { sessionRef._endRequested = true; sessionRef._endRequestedReason = args.reason || 'end_call'; }
      return { ok: true, ending: true };
    };
  }
  // Смысловое перебивание: модель либо возражает/забирает слово, либо молчит.
  if (names.includes('stay_silent')) {
    tools.stay_silent = async () => ({ ok: true, silent: true });
  }
  // «Звонок другу»: Мимир и веб-поиск. Голосовая модель сама решает, когда
  // спросить факт, и получает короткий текстовый ответ для озвучки.
  if (names.includes('ask_mimir')) {
    const bridge = require('./mimir-bridge');
    tools.ask_mimir = async (args = {}) => {
      // Для модели «не нашёл» — нормальный ответ, а не ошибка инструмента:
      // ok=true, иначе state.js запишет BUG_TOOL_ERROR и payload получит error поверх answer.
      const r = await bridge.askMimir(args.question, { log: null });
      return { ok: true, answer: r.answer, question: r.question, found: r.ok !== false };
    };
  }
  if (names.includes('web_search')) {
    const bridge = require('./mimir-bridge');
    tools.web_search = async (args = {}) => {
      const r = await bridge.webSearch(args.query, { log: null });
      return { ok: true, answer: r.answer, query: r.query, found: r.ok !== false };
    };
  }
  if (names.includes('search_internet')) {
    const bridge = require('./mimir-bridge');
    tools.search_internet = async (args = {}) => {
      const r = await bridge.webSearch(args.query, { log: null });
      return { ok: true, answer: r.answer, query: r.query, found: r.ok !== false };
    };
  }
  return tools;
}

async function persistCallStart(callId, meta) {
  return api('POST', '/calls', {
    call_id: callId, scenario_id: meta.scenarioId, phone_e164: meta.phone, direction: meta.direction || 'outbound',
    status: 'in_progress', started_at: new Date().toISOString(), dry_run: DRY_RUN,
    asterisk_uniqueid: meta.uuid || null, asterisk_channel: meta.channel || null, error: null,
  });
}

async function persistCallEnd(callId, logger, meta, reason) {
  await meta.dncWrite;
  if (!meta.registered) return;
  const metrics = { scenario_id: meta.scenarioId, phone_e164: meta.phone, reason, duration_ms:Math.max(0,meta.endedAt-logger.startedAt) };
  // Качество 0–100 считает report.js по ВСЕМ событиям сессии (raw + jsonl, без дублей).
  let quality = null;
  let metricsFull = metrics;
  try {
    const report = require('./report');
    const allEvents = report.readEvents(logger.sid);
    if (allEvents.length) {
      const a = report.analyze(allEvents);
      quality = a.quality_score;
      metricsFull = Object.assign({}, metrics, {
        quality,
        verdict: a.verdict,
        summary: a.metrics,
        deductions: a.deductions || [],
        bug_codes: a.bugSet || [],
      });
    }
  } catch (_) { logger.bug('BUG_METRICS','Не удалось пересчитать оценку'); }
  metricsFull = logger.finalize(metricsFull);
  const saved = await api('POST', '/calls', {
    call_id: callId, status: 'completed', ended_at: new Date(meta.endedAt).toISOString(),
    duration_ms: metrics.duration_ms, metrics: metricsFull, quality_score: quality,
    transcript: { text: logger.transcriptLines.join('\n') },
    actions: (logger._actions && logger._actions.length) ? logger._actions : undefined,
    recording_path: meta.recordingPath || null, recording_size_bytes: meta.recordingBytes || null,
    dry_run: DRY_RUN, error: metricsFull.bugs.join(',') || null,
  });
  if (saved?.ok !== true || saved.call_id !== callId) logger.bug('BUG_FINALIZE','CRM не подтвердила завершение звонка');
}

function collectRecording(uuid, logger, meta) {
  ensureDir(CASES_DIR);
  const dstCall = path.join(logger.getDir(), 'recording.wav');
  const dstPrivate = path.join(CASES_DIR, `${logger.sid}.wav`);
  const tryCopy = (file) => {
    if (!file || !fs.existsSync(file)) return false;
    try {
      const st0 = fs.lstatSync(file);
      if (!st0.isFile() || st0.size<=44 || st0.size>64*1024*1024 || st0.mtimeMs<logger.startedAt-1000) return false;
      const signature = `${file}:${st0.size}:${st0.mtimeMs}`;
      if (meta.wavSeen !== signature) {meta.wavSeen=signature;return false;}
      const wav = fs.readFileSync(file);
      if (wav.length!==st0.size || wav.toString('ascii',0,4)!=='RIFF' || wav.readUInt32LE(4)!==wav.length-8 ||
          wav.toString('ascii',8,16)!=='WAVEfmt ' || wav.readUInt16LE(20)!==1 || wav.readUInt16LE(22)!==1 ||
          wav.readUInt32LE(24)!==8000 || wav.readUInt16LE(34)!==16 || wav.toString('ascii',36,40)!=='data' ||
          wav.readUInt32LE(40)!==wav.length-44 || wav.length%2) return false;
      fs.writeFileSync(dstCall,wav,{mode:0o600});
      fs.writeFileSync(dstPrivate,wav,{mode:0o600});
      const sz = fs.statSync(dstPrivate).size;
      meta.recordingPath = dstPrivate;
      meta.recordingBytes = sz;
      if (logger) logger.event('recording_collected', { path: dstCall, size_bytes: sz });
      return true;
    } catch (e) {
      if (logger) logger.event('recording_copy_fail', { error: e.message });
      return false;
    }
  };
  if (!/^[0-9a-f]{32}$/i.test(uuid) || uuid !== meta.uuid) return false;
  const dashed = uuid.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  return [uuid,dashed].some(id => tryCopy(path.join(RECORD_DIR, `ai-${id}.wav`)));
}

// Одинаковый тракт для AudioSocket и синтетического PCM. Транспорт CRM остаётся снаружи.
function createDialog({sock, scenario, ctx, logger, callId, onEnded, onFatal, onFrame, fixture, opts = {}}) {
  const client = new RealtimeClient({log:logger});
  const pilot = scenario.id === 'ov-invoices';
  const freeCall = scenario.id === 'friend-call' || scenario.id === 'hr-offer';
  const scenarioPolicy = scenario.policy || {};
  const barge = new BargeDetector({
    windowMs:Number(process.env.VOICE_REALTIME_BARGE_WINDOW_MS || 80),
    graceMs:Number(process.env.VOICE_REALTIME_BARGE_GRACE_MS || 100),
    greetingGraceMs:Number(process.env.VOICE_REALTIME_BARGE_GREETING_GRACE_MS || 200),
    floor:Number(process.env.VOICE_REALTIME_BARGE_FLOOR_RMS || 2200),
  });
  // Контролируемый echo-gate: пока агент говорит, эхо собственного голоса имеет
  // известный потолок (ослабление линии). Порог локального barge поднимается до
  // max(floor, txPeak * ECHO_GATE_RATIO): тише этого — эхо, громче — человек.
  // txPeak — пик исходящего за последние кадры с затуханием (старт реплики не
  // должен давать низкий порог на её первом громком кадре).
  // Это не NLMS-подавление: голос громче порога проходит и перебивает как раньше.
  const echoGateRatio = Number(process.env.VOICE_REALTIME_ECHO_GATE_RMS || 0.55);
  let txPeak = 0;
  const playback = new Playback(sock,{log:logger,maxQueueMs:pilot ? 30500 : undefined,
    onFrame(buf, meta) {
      const lvl = Math.round(rms(buf));
      txPeak = Math.max(lvl, Math.round(txPeak * 0.97));
      logger.audioOut(buf);
      session.noteFrame(buf,meta);
      onFrame?.(buf,meta);
    }});
  const hybrid = pilot && String(process.env.VOICE_REALTIME_HYBRID || '0') === '1';
  const pickupWaitMs = pilot
    ? Number(process.env.VOICE_REALTIME_PICKUP_WAIT_MS || 1500)
    : (freeCall ? Number(process.env.VOICE_REALTIME_PICKUP_WAIT_MS || scenarioPolicy.pickupWaitMs || 1500) : 0);
  const session = new RealtimeSession({client, playback, log:logger,
    toolsSchema: hybrid ? safeToolsSchema(scenario) : scenario.tools,
    opening:scenario.opening?.(ctx) || '', instructions:ctx.instructions,
    voice: opts.voice || null, role: opts.role || null,
    speed: opts.speed != null ? Number(opts.speed) : (freeCall ? Number(process.env.VOICE_REALTIME_SPEED || scenarioPolicy.speed || 1.0) : null),
    localPhrases: scenarioPolicy.localPhrases || undefined,
    pickupPhrases: scenarioPolicy.pickupPhrases || undefined,
    policy:{strictInput:pilot, hybrid,
      dynamicVad:String(process.env.VOICE_REALTIME_DYNAMIC_VAD || '0') === '1',
      autoResponse: pilot ? !hybrid : (freeCall && scenarioPolicy.autoResponse !== undefined
        ? scenarioPolicy.autoResponse !== false
        : process.env.VOICE_REALTIME_AUTO_RESPONSE !== 'false'),
      vadSilenceMs: scenarioPolicy.vadSilenceMs,
      vadThreshold: scenarioPolicy.vadThreshold,
      pickupWaitMs,
      pickupAskTimeoutMs: scenarioPolicy.pickupAskTimeoutMs ?? 4000,
      pickupRepeatTimeoutMs: scenarioPolicy.pickupRepeatTimeoutMs ?? 4000,
      thinkingFillers: scenarioPolicy.thinkingFillers,
      greetingDirective: scenarioPolicy.greetingDirective,
      deferManualResponse: freeCall,
      memoryRefreshMs: freeCall ? Number(process.env.VOICE_REALTIME_MEMORY_REFRESH_MS || scenarioPolicy.memoryRefreshMs || 0) : 0,
      interruptAfterMs: freeCall ? Number(process.env.VOICE_REALTIME_INTERRUPT_AFTER_MS || scenarioPolicy.interruptAfterMs || 0) : 0,
      interjectDirective: scenarioPolicy.interjectDirective || '',
      interjectSemantic: freeCall === true,
      interjectProtectMs: scenarioPolicy.interjectProtectMs || 2500,
      paraphraseToolResult: freeCall === true,
      noGreeting: opts && opts.noGreeting === true,
      maxOutputTokens: freeCall ? Number(process.env.VOICE_REALTIME_MAX_OUTPUT_TOKENS || scenarioPolicy.maxOutputTokens || 250) : 0,
      maxToolRounds: freeCall ? Number(process.env.VOICE_REALTIME_MAX_TOOL_ROUNDS || 4) : 4,
      toolTimeoutMs: freeCall ? Number(process.env.VOICE_REALTIME_TOOL_TIMEOUT_MS || 25000) : 10000,
      autoResponseFallbackMs: freeCall ? Number(process.env.VOICE_REALTIME_AUTO_FALLBACK_MS || 900) : 1200},
    onEnded, onFatal, turnGuard:makeTurnGuard(scenario),
    speakLocal:async ({kind,text}) => {
      const slin = loadFallback(kind,text) || await libSynthesizeLocal(text, session.speed || 1.0);
      if (!slin || playback.closed) return false;
      playback.markTurnStart();
      playback.write(slin,{local:kind}); playback.flush();
      const drained = await playback.waitDrain(Math.max(6000, slin.length / 16 + 4000));
      const complete = drained && !playback.closed && !session._localBarge && playback.playedInTurnMs()>=slin.length/16;
      if (complete) logger.transcript('ИИ',text);
      else if (playback.playedInTurnMs()) logger.transcript('ИИ',`[оборвано] ${playback.playedInTurnMs()} мс`);
      return complete;
    }});
  let resampler = new StreamingResampler24to8();
  let resamplerResponseId = null;
  let modelPlaybackStarted = false;
  function playResponse(buf, text) {
    if (playback.closed || session.barged || session._cancelling) return;
    const rid = session.activeResponseId || null;
    if (pilot && rid !== resamplerResponseId) {
      resampler = new StreamingResampler24to8();
      resamplerResponseId = rid;
      modelPlaybackStarted = false;
    }
    if (pilot && session._hybrid && rid && !modelPlaybackStarted) {
      modelPlaybackStarted = true;
      if (!session._playing) {
        // Если _onAudioDelta уже успел завести трек — kind/текст берём из него.
        const existing = session._playing && session._playing.kind ? session._playing.kind : (session._currentPromptKind || null);
        if (!session._playing) {
          session.trackPlayback(session.transcriptAccum || session.textAccum || '', 0, false, { streaming: true, kind: existing });
          if (session._playing) {
            session._playing.item_id = session.activeItemId || null;
            session._playing.streamDone = false;
          }
        }
      }
    }
    const pcm = resampler.push(buf);
    if (!pcm || !pcm.length) return;
    if (!playback.speaking) barge.onAgentSpeechStart(session._greetingTurn);
    playback.write(pcm,{playback_id:session._playing?.playback_id,item_id:session.activeItemId,local:false});
    if (pilot) playback.flush();
  }
  if (pilot) session.synthesizeVerified = async text => {
    // Длинный проект синтезируем по счетам. До первого кадра нужны все части.
    const parts = text.split(/(?<=;)\s+/);
    if (parts.length === 1) return libSynthesizeLocal(text);
    const audio = [];
    for (const part of parts) {
      const pcm = await libSynthesizeLocal(part, 1.1);
      if (!pcm?.length || pcm.length % 2) return null;
      audio.push(pcm);
    }
    return Buffer.concat(audio);
  };
  if (pilot) session.synthesizeVerifiedStream = async (text, onChunk) => {
    // Поток: короткие реплики и длинный итог идут чанками в воспроизведение.
    return libStreamSynthesize(text, onChunk, 1.1);
  };
  session.tools = buildTools(session,scenario,ctx,logger,callId,playResponse,fixture);
  if (!pilot || hybrid) {
    session.on('audio_out_24k', playResponse);
    session.on('completed_audio',()=>playback.flush());
  }
  function feed(pcm) {
    if (session.ended || playback.closed) return false;
    if (pilot && (session.ending || session._endRequested)) {
      logger.audioIn(pcm); // сохраняем запись, но на прощании STT уже не нужен
      return true;
    }
    if (!client.appendAudio(pcm)) return false;
    logger.audioIn(pcm);
    const level = Math.round(rms(pcm));
    session.noteInboundEnergy(level,pcm.length/2);
    if (playback.speaking && playback.playedInTurnMs()>=80) {
      const gate = Math.max(barge.floor, Math.round(txPeak * echoGateRatio));
      const b = barge.feed(level,0,true,gate);
      if (b.barge) session.notifyLocalBarge({source:'local',rms:level,threshold:b.threshold});
    } else { txPeak = 0; barge.reset(); }
    return true;
  }
  return {client,session,playback,feed};
}

// ── одна сессия ─────────────────────────────────────────────────────────
function handleConnection(sock, activeSessions) {
  const parser = new AudioSocketParser();
  let uuid = null;
  let closed = false;
  let setupDone = null;
  let scenario = null;
  let ctx = null;
  let logger = null;
  let client = null;
  let session = null;
  let callId = null;
  let playback = null;
  let feed = null;
  let lastRxAt = Date.now();
  let rxWatchdog = null;
  let maxCallTimer = null;
  let meta = null;
  let sessionHandle = null;

  const closeAll = (reason) => {
    if (closed) return;
    closed = true;
    clearInterval(rxWatchdog);
    clearTimeout(maxCallTimer);
    try { if (playback) playback.close(); } catch (_) {}
    try { sock.end(); } catch (_) {}
    try { sock.destroy(); } catch (_) {}
    try { if (client && !client.closed) client.hardClose(); } catch (_) {}
    if (session) {
      session.ended = true;
      session._clearAllTimers();
      session.finishPlayback(true);
    }
    const endedAt = Date.now();
    Promise.resolve(setupDone).then(async () => {
      if (!logger || !meta?.registered) return;
      logger.event('audio_socket_close',{reason});
      meta.endedAt = endedAt;
      for (let i=0;i<12 && !meta.recordingPath;i++) {
        await new Promise(resolve=>setTimeout(resolve,500));
        collectRecording(uuid,logger,meta);
      }
      if (!meta.recordingPath) logger.bug('BUG_NO_RECORDING',`Нет завершённого WAV ${uuid}`);
      await persistCallEnd(callId,logger,meta,reason);
    }).catch(()=>logger?.bug('BUG_FINALIZE','Ошибка завершения звонка')).finally(()=>{
      if (uuid && activeSessions.get(uuid) === sessionHandle) activeSessions.delete(uuid);
    });
  };

  sock.on('error', (e) => { if (logger) logger.event('audio_socket_error', { error: e.message }); closeAll('socket_error'); });

  sock.on('data', async (chunk) => {
    if (closed) return;
    lastRxAt = Date.now();
    const frames = parser.push(chunk);
    for (const f of frames) {
      if (f.unknown || f.error) { if (logger) logger.event('audio_frame_error', { kind: f.kind, error: f.error }); continue; }
      if (f.kind === KINDS.ERROR) { closeAll('as_error'); return; }
      if (f.kind === KINDS.DTMF) { if (logger) logger.event('dtmf', { digit: f.payload.toString('utf8') }); continue; }
      if (f.kind === KINDS.SILENCE) continue;
      if (f.kind === KINDS.UUID || f.kind === KINDS.UUID_ALT) {
        const u = uuidHex(f.payload);
        if (!u) { if (logger) logger.event('uuid_bad', { len: f.payload.length, kind: f.kind }); continue; }
        if (uuid === u) continue;
        if (uuid || activeSessions.has(u)) return closeAll('uuid_conflict');
        uuid = u;
        sessionHandle = {};
        activeSessions.set(u, sessionHandle);
        setupDone = setupSession(u).catch(() => closeAll('setup_failed'));
        await setupDone;
        continue;
      }
      if (f.kind === KINDS.AUDIO) {
        // Fallback: некоторые версии Asterisk шлют аудио без UUID-кадра. Не рвём
        // соединение (иначе тишина в трубке) — заводим сессию со своим UUID.
        if (!uuid) {
          uuid = crypto.randomBytes(16).toString('hex');
          sessionHandle = {};
          activeSessions.set(uuid, sessionHandle);
          setupDone = setupSession(uuid).catch(() => closeAll('setup_failed'));
          await setupDone;
        }
        if (!session || closed) continue;
        feed(f.payload);
      }
    }
  });

  sock.on('close', () => closeAll('peer_close'));

  async function setupSession(uuidKey) {
    if (session) return;
    if (!pilotGateAllowed()) {
      closeAll('pilot_local_gate'); return;
    }
    if (!Object.hasOwn(scenarios, SCENARIO_ID)) { closeAll('unknown_scenario'); return; }
    const built = await buildContext(SCENARIO_ID, null);
    scenario = built.sc;
    ctx = built.ctx;
    // Для кампании диалплан должен передать VOICE_REALTIME_CALL_ID как UUID AudioSocket.
    callId = !DRY_RUN && /^[a-f0-9]{32}$/i.test(uuidKey)
      ? uuidKey.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5') : crypto.randomUUID();
    meta = {
      scenarioId: scenario.id || SCENARIO_ID,
      phone: DRY_RUN ? process.env.VOICE_REALTIME_PHONE || null : null,
      direction: process.env.VOICE_REALTIME_DIRECTION || 'outbound',
      uuid: uuidKey,
      channel: process.env.VOICE_REALTIME_CHANNEL || null,
      recordingPath: null,
      recordingBytes: null,
    };
    // «Звонок другу»: до загрузки Мимир-моста читаем .env (там ROUTERAI/DB/OPENAI
    // и VOICE_REALTIME_DIRECTOR_LOGIN). В остальных сценариях поведение прежнее.
    if (scenario.id === 'friend-call' && typeof process.loadEnvFile === 'function') {
      try { process.loadEnvFile(path.join(ROOT, '.env')); } catch (_) {}
    }
    logger = new CallLogger({ root: ROOT, sid: callId, callId, port: PORT });
    logger.event('connect', { uuid: uuidKey, scenario: scenario.id });
    logger.event('audio_socket_open', { uuid: uuidKey });
    logger.event('prompt_built', {
      scenario: scenario.id, instructions_len: ctx.instructions.length,
      tools: (scenario.tools || []).length, queue_len: (ctx.queue || []).length,
    });

    const start = await persistCallStart(callId, meta);
    meta.registered = start?.ok === true && start.call_id === callId;
    if (closed) return;
    if (start?.ok !== true || start.call_id !== callId || (!DRY_RUN && (!start.target_id || !start.phone_e164 || start.dry_run !== false)) ||
        (scenario.id === 'ov-invoices' && !pilotAllowed(meta, callId, start))) {
      logger.event('pilot_blocked', { reason: 'crm_dry_run_unconfirmed' });
      closeAll('pilot_crm_gate'); return;
    }
    ({client,session,playback,feed} = createDialog({sock, scenario, ctx, logger, callId,
      onEnded: () => closeAll('session_ended'),
      onFatal: () => closeAll('fatal'),
    }));
    meta.phone = start.phone_e164 || meta.phone;
    session.phoneE164 = meta.phone;
    session.targetId = start.target_id;
    logger._actions = session._actions;
    session.once('dnc', () => {
      // Запрет действует и для пилота. Не ждём финализации WAV и не доверяем номеру из текста.
      meta.dncWrite = api('POST','/dnc',{call_id:callId}).then(result => {
        if (result?.dnc === true && result.call_id === callId) logger.event('dnc_recorded',{});
        else logger.bug('BUG_DNC_NOT_SAVED','CRM не подтвердила запрет звонков');
      });
    });
    await session.start();
    if (closed) return;

    rxWatchdog = setInterval(() => {
      if (closed) return;
      if (Date.now() - lastRxAt > RX_WATCHDOG_MS) {
        logger.event('watchdog_rx_timeout', { ms: RX_WATCHDOG_MS });
        closeAll('rx_timeout');
      }
    }, 1000);
    maxCallTimer = setTimeout(() => {
      if (closed || !session) return;
      logger.event('max_call_duration', { ms: MAX_CALL_MS });
      session.beginEnd('max_duration');
    }, MAX_CALL_MS);
  }

}

// ── сервер ──────────────────────────────────────────────────────────────
function main() {
  ensureDir(path.join(ROOT, 'tmp'));
  ensureDir(CASES_DIR);
  const activeSessions = new Map();
  let openSockets = 0;
  // Срок хранения диагностических записей: раз в сутки удаляем устаревшие WAV/PCM
  // (текстовый журнал не трогаем). Интервал задаётся VOICE_REALTIME_RETENTION_SWEEP_MS.
  let retentionTimer = null;
  const retentionMs = Number(process.env.VOICE_REALTIME_RETENTION_SWEEP_MS || 24 * 3600 * 1000);
  if (retentionMs > 0) {
    try {
      const retention = require('./retention');
      const runSweep = () => {
        try {
          const r = retention.sweep(ROOT, retention.DEFAULT_DAYS, true);
          if (r.removed) say(`retention: удалено записей/файлов ${r.removed}, ${(r.total / 1048576).toFixed(2)} МБ`);
        } catch (e) { say('retention error:', e.message); }
      };
      retentionTimer = setInterval(runSweep, retentionMs);
      retentionTimer.unref?.();
      setTimeout(runSweep, Math.min(retentionMs, 60000)).unref?.();
    } catch (e) { say('retention init error:', e.message); }
  }

  const server = net.createServer((sock) => {
    if (openSockets >= MAX_SESSIONS) {
      say('лимит сессий превышен', openSockets, '>=', MAX_SESSIONS, '— закрываю новый сокет');
      try { sock.end(); } catch (_) {}
      try { sock.destroy(); } catch (_) {}
      return;
    }
    openSockets++;
    sock.on('close', () => { openSockets = Math.max(0, openSockets - 1); });
    handleConnection(sock, activeSessions);
  });
  server.listen(PORT, '127.0.0.1', () => {
    say(`Voice Realtime daemon слушает 127.0.0.1:${PORT} | scenario=${SCENARIO_ID} | dryRun=${DRY_RUN} | maxSessions=${MAX_SESSIONS}`);
    say(`API=${API_URL} token=${API_TOKEN ? 'set' : 'MISSING'} key=${(process.env.OLESYA_YANDEX_TTS_KEY || process.env.YANDEX_SPEECHKIT_API_KEY) ? 'set' : 'MISSING'}`);
  });
  server.on('error', (e) => { say('server error:', e.message); process.exit(1); });

  const shutdown = () => { say('shutdown'); if (retentionTimer) clearInterval(retentionTimer); try { server.close(); } catch (_) {} process.exit(0); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) main();

module.exports = { createDialog, pilotAllowed, pilotGateAllowed, buildContext, buildTools, normalizeIds, normalizePaymentSource, collectRecording, makeTurnGuard, loadFallback, api };
