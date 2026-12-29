#!/usr/bin/env node
'use strict';
/**
 * Олеся — голосовой секретарь/продажник на исходящем звонке.
 *
 * Цепочка:
 *   Asterisk AudioSocket (8 кГц slin) → VAD → STT (RouterAI grok-stt / Whisper)
 *   → LLM stream (DeepSeek chat v3.1) → нарезка по фразам → TTS Eleven (RouterAI)
 *   → 8 кГц slin обратно в AudioSocket (20 мс кадры) + преген типовых реплик.
 *
 * Особенности:
 *   - преген реплик с диска (мгновенно);
 *   - soft-timeout filler, если ответ не начался за OLESYA_FILLER_DELAY_MS;
 *   - barge-in: перебивание сбрасывает очередь воспроизведения и LLM;
 *   - DNC: «снимите/не звоните» → мгновенный ответ из прегена и закрытие;
 *   - журнал диалога в tmp/olesya-calls.jsonl.
 *
 * Запуск: node tools/olesya-secretary.js --port 9092
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const lib = require('./olesya-lib');

const PORT = Number(process.env.OLESYA_PORT || process.env.OLAV_PORT || 9092);
const SAMPLE_RATE = 8000;
const VAD_RMS = Number(process.env.OLESYA_VAD_RMS || 650);
const VAD_SILENCE_MS = Number(process.env.OLESYA_VAD_SILENCE_MS || 520);
const MIN_SPEECH_MS = Number(process.env.OLESYA_MIN_SPEECH_MS || 260);
// Паузы между смысловыми блоками ответа (как в живой речи).
const SEGMENT_PAUSE_MS = Number(process.env.OLESYA_SEGMENT_PAUSE_MS || 150);
const MAX_UTTER_MS = Number(process.env.OLESYA_MAX_UTTER_MS || 20000);
// Barge-in: телефонное эхо собственного голоса громкое, поэтому порог выше
// обычного VAD и требуется длительное перебивание (~400 мс).
const BARGE_RMS = Number(process.env.OLESYA_BARGE_RMS || 2200);
const BARGE_TICKS = Number(process.env.OLESYA_BARGE_TICKS || 20); // 20 × 20 мс = 400 мс
const BARGE_GRACE_MS = Number(process.env.OLESYA_BARGE_GRACE_MS || 500);
const FILLER_DELAY_MS = Number(process.env.OLESYA_FILLER_DELAY_MS || 550);
// Ждём «алло/слушаю» человека до 6 с, чтобы приветствие не перебивало его.
const GREET_WAIT_MS = Number(process.env.OLESYA_GREET_WAIT_MS || 6000);
// Если после приветствия клиент молчит 5 с — проверить связь: «Добрый день! Вы меня слышите?»
const SILENCE_CHECK_MS = Number(process.env.OLESYA_SILENCE_CHECK_MS || 5000);
// Сколько ждём ответа на «вы меня слышите?» перед повторной проверкой.
const SILENCE_RETRY_MS = Number(process.env.OLESYA_SILENCE_RETRY_MS || 6000);
const LLM_MODEL = process.env.OLESYA_LLM_MODEL || 'deepseek/deepseek-chat-v3.1';
const MAX_TOKENS = Number(process.env.OLESYA_MAX_TOKENS || 140);
// LLM видит ВСЮ транскрипцию разговора (история не обрезается).
// 0 = без лимита; можно задать ограничение через env при необходимости.
const HISTORY_LIMIT = Number(process.env.OLESYA_HISTORY_LIMIT || 0);
const VOICE = lib.YANDEX_VOICE;
const LOG_FILE = process.env.OLESYA_LOG_FILE || path.join(lib.ROOT, 'tmp', 'olesya-calls.jsonl');
// Сценарий: 'ov' (звонок ОВ по счетам) или 'sale' (продажи промывки).
const SCENARIO = process.env.OLESYA_SCENARIO || 'ov';
const PROMPT_FILE = process.env.OLESYA_PROMPT_FILE || path.join(__dirname, SCENARIO === 'ov' ? 'olesya-prompt-ov.txt' : 'olesya-prompt.txt');
const P = require('./olesya-phrases');
const ovData = require('./olesya-ov-data');
const SILENCE_CHECK_TEXT = process.env.OLESYA_SILENCE_CHECK_TEXT || (SCENARIO === 'ov' ? P.SILENCE_CHECK_OV : P.SILENCE_CHECK_TEXT);

const AS_KIND_UUID = 0x00;
const AS_KIND_AUDIO = 0x10;
const AS_KIND_ERROR = 0xff;
const AS_KIND_DTMF = 0x03;
const AS_KIND_SILENCE = 0x04;

const say = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const GREETING_TEXT = P.GREETING_TEXT;
const FILLERS = P.FILLERS;
const PREGEN_INTENTS = P.PREGEN_INTENTS;
const GREETING_END_GUARD_MS = 250;
// Разрешение говорить («алло / слушаю / да / здравствуйте»), после которого
// вместо повторного приветствия сразу идёт pitch. Срабатывает только один раз.
const GREET_LIKE_RE = /^(алло|алё|ало|hello|хай|слушаю|я вас слушаю|да,?\s*слушаю|да,?\s*я вас слушаю|да|да да|здравствуйте|добрый (день|вечер|утро)|привет|конечно|говорите|минуту|минутку|давайте|хорошо)[\s!.,?]*$/i;
const GREET_SIGNAL_RE = /^(алло|алё|ало|hello|хай|слушаю|я вас слушаю|да,?\s*слушаю|да,?\s*я вас слушаю|да|да[-,\s]*да|здравствуйте|добрый (день|вечер|утро)|привет|конечно|говорите|минуту|минутку|давайте|хорошо|ага|угу|ок|окей|yes|ok|именно|верно|конечно)[\s!.,?]*$/i;
// Реплика-разрешение «я вас слушаю» в свободной форме (для приветствия).
// ВАЖНО: только короткое «слушаю / слышу / алло / да», а не любая фраза с «да»
// (иначе «Да нормально, как у тебя?» ошибочно принимается за «слушаю»).
function isListenOnly(raw) {
  const t = String(raw || '').trim().replace(/[,!?.…—–-]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!t) return false;
  // «Да хорошо», «да нормально», «да так» — это ОТВЕТ на «как дела», а не «слушаю».
  if (/^(да|ага|угу)\s+(хорошо|нормально|неплохо|так|пойдёт|пойдет|ок|отлично|замечательно|сойдёт|сойдет|ничего|жизнь\s+хороша)/i.test(t)) return false;
  if (GREET_SIGNAL_RE.test(t)) return true;
  const words = t.split(' ').filter(Boolean);
  if (words.length > 5) return false;
  // Есть «слушаю/слышу/алло» — значит это про связь, а не содержательный ответ.
  if (/(слыш|слушаю|алло|алё|на связи|угу|ага|окей|ок\b|yes)/i.test(t)) return true;
  // Короткое «да / да-да» без содержательного продолжения.
  if (/^(да|ага|угу)(\s+(да|ага|угу))*$/i.test(t)) return true;
  return false;
}
const DNC_TEXT = 'Понял, больше не побеспокоим. Всего доброго!';
const ROBOT_TEXT = 'Нет, это не робот, меня зовут Никита, компания «Асгард Сервис». Удобно сейчас говорить?';
const TIMEOUT_TEXT = 'Вы ещё на линии?';

function loadPrompt() {
  // Сценарий ОВ: динамический промпт с актуальной очередью счетов из БД.
  if (SCENARIO === 'ov') {
    try {
      const p = ovData.getOvPrompt();
      if (p && p.length > 200) return p;
    } catch (e) { say('ov prompt (БД) не собран:', e.message); }
  }
  try { return fs.readFileSync(PROMPT_FILE, 'utf8').trim(); }
  catch (e) {
    say('промпт не прочитан:', PROMPT_FILE, e.message);
    return 'Ты — Никита, менеджер отдела продаж ООО «Асгард Сервис» (Москва). Говоришь коротко, 8–18 слов, один вопрос за ход.';
  }
}

let SYSTEM_PROMPT = loadPrompt();
// Перечитываем промпт раз в минуту (очередь счетов в CRM может меняться).
const promptRefresh = setInterval(() => {
  if (SCENARIO !== 'ov') return;
  try { SYSTEM_PROMPT = loadPrompt(); } catch (_) {}
}, 60000);
if (promptRefresh.unref) promptRefresh.unref();

/** Убрать то, что TTS не надо читать вслух (markdown, ремарки, эмодзи). */
function cleanForSpeech(s) {
  return String(s || '')
    .replace(/[*_`~#>|]/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const DNC_RE = /(снимите|снять с|уберите|не звоните|больше не звоните|не звони(?:те)?\s+(?:сюда|мне|больше)|больше\s+не\s+звони(?:те)?|отстаньте|отстань|хватит звонить|не беспокойте|в чёрный список|в черный список|dnc)/i;
const ROBOT_RE = /(это робот|вы робот|робот\?|это бот|вы бот|искусственный интеллект|нейросет|это ии)/i;
const HUMAN_RE = /(только с человеком|дайте человека|позовите человека|соедините с человеком|живого человека)/i;
const NO_SYSTEMS_RE = /(нет труб|труб нет|нет таких систем|нет теплообменник|нечего чистить|нет сетей|нет канализации|нет теплосет|нет коммуникац|нет оборудования|у нас этого нет|такого нет)/i;
// Автоответчик / голосовая почта: «лучшее, что вы можете сделать», «продиктуйте сообщение»,
// «абонент прочитает», «есть ещё сообщение для абонента» и т.п.
const VOICEMAIL_RE = /(голосов(ая|ую)\s+почт|автоответчик|оставьте\s+(своё|свое)?\s*сообщение|продиктуйте\s+сообщение|сообщение\s+для\s+абонента|абонент\s+его\s+прочитает|лучшее,?\s+что\s+вы\s+сейчас\s+можете\s+сделать|после\s+сигнала|запишите\s+сообщение|абонент\s+не\s+может\s+ответить)/i;
// Односложные заминки-паузы («ну», «эм», «так», «э»): это не реплика, а раздумье.
// Не отвечаем — ждём продолжения мысли.
const HESITATION_RE = /^(ну|э|эм|ээ|мм|м|так|это|вот|короче|значит|да\s+ну|ну\s+да|ну\s+вот|э\s+э|м\s+м)[\s!.,…]*$/i;
const HARD_NO_RE = /(не звоните|больше не звоните|хватит|не беспокойте|отстаньте|снимите)/i;

function newSession(sock) {
  const sid = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14) + '-' + Math.random().toString(16).slice(2, 6);
  let closed = false;
  let pending = Buffer.alloc(0);
  let uuid = '';
  const startedAt = Date.now();

  // VAD
  let speech = [];
  let voiced = false;
  let silenceMs = 0;
  let bargeTicks = 0;
  let utteranceEndsAt = 0;
  let firstUtteranceHandled = false;
  let greeted = false;
  let greetTimer = null;
  let firstSpeechSeenAt = 0;
  // До приветствия: копим длительность громкой речи, чтобы не ждать STT «алло»
  // (приветствие стартует сразу, как только человек начал говорить, а не после
  // распознавания). И пропускаем эту первую реплику-сигнал, чтобы не ответить на неё дважды.
  let preGreetLoudMs = 0;
  let suppressListenAfterGreet = false;
  let voicemailHandled = false;
  let lastRxAt = Date.now();

  // Watchdog: если Asterisk перестал присылать аудио (звонок завершён, но сокет
  // висит полуоткрытым — бывает с автоответчиками), закрываем сессию через 20 с тишины.
  const rxWatchdog = setInterval(() => {
    if (closed) return;
    if (Date.now() - lastRxAt > 20000) {
      say('watchdog: 20 с без входящего аудио — закрываю сессию');
      closed = true;
      try { sock.destroy(); } catch (_) {}
      clearInterval(rxWatchdog);
    }
  }, 5000);
  rxWatchdog.unref && rxWatchdog.unref();

  // Собеседник/агент
  const history = []; // {role:'user'|'assistant', content}
  let busy = false;
  let epoch = 0;
  let activeLlm = null;
  let fillerTimer = null;
  let answeredThisTurn = false;
  let turnClosed = false;
  let lastFillerIdx = -1;

  // Audio TX
  let txQueue = [];
  let txTimer = null;
  let playingSince = 0;

  const logEvent = (obj) => {
    try {
      fs.appendFileSync(LOG_FILE, JSON.stringify(Object.assign({ ts: new Date().toISOString(), sid }, obj)) + '\n');
    } catch (_) {}
  };

  let fadeFrames = []; // короткий спад при barge-in, чтобы обрыв не был «щелчком»

  const pumpTx = () => {
    txTimer = null;
    if (closed) { txQueue = []; fadeFrames = []; return; }
    let chunk = null;
    if (fadeFrames.length) {
      chunk = fadeFrames.shift();
    } else {
      const item = txQueue.shift();
      if (item) chunk = item.chunk || item;
    }
    if (!chunk) { playingSince = 0; return; }
    if (!playingSince) playingSince = Date.now();
    const hdr = Buffer.from([AS_KIND_AUDIO, (chunk.length >> 8) & 0xff, chunk.length & 0xff]);
    try { sock.write(Buffer.concat([hdr, chunk])); }
    catch (_) { closed = true; txQueue = []; fadeFrames = []; return; }
    if (fadeFrames.length || txQueue.length) txTimer = setTimeout(pumpTx, 20);
    else txTimer = setTimeout(() => { txTimer = null; if (!txQueue.length && !fadeFrames.length) playingSince = 0; }, 20);
  };

  /** Плавный спад (100 мс) из начала очереди при перебивании. */
  const softStopTx = () => {
    const frames = [];
    while (frames.length < 5 && txQueue.length) {
      const item = txQueue.shift();
      frames.push(item.chunk || item);
    }
    txQueue = [];
    fadeFrames = frames.map((buf, i) => {
      const gain = Math.max(0, 1 - (i + 1) / (frames.length + 1));
      const out = Buffer.alloc(buf.length);
      for (let off = 0; off + 1 < buf.length; off += 2) {
        out.writeInt16LE(Math.round(buf.readInt16LE(off) * gain), off);
      }
      return out;
    });
    if (txTimer) { clearTimeout(txTimer); txTimer = null; }
    if (fadeFrames.length) txTimer = setTimeout(pumpTx, 20);
    else playingSince = 0;
  };

  const writeSlin = (slin, isFiller) => {
    if (closed || !slin || !slin.length) return;
    for (let off = 0; off < slin.length; off += 320) {
      const chunk = slin.subarray(off, Math.min(320 + off, slin.length));
      txQueue.push(isFiller ? { chunk, filler: true } : { chunk, filler: false });
    }
    if (!txTimer) txTimer = setTimeout(pumpTx, 20);
  };

  /** Пауза тишины между смысловыми блоками (как в живой речи). */
  const queuePause = (ms) => {
    if (closed || !ms || ms <= 0) return;
    const silence = Buffer.alloc(Math.round(16000 * ms / 1000));
    for (let off = 0; off < silence.length; off += 320) {
      txQueue.push({ chunk: silence.subarray(off, Math.min(320 + off, silence.length)), filler: false, pause: true });
    }
    if (!txTimer) txTimer = setTimeout(pumpTx, 20);
  };

  /** Убрать из очереди ещё не отправленные filler-кадры (ответ уже пошёл). */
  const dropQueuedFillers = () => {
    if (!txQueue.length) return;
    txQueue = txQueue.filter((x) => !x.filler);
  };

  const clearTx = () => {
    txQueue = [];
    playingSince = 0;
    if (txTimer) { clearTimeout(txTimer); txTimer = null; }
  };

  const waitTxDrain = () => new Promise((resolve) => {
    const tick = () => {
      if (closed || (!txQueue.length && !txTimer)) return resolve();
      setTimeout(tick, 60);
    };
    tick();
  });

  /** Синтезировать и сразу поставить в очередь воспроизведения. */
  const speak = async (text) => {
    const clean = cleanForSpeech(text);
    if (!clean || closed) return false;
    const r = await lib.synthSlin(clean, { voice: VOICE });
    if (closed) return false;
    writeSlin(r.slin, false);
    return true;
  };

  /** Прегенная реплика (из кэша; если вдруг нет — синтезируется и закэшируется). */
  const speakPregen = async (text) => {
    try { return await speak(text); }
    catch (e) { say('pregen fail:', e.message); return false; }
  };

  /** Озвучить реплику из кэша и дождаться её окончания (для сценария ОВ). */
  const sayPregenAndDrain = async (text) => {
    cancelFiller();
    answeredThisTurn = true;
    try { await speakPregen(text); await waitTxDrain(); } catch (_) {}
  };

  /** Подобрать filler ПО СМЫСЛУ вопроса (а не случайное «Ммм»). */
  const pickFiller = (userText) => {
    const t = String(userText || '');
    for (const it of P.CONTEXT_FILLERS || []) {
      if (it.re.test(t)) return it.text;
    }
    // Нет явного контекста — короткий нейтральный.
    if (userText) return P.CONTEXT_FALLBACK;
    const idx = Math.floor(Math.random() * FILLERS.length);
    return FILLERS[idx];
  };

  /** Если реплика — жалоба/плохое настроение, filler не нужен: сразу эмпатия. */
  const isNegativeMood = (userText) => /(плох|не\s+очень|так\s+себе|ужасн|хренов|паршив|напряж|трудн|тяжел|тяжёл|устал|не\s+до\s+этого)/i.test(String(userText || ''));

  // Реплики-«как дела / как у тебя / как сам» — filler не нужен, LLM сразу ответит.
  const isSmallTalk = (userText) => /(как\s+дела|как\s+у\s+тебя|как\s+сам|как\s+сам[ао]?|как\s+ты|как\s+у\s+вас|как\s+жизнь|как\s+настроение|как\s+оно|как\s+сам[и]?|как\s+поживаешь|как\s+поживаете)/i.test(String(userText || ''));

  const playFiller = async (userText) => {
    if (closed || answeredThisTurn) return;
    const phrase = pickFiller(userText);
    try {
      const r = await lib.synthSlin(phrase, { voice: VOICE });
      if (closed || answeredThisTurn) return; // ответ уже пошёл — filler не нужен
      if (userText) dropQueuedFillers(); // не копим в очереди
      writeSlin(r.slin, true);
      logEvent({ type: 'filler', text: phrase, cached: r.cached });
    } catch (_) {}
  };

  const scheduleFiller = (userText) => {
    clearTimeout(fillerTimer);
    answeredThisTurn = false;
    fillerTimer = setTimeout(() => { playFiller(userText); }, FILLER_DELAY_MS);
  };

  const cancelFiller = () => {
    clearTimeout(fillerTimer);
    fillerTimer = null;
  };

  let greetingPlaying = false;
  let greetInProgress = null;
  let silenceTimer = null;
  let silenceChecks = 0;
  let lastUserSpeechAt = 0;
  let pitchSpoken = false; // pitch уже сказали — повторно на «привет» не отвечаем
  // Сценарий ОВ: started (приветствие+как дела) → intro (по поводу счетов) → listed (названы счета) → done
  let ovState = SCENARIO === 'ov' ? 'started' : '';
  let ovGreetingText = P.GREETING_TEXT;

  const agentSpeakingNow = () => txQueue.length > 0 || txTimer !== null || playingSince > 0;
  const clearSilenceCheck = () => { clearTimeout(silenceTimer); silenceTimer = null; };

  /** Проверка «меня слышно?» после 5 с тишины (только после приветствия). */
  const scheduleSilenceCheck = (delayMs) => {
    clearSilenceCheck();
    if (closed || turnClosed) return;
    silenceTimer = setTimeout(async () => {
      silenceTimer = null;
      if (closed || turnClosed || busy || agentSpeakingNow()) return;
      // Человек только что говорил (или шумел) — переносим проверку, а не отменяем.
      if (Date.now() - lastUserSpeechAt < SILENCE_CHECK_MS - 500) {
        scheduleSilenceCheck(SILENCE_CHECK_MS);
        return;
      }
      silenceChecks++;
      say('тишина ' + Math.round((delayMs || SILENCE_CHECK_MS) / 1000) + ' с — проверяю связь (' + silenceChecks + ')');
      logEvent({ type: 'silence_check', n: silenceChecks });
      try {
        await speakPregen(SILENCE_CHECK_TEXT);
        await waitTxDrain();
      } catch (e) { say('silence check fail:', e.message); }
      if (!closed && !turnClosed && !busy) {
        scheduleSilenceCheck(SILENCE_RETRY_MS);
      }
    }, delayMs || SILENCE_CHECK_MS);
  };

  const greet = () => {
    if (greeted || closed || greetInProgress) return greetInProgress;
    greeted = true;
    clearTimeout(greetTimer);
    // В сценарии ОВ приветствие зависит от времени суток: день/утро/вечер + «Как у вас дела?»
    ovGreetingText = SCENARIO === 'ov' ? P.greetingOv() : GREETING_TEXT;
    say('приветствие:', ovGreetingText);
    greetingPlaying = true;
    // Приветствие уже сказано — фиксируем в истории, чтобы модель не повторяла его.
    history.push({ role: 'assistant', content: ovGreetingText });
    greetInProgress = (async () => {
      try {
        await speakPregen(ovGreetingText);
        await waitTxDrain();
      } catch (e) {
        say('приветствие не сыграно:', e.message);
      } finally {
        setTimeout(() => { greetingPlaying = false; }, GREETING_END_GUARD_MS);
        // После приветствия — ждём ответа 5 с; молчит → «Добрый день! Вы меня слышите?»
        lastUserSpeechAt = 0;
        scheduleSilenceCheck(SILENCE_CHECK_MS);
      }
    })();
    return greetInProgress;
  };

  /** Синхронный «безопасный» крайний случай: если сразу после приветствия клиент молчит, ждём. */
  const safeGreet = () => greet();

  /** DNC: сказать из кэша и завершить звонок. */
  const doDnc = async () => {
    turnClosed = true;
    if (activeLlm) { try { activeLlm.abort(); } catch (_) {} activeLlm = null; }
    cancelFiller();
    clearTx();
    history.push({ role: 'assistant', content: 'Понял, снимаю номер с обзвона. Всего доброго.' });
    await speakPregen(DNC_TEXT);
    await waitTxDrain();
    logEvent({ type: 'dnc', at: Date.now() - startedAt });
    try { sock.end(); } catch (_) {}
  };

  /** DNC-детект по тексту клиента (быстрый локальный). */
  const isDnc = (text) => DNC_RE.test(text || '');

  /**
   * Генерация ответа LLM со стримом и пофразовой отдачей в TTS.
   */
  const generateReply = async (userText, tUtterEnd) => {
    busy = true;
    answeredThisTurn = false;
    // Filler уже мог быть запущен сразу после VAD (см. handleUtterance).
    // Если нет — планируем здесь, чтобы пауза не была мёртвой.
    if (!fillerTimer && !isNegativeMood(userText) && !isSmallTalk(userText)) scheduleFiller(userText);

    const myEpoch = ++epoch;

    // «Это робот?» — отвечаем сразу из прегена, без LLM (быстро и по легенде).
    if (ROBOT_RE.test(userText)) {
      cancelFiller();
      answeredThisTurn = true;
      history.push({ role: 'user', content: userText });
      const ans = 'Нет, это не робот, меня зовут Никита, компания «Асгард Сервис». Удобно сейчас говорить?';
      history.push({ role: 'assistant', content: ans });
      try { await lib.synthSlin(ROBOT_TEXT, { voice: VOICE }); } catch (_) {}
      const r = await lib.synthSlin(ans, { voice: VOICE });
      dropQueuedFillers();
      writeSlin(r.slin, false);
      logEvent({ type: 'turn', user: userText, answer: ans, source: 'pregen-robot', t_utter_end: tUtterEnd, latency: { total_ms: Date.now() - tUtterEnd } });
      busy = false;
      return;
    }

    const messages = [{ role: 'system', content: SYSTEM_PROMPT }]
      .concat(HISTORY_LIMIT > 0 ? history.slice(-HISTORY_LIMIT) : history)
      .concat([{ role: 'user', content: userText }]);

    let buffer = '';
    let fullAnswer = '';
    let firstDeltaAt = 0;
    let firstFlushAt = 0;
    let firstAudioAt = 0;
    let synthChain = Promise.resolve();
    let chunks = 0;

    const flushText = (text) => {
      const t = cleanForSpeech(text);
      if (!t) return;
      chunks++;
      if (!firstFlushAt) firstFlushAt = Date.now();
      if (!answeredThisTurn) { answeredThisTurn = true; cancelFiller(); }
      synthChain = synthChain.then(async () => {
        if (closed || turnClosed || myEpoch !== epoch) return;
        try {
          const r = await lib.synthSlin(t, { voice: VOICE });
          if (myEpoch !== epoch) return;
          if (firstAudioAt === 0) firstAudioAt = Date.now();
          if (!closed && !turnClosed) {
            dropQueuedFillers();
            if (chunks > 1) queuePause(SEGMENT_PAUSE_MS);
            writeSlin(r.slin, false);
          }
        } catch (e) {
          say('synth fail:', e.message);
        }
      });
    };

    // Нарезка стрима: первый кусок отдаём как только есть смысловая часть
    // (по .?!… или с запятой/пробела от 18 симв.), дальше — длиннее.
    const feed = (piece) => {
      if (!firstDeltaAt) firstDeltaAt = Date.now();
      buffer += piece;
      fullAnswer += piece;
      let cut;
      while ((cut = findSentenceCut(buffer)) > 0) {
        const part = buffer.slice(0, cut);
        buffer = buffer.slice(cut);
        flushText(part);
      }
    };

    const llm = lib.streamChat(messages, {
      model: LLM_MODEL,
      maxTokens: MAX_TOKENS,
      onDelta: (piece) => feed(piece),
    });
    activeLlm = llm;

    let replyText = '';
    try {
      const res = await llm.promise;
      replyText = (res && res.text) || fullAnswer;
    } catch (e) {
      if (!turnClosed && !closed) say('LLM ошибка:', e.message);
      replyText = fullAnswer;
    }
    activeLlm = null;

    if (buffer.trim() && !turnClosed && !closed) {
      flushText(buffer);
      buffer = '';
    }
    await synthChain;

    if (replyText || fullAnswer) {
      const ans = cleanForSpeech(replyText || fullAnswer);
      // Для Silero: числа/ударения нормализуются внутри synthSlin; для лога оставляем как есть.
      if (ans) {
        history.push({ role: 'user', content: userText });
        history.push({ role: 'assistant', content: ans });
        // Полная транскрипция: не обрезаем историю (LLM видит весь разговор).
        // Защита только от совсем гигантских сессий (10+ минут).
        if (history.length > 400) history.splice(0, history.length - 400);
      }
      logEvent({
        type: 'turn',
        user: userText,
        answer: ans,
        source: 'llm',
        t_utter_end: tUtterEnd,
        latency: {
          stt_ms: tSttMs,
          first_token_ms: firstDeltaAt ? firstDeltaAt - tSttAt : null,
          first_flush_ms: firstFlushAt ? firstFlushAt - tSttAt : null,
          first_audio_ms: firstAudioAt ? firstAudioAt - tUtterEnd : null,
          total_ms: Date.now() - tUtterEnd,
          chunks,
        },
      });
    }
    busy = false;
  };

  let tSttMs = 0;
  let tSttAt = 0;

  const handleUtterance = async (slin) => {
    const tUtterEnd = Date.now();
    const durMs = (slin.length / 2 / SAMPLE_RATE) * 1000;
    if (closed) return;

    // Пока не поздоровались: ждём не «тишину», а реплику собеседника,
    // которая показывает, что он на линии и слушает (алло / слушаю / да / здравствуйте).
    // Шум без распознанной речи приветствие не запускает.
    if (!greeted) {
      // Первая реплика до приветствия: распознаём, чтобы понять, это «алло/слушаю»
      // или сразу вопрос. Здороваемся только после распознавания — не накладываемся на голос.
      let preText = '';
      try {
        const r = await lib.transcribeSlin(slin);
        preText = (r.text || '').trim();
      } catch (e) {
        say('STT до приветствия:', e.message);
        return;
      }
      if (!preText) return;
      say('услышал до приветствия:', JSON.stringify(preText).slice(0, 80));
      logEvent({ type: 'pre_greet_utterance', text: preText });
      await greet();
      const cleanPre = preText.trim().replace(/[,!?.…]/g, ' ').replace(/\s+/g, ' ').trim();
      const preListen = isListenOnly(cleanPre) || HESITATION_RE.test(cleanPre);
      if (!preListen) {
        history.push({ role: 'user', content: preText });
        await generateReply(preText, tUtterEnd);
      }
      return;
    }

    // Если в этот момент агент говорит — это barge-in уже случился (очередь сброшена).
    await new Promise((r) => setImmediate(r));

    // Человек замолчал → сразу планируем короткий filler («Секунду...»),
    // не дожидаясь, пока STT+LLM успеют. Если ответ придёт раньше — отменим.
    // Исключение: если это «алло/слушаю/да» сразу после приветствия — не говорим filler,
    // чтобы не было «Секунду...» посреди сценария ОВ.
    // НЕ говорим filler до STT: без текста вопроса он всегда «случайный» и
    // звучит шаблонно. После STT подберём filler по смыслу (pickFiller).

    let text = '';
    try {
      const r = await lib.transcribeSlin(slin);
      text = r.text;
      tSttMs = r.ms;
      tSttAt = Date.now();
      say('услышал (' + r.via + ', ' + r.ms + ' мс, ' + Math.round(durMs) + ' мс речи):', JSON.stringify(text).slice(0, 160));
    } catch (e) {
      say('STT ошибка:', e.message);
      return;
    }
    if (!text || text.length < 2) return;

    logEvent({ type: 'user', text, dur_ms: Math.round(durMs), stt_ms: tSttMs });
    lastUserSpeechAt = Date.now();
    silenceChecks = 0;
    clearSilenceCheck();

    // «Алло / слушаю / да / здравствуйте» после приветствия — сразу pitch из кэша (один раз).
    const cleanText = text.trim().replace(/[,!?.]/g, ' ').replace(/\s+/g, ' ').trim();

    // «Добрый день / добрый вечер / здравствуйте» в ответ на приветствие —
    // это не «слушаю», а ответное приветствие. Не молчим: здороваемся и идём к делу.
    if (SCENARIO === 'ov' && suppressListenAfterGreet &&
      /^(добр(ый|ое)\s+(день|вечер|утро)|здравствуйте|привет|доброго\s+(дня|вечера|утра)|хай|приветствую)[\s!.,]*$/i.test(cleanText)) {
      suppressListenAfterGreet = false;
      cancelFiller();
      answeredThisTurn = true;
      say('ответное приветствие — переходим к делу');
      await generateReply('Здравствуйте!', tUtterEnd);
      scheduleSilenceCheck(SILENCE_CHECK_MS);
      return;
    }

    // Теперь, когда вопрос распознан, планируем filler ПО СМЫСЛУ (если ответ
    // не успеет за FILLER_DELAY_MS). Для мгновенных прегенных шагов ОВ — не нужен.
    if (!answeredThisTurn && !isNegativeMood(text) && !isSmallTalk(text)) scheduleFiller(text);

    // Автоответчик / голосовая почта: не отвечаем как живому человеку.
    // Коротко оставляем сообщение по счетам и завершаем — без диалога.
    if (VOICEMAIL_RE.test(text) && SCENARIO === 'ov' && !voicemailHandled) {
      voicemailHandled = true;
      cancelFiller();
      answeredThisTurn = true;
      say('автоответчик / голосовая почта — оставляю сообщение');
      logEvent({ type: 'voicemail', text: text.slice(0, 160) });
      const msg = 'Олег Викторович, это Никита из «Асгард Сервис». В CRM два срочных счёта требуют согласования — ДНС Ритейл и Интер. Зайдите, пожалуйста, в CRM, когда будет возможность, и согласуйте. ';
      try { await speakPregen(msg.trim()); await waitTxDrain(); } catch (_) {}
      logEvent({ type: 'turn', user: text, answer: msg.trim(), source: 'voicemail' });
      try { sock.end(); } catch (_) {}
      return;
    }

    // Односложная заминка («ну», «эм», «так») — не реплика, ждём продолжения.
    if (HESITATION_RE.test(cleanText)) {
      cancelFiller();
      answeredThisTurn = true;
      say('заминка:', JSON.stringify(text).slice(0, 40), '— жду продолжения');
      scheduleSilenceCheck(SILENCE_CHECK_MS);
      return;
    }

    // ── Сценарий ОВ: не робот-машина шагов, а ЖИВОЙ диалог ────────────────
    // «Алло / слушаю / да / слышу» — только проверка связи, не отвечаем.
    // Любая содержательная реплика ОВ идёт в LLM (с историей и данными счетов),
    // чтобы он слышал вопрос и отвечал именно на него.
    if (SCENARIO === 'ov') {
      if (suppressListenAfterGreet || isListenOnly(cleanText)) {
        suppressListenAfterGreet = false;
        cancelFiller();
        answeredThisTurn = true;
        say('сигнал «слушаю» — жду содержательного ответа');
        scheduleSilenceCheck(SILENCE_CHECK_MS);
        return;
      }
    }

    if (SCENARIO !== 'ov' && !pitchSpoken && GREET_SIGNAL_RE.test(cleanText)) {
      pitchSpoken = true;
      const ans = P.PITCH_TEXT;
      history.push({ role: 'user', content: text });
      history.push({ role: 'assistant', content: ans });
      cancelFiller();
      answeredThisTurn = true;
      await speakPregen(ans);
      logEvent({ type: 'turn', user: text, answer: ans, source: 'pregen-pitch', latency: { total_ms: Date.now() - tUtterEnd } });
      scheduleSilenceCheck(SILENCE_CHECK_MS);
      return;
    }

    if (isDnc(text)) { await doDnc(); return; }

    // Быстрые прегенные ветки сценария ОВ (согласование счетов).
    if (SCENARIO === 'ov') {
      // Ответ на презентацию: «как вам такое общение?» → коротко + прощание.
      if (ovState === 'presentation') {
        const wantsMore = /(поподробн|подробн|расскажи|расскажите|а\s+что\s+именно|что\s+именно|как\s+это\s+работает|как\s+ты\s+это|что\s+ещё\s+умеешь|что\s+еще\s+умеешь|кого\s+ещё|кого\s+еще|а\s+как\s+же|интересно\s+расскаж|а\s+что\s+за\s+обзвон|откуда\s+возьм|как\s+ты\s+будешь|а\s+как\s+ты|а\s+откуда|а\s+почему|а\s+зачем)/i.test(text) || /\?\s*$/.test(text.trim());
        if (wantsMore) {
          // Остаёмся в режиме презентации: отвечаем по возможностям (LLM) и ждём оценку.
          answeredThisTurn = false;
        } else {
        ovState = 'done';
        const positive = /(нрав|класс|круто|хорош|отлично|супер|да|согласен|норм|удобн|прикольн|интересн|впечатл|здорово|понравил|давай|работай|пользуйся|работает)/i.test(text);
        const negative = /(не\s+нрав|не\s+удобн|не\s+очень|не\s+надо|не\s+нужно|не\s+работает|плохо|ужасно)/i.test(text);
        const farewell = P.isEvening() ? P.OV_FAREWELL_EVENING : P.OV_FAREWELL_DAY;
        const ansText = (positive && !negative)
          ? 'Отлично! Тогда буду звонить по таким вопросам. ' + farewell
          : 'Понял, спасибо. ' + (P.isEvening() ? 'Хорошего вечера!' : 'Хорошего дня!');
        history.push({ role: 'user', content: text });
        history.push({ role: 'assistant', content: ansText });
        cancelFiller();
        answeredThisTurn = true;
        say('ОВ: ответ на презентацию → прощание');
        try { await speakPregen(ansText); } catch (_) {}
        logEvent({ type: 'turn', user: text, answer: ansText, source: 'ov-farewell', latency: { total_ms: Date.now() - tUtterEnd } });
        await waitTxDrain();
        try { sock.end(); } catch (_) {}
        return;
        }
      }
      const evening = P.isEvening();
      // Сначала — комбинированный случай: «первый согласуй, второй отзови».
      const firstYes = P.OV_INTENTS.find((i) => i.id === 'ov-first-yes');
      const secondNo = P.OV_INTENTS.find((i) => i.id === 'ov-second-no');
      if (firstYes && secondNo && firstYes.re.test(text) && secondNo.re.test(text)) {
        const ansText = firstYes.text + ' ' + secondNo.text;
        history.push({ role: 'user', content: text });
        history.push({ role: 'assistant', content: ansText });
        cancelFiller();
        answeredThisTurn = true;
        say('ов-преген: first-yes + second-no');
        try { await speakPregen(ansText); } catch (_) {}
        logEvent({ type: 'turn', user: text, answer: ansText, source: 'pregen-ov-mixed', latency: { total_ms: Date.now() - tUtterEnd } });
        await waitTxDrain();
        ovState = 'presentation';
        const pres = P.OV_PRESENTATION;
        history.push({ role: 'assistant', content: pres });
        say('ОВ: презентация возможностей');
        try { await speakPregen(pres); await waitTxDrain(); } catch (_) {}
        logEvent({ type: 'turn', user: '', answer: pres, source: 'ov-presentation' });
        scheduleSilenceCheck(SILENCE_CHECK_MS);
        return;
      }
      // Если ОВ спрашивает «что делать / как это сделать / куда нажать» — это НЕ финальное
      // согласие, а вопрос по процессу. Отдаём LLM, чтобы она объяснила и переспросила.
      const isHowToQ = /(что\s+(делать|нужно|надо|дальше)|как\s+(это|мне|сделать|подтвердить|согласовать)|куда\s+(нажать|зайти|идти)|где\s+(отметить|нажать|согласовать))/i.test(text);
      const ovPregenAllowed = !isHowToQ;
      for (const it of ovPregenAllowed ? P.OV_INTENTS : []) {
        if (it.re.test(text)) {
          const ansText = it.text;
          history.push({ role: 'user', content: text });
          history.push({ role: 'assistant', content: ansText });
          cancelFiller();
          answeredThisTurn = true;
          say('ов-преген:', it.id);
          try { await speakPregen(ansText); } catch (_) {}
          logEvent({ type: 'turn', user: text, answer: ansText, source: 'pregen-' + it.id, latency: { total_ms: Date.now() - tUtterEnd } });
          if (it.id === 'ov-self' || it.id === 'ov-both' || it.id === 'ov-urgent-only' || it.id === 'ov-agree') {
            // После подтверждения — мини-презентация перед прощанием.
            // Если ОВ перебил подтверждение — не навязываем презентацию.
            await waitTxDrain();
            if (closed || turnClosed || Date.now() - lastUserSpeechAt < 900) {
              scheduleSilenceCheck(SILENCE_CHECK_MS);
              return;
            }
            ovState = 'presentation';
            const pres = P.OV_PRESENTATION;
            history.push({ role: 'assistant', content: pres });
            say('ОВ: презентация возможностей');
            try { await speakPregen(pres); await waitTxDrain(); } catch (_) {}
            logEvent({ type: 'turn', user: '', answer: pres, source: 'ov-presentation' });
            scheduleSilenceCheck(SILENCE_CHECK_MS);
          }
          return;
        }
      }
    }

    // Продажные прегенные ветки только в сценарии 'sale'.
    if (SCENARIO !== 'ov') {
      // «У нас нет труб/систем» — НЕ бросаем трубку: уточняем (котельная/теплообменники)
      if (NO_SYSTEMS_RE.test(text)) {
        history.push({ role: 'user', content: text });
        const ans = P.PREGEN_INTENTS.find((i) => i.id === 'no-systems').text;
        history.push({ role: 'assistant', content: ans });
        cancelFiller();
        answeredThisTurn = true;
        say('ветка: нет систем');
        try { await speakPregen(ans); } catch (_) {}
        logEvent({ type: 'turn', user: text, answer: ans, source: 'pregen-no-systems', latency: { total_ms: Date.now() - tUtterEnd } });
        scheduleSilenceCheck(SILENCE_CHECK_MS);
        return;
      }

      // Типовое возражение — мгновенный прегенный ответ без LLM/TTS.
      for (const it of PREGEN_INTENTS) {
        if (it.re.test(text)) {
          history.push({ role: 'user', content: text });
          history.push({ role: 'assistant', content: it.text });
          cancelFiller();
          answeredThisTurn = true;
          say('преген-интент:', it.id);
          try { await speakPregen(it.text); } catch (_) {}
          logEvent({ type: 'turn', user: text, answer: it.text, source: 'pregen-' + it.id, latency: { total_ms: Date.now() - tUtterEnd } });
          return;
        }
      }
    }

    if (HUMAN_RE.test(text)) {
      history.push({ role: 'user', content: text });
      const ans = 'Хорошо, передам ваш запрос менеджеру, он перезвонит и всё уточнит. Всего доброго!';
      history.push({ role: 'assistant', content: ans });
      cancelFiller();
      try { await speakPregen(ans); } catch (_) {}
      await waitTxDrain();
      logEvent({ type: 'turn', user: text, answer: ans, source: 'pregen-human' });
      try { sock.end(); } catch (_) {}
      return;
    }

    // Финальное решение ОВ, пришедшее не по короткому прегену (например, «согласуем этот,
    // а тот не будем») — после ответа LLM всё равно показываем презентацию.
    const isHowTo = /(что\s+(делать|нужно|надо|дальше)|как\s+(это|мне|сделать|подтвердить|согласовать)|куда\s+(нажать|зайти|идти)|где\s+(отметить|нажать|согласовать))/i.test(text);
    const lastAssistantBefore = [...history].reverse().find((m) => m.role === 'assistant');
    const lastAssistantWasPresentation = !!(lastAssistantBefore && /как вам такое общение/i.test(lastAssistantBefore.content || ''));
    let finalDecision = SCENARIO === 'ov' && ovState !== 'presentation' && ovState !== 'done' && !isHowTo && !lastAssistantWasPresentation &&
      /(соглас(уй|уем|овать|овали|овано|уйте|ован\w*)|перед(ай|аю|аём|аем)|в бухгалтер|отзов|отзыва|не\s+согласов|не\s+будем\s+согласов|сам\s+зайд|сам\s+отмеч|отмен)/i.test(text);
    say('ОВ: финал?', finalDecision, JSON.stringify(text).slice(0, 60));
    await generateReply(text, tUtterEnd);
    // Если STT не распознал «согласен», но ОВ явно согласился, а ответ LLM —
    // уже подтверждение «передаю в бухгалтерию» (не предложение «давайте согласуем»),
    // это финальное решение: показываем презентацию.
    if (!finalDecision && SCENARIO === 'ov' && ovState !== 'presentation' && ovState !== 'done' && !lastAssistantWasPresentation) {
      const lastA = [...history].reverse().find((m) => m.role === 'assistant');
      const aText = (lastA && lastA.content) || '';
      const userAgreed = /^(да+|ага|угу|ок|окей|хорошо|ладно|давай|согласен|согласна|согласован[оа]?|весом[оа]?|подтверждаю|передавай|согласуем|согласуй)[\s!.,?]*$/i.test(text.trim());
      if (userAgreed && /(передаю\s+(все\s+|срочные\s+|этот\s+|счёт|счет|два\s+|оба\s+|их\s+)?.*в\s+бухгалтер|отзываю\s+сч[её]т)/i.test(aText)) {
        finalDecision = true;
        say('ОВ: финал по ответу LLM');
      }
    }
    if (finalDecision && !turnClosed && !closed) {
      // Защита от дубля: если LLM сам произнёс презентацию — не повторяем.
      const lastAssistant = [...history].reverse().find((m) => m.role === 'assistant');
      const saidPres = lastAssistant && /как вам такое общение/i.test(lastAssistant.content || '');
      if (saidPres) {
        ovState = 'presentation';
        scheduleSilenceCheck(SILENCE_CHECK_MS);
        return;
      }
      await waitTxDrain();
      if (closed || turnClosed || Date.now() - lastUserSpeechAt < 900) {
        scheduleSilenceCheck(SILENCE_CHECK_MS);
        return;
      }
      ovState = 'presentation';
      const pres = P.OV_PRESENTATION;
      history.push({ role: 'assistant', content: pres });
      say('ОВ: презентация возможностей (после LLM-финала)');
      try { await speakPregen(pres); await waitTxDrain(); } catch (_) {}
      logEvent({ type: 'turn', user: '', answer: pres, source: 'ov-presentation' });
      scheduleSilenceCheck(SILENCE_CHECK_MS);
      return;
    }
    scheduleSilenceCheck(SILENCE_CHECK_MS);
  };

  sock.on('data', (buf) => {
    if (closed) return;
    pending = Buffer.concat([pending, buf]);
    while (pending.length >= 3) {
      const kind = pending[0];
      const len = (pending[1] << 8) | pending[2];
      if (pending.length < 3 + len) break;
      const payload = pending.subarray(3, 3 + len);
      pending = pending.subarray(3 + len);

      if (kind === AS_KIND_UUID) { uuid = payload.toString('hex').slice(0, 12); say('сессия', sid, uuid); logEvent({ type: 'start', uuid }); lastRxAt = Date.now(); continue; }
      if (kind === AS_KIND_ERROR) { say('ошибка канала'); closed = true; try { sock.end(); } catch (_) {} return; }
      if (kind === AS_KIND_SILENCE || kind === AS_KIND_DTMF) continue;
      if (kind !== AS_KIND_AUDIO) continue;
      lastRxAt = Date.now();

      // Первое подключение: ждём голос человека (алло) или таймаут, затем приветствие.
      if (!greeted) {
        if (!greetTimer) greetTimer = setTimeout(() => { if (!greeted && !closed) greet(); }, GREET_WAIT_MS);
      }

      // RMS текущего кадра
      let sum = 0;
      const n = Math.floor(payload.length / 2);
      for (let i = 0; i < n; i++) {
        const v = payload.readInt16LE(i * 2);
        sum += v * v;
      }
      const rms = Math.sqrt(sum / Math.max(1, n));
      const loud = rms > VAD_RMS;

      // Приветствие стартует после распознанной реплики «алло/слушаю/да» (в handleUtterance),
      // чтобы не накладываться на голос человека. Здесь — только таймер-страховка выше.

      // Barge-in: если агент говорит (есть очередь/играет) и человек уверенно перебивает.
      // Телефонное эхо собственного голоса не должно считаться перебиванием:
      // порог BARGE_RMS выше VAD и нужен длительный перебив (BARGE_TICKS).
      // Приветствие и его хвост (GREETING_END_GUARD_MS) тоже не считаем barge-in.
      const agentSpeaking = txQueue.length > 0 || txTimer !== null || playingSince > 0;
      const playAge = playingSince ? (Date.now() - playingSince) : 0;
      const canBarge = agentSpeaking && !greetingPlaying && playAge >= BARGE_GRACE_MS;
      if (loud) lastUserSpeechAt = Date.now();
      if (loud && agentSpeaking) {
        if (rms > BARGE_RMS && canBarge) {
          bargeTicks++;
          if (bargeTicks >= BARGE_TICKS) {
            bargeTicks = 0;
            say('barge-in: перебили (' + Math.round(rms) + '), сбрасываю воспроизведение');
            epoch++;
            if (activeLlm) { try { activeLlm.abort(); } catch (_) {} activeLlm = null; }
            cancelFiller();
            // При barge-in НЕ обрываем резко: останавливаем отправку новых фраз,
            // но даём текущей очереди доиграть ещё ~180 мс (9 кадров), чтобы фраза
            // не «обрывалась» посреди слова. Дальше — мягкий спад.
            const keepFrames = Math.min(txQueue.length, 9);
            if (keepFrames > 0) {
              const kept = txQueue.slice(0, keepFrames).map((x) => x.chunk || x);
              txQueue = [];
              fadeFrames = kept.map((buf, i) => {
                const gain = Math.max(0.15, 1 - (i + 1) / (keepFrames + 2));
                const out = Buffer.alloc(buf.length);
                for (let off = 0; off + 1 < buf.length; off += 2) out.writeInt16LE(Math.round(buf.readInt16LE(off) * gain), off);
                return out;
              });
              if (txTimer) { clearTimeout(txTimer); txTimer = null; }
              txTimer = setTimeout(pumpTx, 20);
            } else {
              softStopTx();
            }
            speech = [];
            voiced = false;
            silenceMs = 0;
            busy = false;
            logEvent({ type: 'barge_in', rms: Math.round(rms) });
          }
        } else {
          bargeTicks = 0;
        }
      } else if (!loud) {
        bargeTicks = 0;
      }

      // Пока агент говорит (и не было barge-in) — не собираем эхо в реплику клиента.
      const collecting = !agentSpeaking || speech.length > 0;

      // VAD-сбор реплики
      if (loud && collecting) {
        voiced = true;
        silenceMs = 0;
        speech.push(Buffer.from(payload));
      } else if (voiced) {
        silenceMs += (payload.length / 2 / SAMPLE_RATE) * 1000;
        speech.push(Buffer.from(payload)); // хвост тишины для STT
        if (silenceMs >= VAD_SILENCE_MS) {
          const audio = Buffer.concat(speech);
          const durMs = (audio.length / 2 / SAMPLE_RATE) * 1000;
          speech = []; voiced = false; silenceMs = 0;
          if (durMs >= MIN_SPEECH_MS) {
            handleUtterance(audio).catch((e) => say('utter fail:', e.message));
          }
        }
      } else if (speech.length) {
        speech = [];
      }

      // max utterance safeguard
      if (voiced && speech.reduce((a, b) => a + b.length, 0) > (MAX_UTTER_MS / 1000) * SAMPLE_RATE * 2) {
        const audio = Buffer.concat(speech);
        speech = []; voiced = false; silenceMs = 0;
        if (greeted) handleUtterance(audio).catch(() => {});
      }
    }
  });

  sock.on('close', () => {
    closed = true;
    clearInterval(rxWatchdog);
    clearTx();
    cancelFiller();
    clearSilenceCheck();
    clearTimeout(greetTimer);
    if (activeLlm) { try { activeLlm.abort(); } catch (_) {} activeLlm = null; }
    say('сессия', sid, 'закрыта, длительность', ((Date.now() - startedAt) / 1000).toFixed(1), 'с');
    logEvent({ type: 'end', duration_ms: Date.now() - startedAt, turns: history.filter((h) => h.role === 'assistant').length });
  });
  sock.on('error', (e) => { closed = true; say('сокет:', e.message); });
}

/**
 * Длина до границы предложения (для TTS). Не режем внутри предложения и не
 * отдаём по одной короткой фразе — иначе первая звучит «скороговоркой», а
 * следующая медленнее (у Яндекса просодия конца предложения разная).
 * Режем, когда накопилось ≥2 предложения или очень длинный текст.
 */
function findSentenceCut(buf) {
  if (!buf) return 0;
  const re = /[.!?…](?=\s|$)/g;
  let m, count = 0, lastEnd = -1;
  while ((m = re.exec(buf)) !== null) {
    count++;
    lastEnd = m.index + 1;
    // Два законченных предложения подряд — отдаём их вместе одним блоком.
    if (count >= 2) return lastEnd;
  }
  // Одно очень длинное предложение (редко) — режем по последнему пробелу.
  if (buf.length >= 200) {
    const sp = buf.lastIndexOf(' ', 180);
    if (sp > 80) return sp + 1;
  }
  return 0;
}

// Один активный звонок за раз: если пришло новое подключение от Asterisk, а старое
// ещё не закрыто (зависший канал/автоответчик), старое принудительно закрываем.
let activeSock = null;
const server = net.createServer((sock) => {
  say('подключение от Asterisk');
  if (activeSock && !activeSock.destroyed) {
    say('закрываю предыдущую сессию (новый звонок)');
    try { activeSock.destroy(); } catch (_) {}
  }
  activeSock = sock;
  sock.on('close', () => { if (activeSock === sock) activeSock = null; });
  newSession(sock);
});

server.listen(PORT, '127.0.0.1', () => {
  say('Никита слушает 127.0.0.1:' + PORT, '| TTS: yandex livetts', lib.YANDEX_VOICE + '/' + lib.YANDEX_ROLE, '| speed:', lib.YANDEX_SPEED, '| LLM:', LLM_MODEL, '| STT:', lib.STT_MODEL, '| cache:', lib.CACHE_DIR);
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
