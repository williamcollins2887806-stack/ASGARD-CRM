'use strict';
/**
 * Олеся — общая библиотека: ключи, TTS через RouterAI (Eleven), кэш slin 8k,
 * STT, ресемплинг ffmpeg, загрузка .env и ai_config из БД.
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');
const { spawnSync, execSync } = require('child_process');

const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..');
const CACHE_DIR = process.env.OLESYA_CACHE_DIR || path.join(ROOT, 'tmp', 'olesya-cache');

function loadEnvFile() {
  try {
    const raw = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!m) continue;
      if (!process.env[m[1]]) process.env[m[1]] = m[2].replace(/^"|"$/g, '').trim();
    }
  } catch (_) {}
}
loadEnvFile();

function sqlEsc(s) {
  return String(s || '').replace(/'/g, "''");
}

/** Ключ RouterAI: env override -> settings.ai_config в БД -> OPENAI_API_KEY. */
function getRouterKey() {
  if (process.env.OLESYA_ROUTERAI_KEY) return process.env.OLESYA_ROUTERAI_KEY.trim();
  if (process.env.ROUTERAI_API_KEY) return process.env.ROUTERAI_API_KEY.trim();
  const envKey = (process.env.OPENAI_API_KEY || '').trim();
  if (envKey && /^sk-/.test(envKey) && !/stub|test|changeme/i.test(envKey)) return envKey;
  try {
    const host = process.env.DB_HOST || '127.0.0.1';
    const port = process.env.DB_PORT || '5432';
    const user = process.env.DB_USER || 'asgard';
    const db = process.env.DB_NAME || 'asgard_crm';
    const pass = process.env.DB_PASSWORD || process.env.PGPASSWORD || '123456789';
    const cmd = `PGPASSWORD=${sqlEsc(pass)} psql -h ${sqlEsc(host)} -p ${sqlEsc(port)} -U ${sqlEsc(user)} -d ${sqlEsc(db)} -Atc "select value_json::json->>'openai_api_key' from settings where key='ai_config'"`;
    const out = execSync(cmd, { encoding: 'utf8', shell: '/bin/bash', timeout: 5000 }).trim();
    if (out && /^sk-/.test(out)) return out;
  } catch (_) {}
  return envKey;
}

