'use strict';
/**
 * Олав-секретарь: голосовой цикл на входящем/исходящем звонке.
 *
 * Схема (вариант «Silero + GPT-Live», выбран пользователем 16.12.2026):
 *   Asterisk AudioSocket (8 кГц slin) → VAD → STT (Whisper, ru)
 *   → мозг Мимира (инструменты CRM, read-only для голоса)
 *   → TTS (Silero по умолчанию, ElevenLabs/OpenAI опционально)
 *   → 8 кГц slin обратно в канал.
 *
 * Почему так, а не аудио-в-аудио через GPT-Live: на 8 кГц телефонного
 * канала распознавание и синтез у GPT-Live заметно проседают, а русские
 * ударения ломаются. Silero ставит ударения по словарю, Whisper хорошо
 * слышит телефонную речь. Цена — задержка ~1.5–2.5 с.
 *
 * Протокол AudioSocket: 3-байтный заголовок [kind][len_hi][len_lo].
 *   kind 0x00 — UUID (16 байт), 0x01 — 8 кГц slin, 0x02 — DTMF,
 *   0x03 — ошибка, 0x04 — тишина (heartbeat).
 *
 * Запуск: node tools/olav-secretary.js --port 9092
 * Переменные: PLUSVIBE_API_KEY (STT), SILERO_URL, OLAV_VOICE_ID,
 *             DB_PASSWORD (для мозга), OLAV_GREETING (файл приветствия).
 */
const net = require('net');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const PORT = Number(process.env.OLAV_PORT || 9092);
const SILERO_URL = process.env.SILERO_URL || 'http://127.0.0.1:5500';
// Голос Silero: aidar — низкий мужской, ближе к «мудрецу» Олаву.
const SILERO_SPEAKER = process.env.OLAV_SILERO_SPEAKER || 'aidar';
const SILERO_SPEED = process.env.OLAV_SILERO_SPEED || '0.9';
const STT_MODEL = process.env.OLAV_STT_MODEL || 'whisper-1';
const TTS_ENGINE = process.env.OLAV_TTS_ENGINE || 'silero'; // silero | openai | elevenlabs
const GREETING_WAV = process.env.OLAV_GREETING || '/tmp/olav-intro.wav';
const SAMPLE_RATE = 8000;
// VAD: RMS выше порога = речь; тишина 700 мс = конец реплики.
const VAD_RMS = Number(process.env.OLAV_VAD_RMS || 700);
const VAD_SILENCE_MS = Number(process.env.OLAV_VAD_SILENCE_MS || 700);
const MIN_SPEECH_MS = 400;
const MAX_UTTER_MS = 20000;

const apiKey = process.env.PLUSVIBE_API_KEY || '';

const say = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── HTTP helpers ───────────────────────────────────────────────────────────
function httpGet(url) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https') ? https : http;
    const req = lib.get(url, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
  });
}

