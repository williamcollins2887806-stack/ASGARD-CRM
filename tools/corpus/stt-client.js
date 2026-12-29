'use strict';

/**
 * Клиент STT: RouterAI /audio/transcriptions с ретраями.
 */

const fs = require('fs');
const path = require('path');
const C = require('./config');

const RETRIES = 5;

async function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/**
 * @param {string} file — mp3 path
 * @param {string} model — model id
 * @param {object} opts — extra form fields
 * @returns {Promise<object>} JSON ответа
 */
async function transcribeOnce(file, model, opts = {}) {
  const key = C.envKey();
  if (!key) throw new Error('нет ключа OPENAI_API_KEY');
  const buf = fs.readFileSync(file);
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: 'audio/mpeg' }), path.basename(file));
  fd.append('model', model);
  fd.append('language', 'ru');
  for (const [k, v] of Object.entries(opts)) fd.append(k, String(v));
  const url = C.apiUrl();
  const r = await fetch(url, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key },
    body: fd,
    signal: AbortSignal.timeout(300000),
  });
  const text = await r.text();
  if (!r.ok) {
    const err = new Error('HTTP ' + r.status + ': ' + text.slice(0, 300));
    err.status = r.status;
    if (r.status === 200) return JSON.parse(text);
    const m = text.match(/"retry_after_seconds\\?":\s*(\d+)/);
    err.retryAfter = m ? Number(m[1]) : null;
    throw err;
  }
  try { return JSON.parse(text); } catch (_) { return { text }; }
}

async function transcribe(file, model, opts = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    try {
      return await transcribeOnce(file, model, opts);
    } catch (e) {
      lastErr = e;
      const s = Number(e && e.status) || 0;
      const retryable = s === 429 || s === 503 || s === 502 || s === 500 || s === 524 || s === 0;
      if (!retryable || attempt === RETRIES) break;
      const wait = (e.retryAfter ? e.retryAfter * 1000 : Math.min(60000, 2000 * Math.pow(2, attempt)));
      await sleep(wait);
    }
  }
  throw lastErr;
}

module.exports = { transcribe, transcribeOnce };