function getPlusVibeKey() {
  return (process.env.OLESYA_PLUSVIBE_KEY || process.env.PLUSVIBE_API_KEY || '').trim();
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

function ensureDir(d) {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
}

/** 16-bit PCM моно с rate -> 8 кГц s16le через ffmpeg (pipe). */
function resampleTo8k(pcm, rate) {
  const r = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 's16le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0',
    '-f', 's16le', '-ar', '8000', '-ac', '1', 'pipe:1',
  ], { input: pcm, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('ffmpeg: ' + String(r.stderr || '').slice(0, 200));
  return r.stdout;
}

function httpsPostJson(host, pathName, headers, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const t0 = Date.now();
    const req = https.request({
      hostname: host,
      path: pathName,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode >= 300) {
          return reject(new Error('HTTP ' + res.statusCode + ': ' + buf.toString('utf8').slice(0, 200)));
        }
        resolve({ buf, ms: Date.now() - t0, ct: res.headers['content-type'] || '' });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 30000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

function httpsPostMultipart(host, pathName, headers, fields, fileBuf, fileName) {
  return new Promise((resolve, reject) => {
    const b = '----olesya' + Date.now().toString(16) + Math.random().toString(16).slice(2, 6);
    const parts = [];
    for (const [k, v] of Object.entries(fields)) {
      parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
    }
    parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${fileName || 'u.wav'}"\r\nContent-Type: audio/wav\r\n\r\n`));
    parts.push(fileBuf);
    parts.push(Buffer.from(`\r\n--${b}--\r\n`));
    const data = Buffer.concat(parts);
    const t0 = Date.now();
    const req = https.request({
      hostname: host,
      path: pathName,
      method: 'POST',
      headers: Object.assign({
        'Content-Type': 'multipart/form-data; boundary=' + b,
        'Content-Length': data.length,
      }, headers || {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode >= 300) {
          return reject(new Error('HTTP ' + res.statusCode + ': ' + buf.toString('utf8').slice(0, 200)));
        }
        resolve({ buf, ms: Date.now() - t0 });
      });
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
}

/** slin 8k -> WAV для STT. */
function slinToWav(slin, rate) {
  const h = Buffer.alloc(44);
  const sr = rate || 8000;
  h.write('RIFF', 0); h.writeUInt32LE(36 + slin.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(slin.length, 40);
  return Buffer.concat([h, slin]);
}

const speechText = require('./olesya-speech-text');

// TTS: только Yandex LiveTTS (API v3). Eleven/Silero удалены по требованию.
const TTS_ENGINE = 'yandex';
const YANDEX_VOICES = ['sofia', 'vera', 'irina', 'denis', 'sergey', 'vasily'];
const YANDEX_VOICE = process.env.OLESYA_YANDEX_VOICE || 'denis';
const YANDEX_ROLE = process.env.OLESYA_YANDEX_ROLE || 'casual';
const YANDEX_SPEED = Number(process.env.OLESYA_YANDEX_SPEED || 0.95);

/**
 * Озвучить текст через Yandex LiveTTS (v3 utteranceSynthesis) → slin 8k.
 * Возвращает { slin, cached, ms }.
 */
async function synthSlin(text, opts) {
  const t = String(text || '').trim();
  if (!t) return null;
  const voice = (opts && opts.voice && YANDEX_VOICES.includes(opts.voice)) ? opts.voice : YANDEX_VOICE;
  const role = (opts && opts.role) || YANDEX_ROLE;
  const speed = (opts && opts.speed) || YANDEX_SPEED;
  const key = sha1(`yandex|livetts|${voice}|${role}|${speed}|${t}`);
  const dir = path.join(CACHE_DIR, 'tts');
  ensureDir(dir);
  const cacheFile = path.join(dir, key + '.slin');
  if (fs.existsSync(cacheFile)) {
    const buf = fs.readFileSync(cacheFile);
    if (buf.length > 100) return { slin: buf, cached: true, ms: 0 };
  }
  const t0 = Date.now();
  const spoken = speechText.normalizeForSpeech(t, { latin: true });
  const yKey = process.env.OLESYA_YANDEX_TTS_KEY || process.env.YANDEX_TTS_API_KEY || '';
  const yFolder = process.env.OLESYA_YANDEX_TTS_FOLDER || process.env.YANDEX_TTS_FOLDER_ID || '';
  if (!yKey) throw new Error('нет ключа Yandex TTS');
  const body = {
    text: spoken,
    model: 'livetts',
    hints: [{ voice }, { role }, { speed }],
    outputAudioSpec: { rawAudio: { audioEncoding: 'LINEAR16_PCM', sampleRateHertz: 8000 } },
  };
  const res = await httpsPostJson('tts.api.cloud.yandex.net', '/tts/v3/utteranceSynthesis?folderId=' + encodeURIComponent(yFolder), {
    Authorization: 'Api-Key ' + yKey,
    'x-folder-id': yFolder,
  }, body, 20000);
  // livetts возвращает поток склеенных JSON-объектов — каждый chunk декодируем
  // отдельно (у каждого свой base64-хвост с padding) и склеиваем буферы.
  const raw = res.buf.toString('utf8');
  const parts = [];
  let idx = 0;
  while (idx < raw.length) {
    const start = raw.indexOf('{', idx);
    if (start === -1) break;
    let depth = 0, end = -1;
    for (let i = start; i < raw.length; i++) {
      if (raw[i] === '{') depth++;
      else if (raw[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end === -1) break;
    try {
      const j = JSON.parse(raw.slice(start, end + 1));
      if (j.result && j.result.audioChunk && j.result.audioChunk.data) {
        parts.push(Buffer.from(j.result.audioChunk.data, 'base64'));
      }
    } catch (_) {}
    idx = end + 1;
  }
  if (!parts.length) throw new Error('Yandex TTS: нет аудио в ответе');
  const slin = Buffer.concat(parts);
  if (!slin.length) throw new Error('Yandex TTS: пустой ответ');
  try { fs.writeFileSync(cacheFile, slin); } catch (_) {}
  return { slin, cached: false, ms: Date.now() - t0 };
}

const STT_MODEL = process.env.OLESYA_STT_MODEL || 'assemblyai/universal-3-5-pro';

/**
 * Потоковый синтез Yandex LiveTTS (v3): отдаёт PCM-чанки по мере прихода.
 * onChunk(buf) вызывается на каждый декодированный чанк; вернуть false — прервать.
 * Кэш общий с synthSlin: полный ответ сохраняется после успешного завершения.
 * Возвращает { slin, cached, aborted, ms }.
 */
function streamSlin(text, opts, onChunk) {
  const t = String(text || '').trim();
  if (!t) return Promise.resolve({ slin: Buffer.alloc(0), cached: false, aborted: false, ms: 0 });
  const voice = (opts && opts.voice && YANDEX_VOICES.includes(opts.voice)) ? opts.voice : YANDEX_VOICE;
  const role = (opts && opts.role) || YANDEX_ROLE;
  const speed = (opts && opts.speed) || YANDEX_SPEED;
  const key = sha1(`yandex|livetts|${voice}|${role}|${speed}|${t}`);
  const dir = path.join(CACHE_DIR, 'tts');
  ensureDir(dir);
  const cacheFile = path.join(dir, key + '.slin');
  if (fs.existsSync(cacheFile)) {
    const buf = fs.readFileSync(cacheFile);
    if (buf.length > 100) {
      let aborted = false;
      try { if (onChunk && onChunk(buf) === false) aborted = true; } catch (_) { aborted = true; }
      return Promise.resolve({ slin: aborted ? Buffer.alloc(0) : buf, cached: true, aborted, ms: 0 });
    }
  }
  const t0 = Date.now();
  const spoken = speechText.normalizeForSpeech(t, { latin: true });
  const yKey = process.env.OLESYA_YANDEX_TTS_KEY || process.env.YANDEX_TTS_API_KEY || '';
  const yFolder = process.env.OLESYA_YANDEX_TTS_FOLDER || process.env.YANDEX_TTS_FOLDER_ID || '';
  if (!yKey) return Promise.reject(new Error('нет ключа Yandex TTS'));
  const body = Buffer.from(JSON.stringify({
    text: spoken,
    model: 'livetts',
    hints: [{ voice }, { role }, { speed }],
    outputAudioSpec: { rawAudio: { audioEncoding: 'LINEAR16_PCM', sampleRateHertz: 8000 } },
  }));
  return new Promise((resolve, reject) => {
    let settled = false, aborted = false, acc = '', reqTimer = null;
    const parts = [];
    const clearReqTimer = () => { if (reqTimer) { clearTimeout(reqTimer); reqTimer = null; } };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearReqTimer();
      const slin = Buffer.concat(parts);
      if (err) { reject(err); return; }
      if (!slin.length && !aborted) { reject(new Error('Yandex TTS: нет аудио в ответе')); return; }
      if (!aborted && slin.length) { try { fs.writeFileSync(cacheFile, slin); } catch (_) {} }
      resolve({ slin, cached: false, aborted, ms: Date.now() - t0 });
    };
    const req = https.request({
      hostname: 'tts.api.cloud.yandex.net',
      path: '/tts/v3/utteranceSynthesis?folderId=' + encodeURIComponent(yFolder),
      method: 'POST',
      headers: {
        Authorization: 'Api-Key ' + yKey,
        'x-folder-id': yFolder,
        'Content-Type': 'application/json',
        'Content-Length': body.length,
      },
    }, (res) => {
      if (res.statusCode >= 300) {
        let eb = '';
        res.on('data', (c) => { eb += c.toString('utf8'); });
        res.on('end', () => finish(new Error('HTTP ' + res.statusCode + ': ' + eb.slice(0, 200))));
        return;
      }
      res.on('data', (c) => {
        if (settled || aborted) return;
        acc += c.toString('utf8');
        while (true) {
          const st = acc.indexOf('{');
          if (st < 0) { acc = ''; break; }
          if (st > 0) acc = acc.slice(st);
          let d = 0, end = -1;
          for (let i = 0; i < acc.length; i++) {
            if (acc[i] === '{') d++;
            else if (acc[i] === '}') { d--; if (d === 0) { end = i; break; } }
          }
          if (end < 0) break;
          const chunkStr = acc.slice(0, end + 1);
          acc = acc.slice(end + 1);
          try {
            const j = JSON.parse(chunkStr);
            const b64 = j.result && j.result.audioChunk && j.result.audioChunk.data;
            if (!b64) continue;
            const buf = Buffer.from(b64, 'base64');
            if (!buf.length) continue;
            parts.push(buf);
            if (onChunk) {
              let cont;
              try { cont = onChunk(buf); } catch (_) { cont = false; }
              if (cont === false) {
                aborted = true;
                finish(null);
                try { req.destroy(); } catch (_) {}
                return;
              }
            }
          } catch (_) {}
        }
      });
      res.on('end', () => finish(null));
      res.on('error', (e) => { if (!aborted) finish(e); });
    });
    req.on('error', (e) => { if (!aborted) finish(e); else finish(null); });
    req.setTimeout(20000, () => req.destroy(new Error('timeout')));
    reqTimer = setTimeout(() => { try { req.destroy(new Error('timeout')); } catch (_) {} }, 20000);
    req.end(body);
  });
}

/** Распознать slin 8k. RouterAI grok-stt -> fallback PlusVibe whisper. */
async function transcribeSlin(slin) {
  const wav = slinToWav(slin, 8000);
  const routerKey = getRouterKey();
  let lastErr = null;
  if (routerKey) {
    try {
      const r = await httpsPostMultipart('routerai.ru', '/api/v1/audio/transcriptions', {
        Authorization: 'Bearer ' + routerKey,
      }, { model: STT_MODEL, language: 'ru' }, wav, 'utter.wav');
      const j = JSON.parse(r.buf.toString('utf8'));
      return { text: String(j.text || '').trim(), ms: r.ms, via: STT_MODEL };
    } catch (e) { lastErr = e; }
  }
  const pv = getPlusVibeKey();
  if (pv) {
    const r = await httpsPostMultipart('plusvibeapi.ru', '/v1/audio/transcriptions', {
      Authorization: 'Bearer ' + pv,
    }, { model: process.env.OLESYA_PLUSVIBE_STT_MODEL || 'whisper-1', language: 'ru' }, wav, 'utter.wav');
    const j = JSON.parse(r.buf.toString('utf8'));
    return { text: String(j.text || '').trim(), ms: r.ms, via: 'plusvibe-whisper' };
  }
  throw lastErr || new Error('нет STT');
}

/**
 * Стрим chat/completions (SSE). onDelta(piece). Возвращает { abort }.
 */
function streamChat(messages, opts) {
  const model = (opts && opts.model) || process.env.OLESYA_LLM_MODEL || 'deepseek/deepseek-chat-v3.1';
  const maxTokens = (opts && opts.maxTokens) || 120;
  const temperature = opts && opts.temperature != null ? opts.temperature : 0.45;
  const routerKey = getRouterKey();
  let req = null;
  let aborted = false;
  let settleDone = false;
  let fullText = '';
  let finish = null;
  const promise = new Promise((resolve, reject) => {
    finish = (o) => { if (settleDone) return; settleDone = true; resolve(o); };
    const fail = (e) => { if (settleDone) return; settleDone = true; reject(e); };
    if (!routerKey) return fail(new Error('нет ключа RouterAI'));
    const data = Buffer.from(JSON.stringify({
      model,
      stream: true,
      max_tokens: maxTokens,
      temperature,
      messages,
    }));
    let buf = '';
    let full = '';
    req = https.request({
      hostname: 'routerai.ru',
      path: '/api/v1/chat/completions',
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + routerKey,
        'Content-Type': 'application/json',
        'Content-Length': data.length,
      },
    }, (res) => {
      if (res.statusCode >= 300) {
        const c = [];
        res.on('data', (d) => c.push(d));
        res.on('end', () => fail(new Error('LLM HTTP ' + res.statusCode + ': ' + Buffer.concat(c).toString('utf8').slice(0, 200))));
        return;
      }
      res.on('data', (chunk) => {
        if (aborted) return;
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const p = line.slice(5).trim();
          if (!p || p === '[DONE]') continue;
          try {
            const j = JSON.parse(p);
            const piece = (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content) || '';
            if (piece) {
              full += piece;
              fullText += piece;
              try { opts && opts.onDelta && opts.onDelta(piece); } catch (_) {}
            }
          } catch (_) {}
        }
      });
      res.on('end', () => finish({ text: full }));
      res.on('error', (e) => { if (!aborted) fail(e); });
    });
    req.on('error', (e) => { if (!aborted) fail(e); });
    req.setTimeout(30000, () => req.destroy(new Error('timeout')));
    req.write(data);
    req.end();
  });
  return {
    promise,
    getText() { return fullText; },
    abort() {
      aborted = true;
      try { req && req.destroy(); } catch (_) {}
      finish({ text: fullText, aborted: true });
    },
  };
}

module.exports = {
  ROOT,
  CACHE_DIR,
  loadEnvFile,
  getRouterKey,
  getPlusVibeKey,
  sha1,
  ensureDir,
  resampleTo8k,
  slinToWav,
  synthSlin,
  streamSlin,
  transcribeSlin,
  streamChat,
  httpsPostJson,
  TTS_ENGINE,
  YANDEX_VOICE,
  YANDEX_ROLE,
  YANDEX_SPEED,
  YANDEX_VOICES,
  STT_MODEL,
};