function httpPostJson(url, body, headers) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (res.statusCode >= 300) return reject(new Error('HTTP ' + res.statusCode + ': ' + raw.toString('utf8').slice(0, 200)));
        resolve(raw);
      });
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/** multipart для /v1/audio/transcriptions */
function httpPostMultipart(url, fields, fileField, fileName, fileBuf, headers) {
  return new Promise((resolve, reject) => {
    const boundary = '----olav' + Date.now().toString(16);
    const parts = [];
    for (const [k, v] of Object.entries(fields)) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    }
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\nContent-Type: audio/wav\r\n\r\n`));
    parts.push(fileBuf);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
    const data = Buffer.concat(parts);
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'multipart/form-data; boundary=' + boundary,
        'Content-Length': data.length,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        if (res.statusCode >= 300) return reject(new Error('STT HTTP ' + res.statusCode + ': ' + raw.toString('utf8').slice(0, 200)));
        resolve(raw);
      });
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

// ── STT ────────────────────────────────────────────────────────────────────
/** slin 8k mono → 16-bit WAV */
function slinToWav(slin) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + slin.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(SAMPLE_RATE, 24);
  h.writeUInt32LE(SAMPLE_RATE * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(slin.length, 40);
  return Buffer.concat([h, slin]);
}

async function transcribe(slin) {
  if (!apiKey) throw new Error('нет PLUSVIBE_API_KEY');
  const wav = slinToWav(slin);
  const raw = await httpPostMultipart(
    'https://plusvibeapi.ru/v1/audio/transcriptions',
    { model: STT_MODEL, language: 'ru' },
    'file', 'utter.wav', wav,
    { Authorization: 'Bearer ' + apiKey },
  );
  try { return String(JSON.parse(raw.toString('utf8')).text || '').trim(); }
  catch (_) { return ''; }
}

// ── TTS ────────────────────────────────────────────────────────────────────
/** Silero отдаёт WAV 21600 Гц 16 бит — приводим к 8 кГц slin для Asterisk. */
function wavToSlin8k(wavBuf) {
  const tmpIn = path.join('/tmp', 'olav-tts-' + process.pid + '.wav');
  const tmpOut = path.join('/tmp', 'olav-tts-' + process.pid + '.sln');
  fs.writeFileSync(tmpIn, wavBuf);
  const r = spawnSync('ffmpeg', [
    '-y', '-loglevel', 'error', '-i', tmpIn,
    '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', tmpOut,
  ], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ffmpeg: ' + (r.stderr || '').slice(0, 200));
  const out = fs.readFileSync(tmpOut);
  try { fs.unlinkSync(tmpIn); fs.unlinkSync(tmpOut); } catch (_) {}
  return out;
}

async function synth(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (TTS_ENGINE === 'silero') {
    const url = `${SILERO_URL}/tts?text=${encodeURIComponent(t)}&speaker=${encodeURIComponent(SILERO_SPEAKER)}&speed=${encodeURIComponent(SILERO_SPEED)}`;
    return wavToSlin8k(await httpGet(url));
  }
  // Запасные движки — через PlusVibe, но голос надо подбирать под модель:
  // qwen3-tts НЕ понимает OpenAI-голоса и подставляет женский дефолт.
  const model = TTS_ENGINE === 'elevenlabs' ? 'elevenlabs-v3-tts' : 'gpt-4o-mini-tts';
  const voice = TTS_ENGINE === 'elevenlabs' ? 'alloy' : 'onyx';
  const mp3 = await httpPostJson('https://plusvibeapi.ru/v1/audio/speech', {
    model, input: t, voice, response_format: 'mp3',
  }, { Authorization: 'Bearer ' + apiKey });
  const tmp = path.join('/tmp', 'olav-tts-' + process.pid + '.mp3');
  const out = path.join('/tmp', 'olav-tts-' + process.pid + '.sln');
  fs.writeFileSync(tmp, mp3);
  const r = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', tmp, '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', out], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('ffmpeg: ' + (r.stderr || '').slice(0, 200));
  const buf = fs.readFileSync(out);
  try { fs.unlinkSync(tmp); fs.unlinkSync(out); } catch (_) {}
  return buf;
}

// ── Мозг ───────────────────────────────────────────────────────────────────
// ВАЖНО: путь через require относительный к ЭТОМУ файлу, а он лежит в
// /root/probe/tools — там нет src/. Поэтому грузим от корня приложения
// (процесс запускается из /var/www/asgard-crm).
let brain = null;
function appRequire(rel) {
  const root = process.env.ASGARD_ROOT || '/var/www/asgard-crm';
  return require(path.join(root, rel));
}
function getBrain() {
  if (brain !== null) return brain;
  try {
    process.env.DB_PASSWORD = process.env.DB_PASSWORD || process.env.PGPASSWORD || '';
    brain = appRequire('src/services/mimir-brain');
  } catch (e) {
    say('мозг недоступен:', e.message);
    brain = false;
  }
  return brain;
}

async function answerQuestion(text) {
  const b = getBrain();
  if (!b) return 'Мимир сейчас недоступен. Передам руководителю проектов, он свяжется.';
  try {
    // В проекте нет src/db.js — пул живёт в src/services/db (сам объект имеет query()).
    const db = appRequire('src/services/db');
    const res = await b.runVoiceTurn({
      db,
      user: { id: 1, role: 'DIRECTOR_GEN' },
      conversationId: null,
      log: console,
      question: text,
      speaker: { name: 'Звонящий', roleTitle: 'клиент' },
    });
    return (res && res.answer) || 'Не нашёл по этому запросу.';
  } catch (e) {
    say('мозг упал:', e.message);
    return 'Не смог достать данные. Передам руководителю проектов.';
  }
}

// ── AudioSocket ────────────────────────────────────────────────────────────
/**
 * Типы сообщений Asterisk AudioSocket (res_audiosocket.c).
 * ВАЖНО: аудио здесь 0x10, а не 0x01 — на 0x01 Asterisk пишет
 * «Received non-audio AudioSocket message» и выбрасывает кадр.
 * Именно из-за этого в трубке была тишина (16.12.2026).
 */
const AS_KIND_UUID = 0x00;
const AS_KIND_AUDIO = 0x10;
const AS_KIND_ERROR = 0xff;
const AS_KIND_DTMF = 0x03;
const AS_KIND_SILENCE = 0x04;

function attachSession(sock) {
  let uuid = '';
  let pending = Buffer.alloc(0);
  let speech = [];
  let speechBytes = 0;
  let voiced = false;
  let silenceMs = 0;
  let speaking = false; // Олав говорит — не слушаем себя
  let closed = false;
  let greetingPlayed = false;

  // ── Отдача аудио с реальным темпом ──────────────────────────────────────
  // AudioSocket ждёт НЕПРЕРЫВНЫЙ поток кадров по 20 мс. Если записать весь
  // файл (190 КБ) одним write, TCP-буфер переполняется, сокет рвётся по
  // EPIPE, и Asterisk пишет «Failed to receive frame» (16.12.2026).
  // Поэтому — очередь и таймер: один кадр каждые 20 мс, как живая речь.
  let txQueue = [];
  let txTimer = null;

  const pumpTx = () => {
    txTimer = null;
    if (closed) { txQueue = []; return; }
    const chunk = txQueue.shift();
    if (!chunk) return;
    const hdr = Buffer.from([AS_KIND_AUDIO, (chunk.length >> 8) & 0xff, chunk.length & 0xff]);
    try { sock.write(Buffer.concat([hdr, chunk])); } catch (_) { closed = true; txQueue = []; return; }
    if (txQueue.length) txTimer = setTimeout(pumpTx, 20);
  };

  const writeAudio = (slin) => {
    if (closed || !slin || !slin.length) return;
    for (let off = 0; off < slin.length; off += 320) {
      txQueue.push(slin.subarray(off, Math.min(off + 320, slin.length)));
    }
    if (!txTimer) txTimer = setTimeout(pumpTx, 20);
  };

  /** Дождаться, пока очередь реально проиграется (для приветствия). */
  const waitTxDrain = () => new Promise((resolve) => {
    const tick = () => {
      if (closed || (!txQueue.length && !txTimer)) return resolve();
      setTimeout(tick, 100);
    };
    tick();
  });

  const playGreeting = async () => {
    if (greetingPlayed || closed) return;
    greetingPlayed = true;
    speaking = true;
    try {
      const wav = fs.readFileSync(GREETING_WAV);
      const at = wav.indexOf('data');
      const slin = wav.subarray(at + 8);
      say('играю приветствие,', (slin.length / 16000).toFixed(1), 'с');
      writeAudio(slin);
      await waitTxDrain();
      say('приветствие доиграно');
    } catch (e) {
      say('приветствие не прочитано:', e.message);
    }
    speaking = false;
  };

  const handleUtterance = async (slin) => {
    speaking = true;
    try {
      const t0 = Date.now();
      const text = await transcribe(slin);
      say('услышал:', JSON.stringify(text).slice(0, 160));
      if (!text || text.length < 2) { speaking = false; return; }
      const t1 = Date.now();
      const reply = await answerQuestion(text);
      say('ответ мозга (' + (Date.now() - t1) + ' мс):', reply.slice(0, 120));
      const pcm = await synth(reply);
      say('синтез (' + (Date.now() - t1) + ' мс), стт ' + (t1 - t0) + ' мс');
      if (pcm) writeAudio(pcm);
    } catch (e) {
      say('цикл упал:', e.message);
    }
    speaking = false;
  };

  sock.on('data', (buf) => {
    pending = Buffer.concat([pending, buf]);
    while (pending.length >= 3) {
      const kind = pending[0];
      const len = (pending[1] << 8) | pending[2];
      if (pending.length < 3 + len) break;
      const payload = pending.subarray(3, 3 + len);
      pending = pending.subarray(3 + len);

      if (kind === AS_KIND_UUID) { uuid = payload.toString('hex').slice(0, 12); say('сессия', uuid); continue; }
      if (kind === AS_KIND_ERROR) { say('ошибка канала'); closed = true; try { sock.end(); } catch (_) {} return; }
      if (kind === AS_KIND_SILENCE) continue;
      if (kind === AS_KIND_DTMF) continue;
      if (kind !== AS_KIND_AUDIO) continue;

      if (!greetingPlayed) playGreeting();

      // VAD по 16-битным сэмплам
      let sum = 0;
      const n = Math.floor(payload.length / 2);
      for (let i = 0; i < n; i++) {
        const v = payload.readInt16LE(i * 2);
        sum += v * v;
      }
      const rms = Math.sqrt(sum / Math.max(1, n));
      const audible = rms > VAD_RMS && !speaking;

      if (audible) {
        voiced = true;
        silenceMs = 0;
        speech.push(Buffer.from(payload));
        speechBytes += payload.length;
      } else if (voiced) {
        silenceMs += (payload.length / 2 / SAMPLE_RATE) * 1000;
        speech.push(Buffer.from(payload)); // хвост тишины — нужен STT
        speechBytes += payload.length;
        if (silenceMs >= VAD_SILENCE_MS) {
          const audio = Buffer.concat(speech);
          const durMs = (audio.length / 2 / SAMPLE_RATE) * 1000;
          speech = []; speechBytes = 0; voiced = false; silenceMs = 0;
          if (durMs >= MIN_SPEECH_MS) handleUtterance(audio).catch(() => {});
        }
      }
      if (speechBytes > (MAX_UTTER_MS / 1000) * SAMPLE_RATE * 2) {
        speech = []; speechBytes = 0; voiced = false; silenceMs = 0;
      }
    }
  });

  sock.on('close', () => {
    closed = true;
    txQueue = [];
    if (txTimer) { clearTimeout(txTimer); txTimer = null; }
    say('сессия', uuid, 'закрыта');
  });
  sock.on('error', (e) => { closed = true; say('сокет:', e.message); });
}

const server = net.createServer((sock) => {
  say('подключение от Asterisk');
  attachSession(sock);
});

server.listen(PORT, '127.0.0.1', () => {
  say('Олав-секретарь слушает 127.0.0.1:' + PORT, '| TTS:', TTS_ENGINE, '| голос:', SILERO_SPEAKER);
});

process.on('SIGTERM', () => { server.close(() => process.exit(0)); });
process.on('SIGINT', () => { server.close(() => process.exit(0)); });
