'use strict';
/**
 * Проверка full duplex на шлюзе БЕЗ настройки turn_detection.
 *
 * Шлюз не принимает turn_detection (08.12.2026), значит поведение
 * определяется им самим. Нужно фактами узнать:
 *   1. принимает ли он кадры микрофона, пока сам говорит;
 *   2. присылает ли speech_started/speech_stopped;
 *   3. присылает ли output_audio.clear / response.done(cancelled),
 *      то есть сам ли он обрывает реплику;
 *   4. что происходит с контекстом, если клиент обрывает звук сам.
 *
 * Запуск: node tools/live-duplex-probe.js
 */
const path = require('path');
const WebSocket = require('ws');

const LIVE_URL = process.env.PV_LIVE_URL || 'wss://plusvibeapi.ru/v1/live/sessions';
const FALLBACK = process.env.PV_LIVE_FALLBACK || 'wss://gw.plusvibeapi.ru/v1/live/sessions';
const MODEL = process.env.PV_LIVE_MODEL || 'gpt-live-1';

async function loadKey() {
  if (process.env.PV_API_KEY) return process.env.PV_API_KEY.trim();
  const { Client } = require('pg');
  const c = new Client({ host: '92.242.61.184', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm' });
  await c.connect();
  const { rows } = await c.query(`SELECT value_json FROM settings WHERE key='mimir_live_config'`);
  await c.end();
  const raw = rows[0] && rows[0].value_json;
  const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (cfg && cfg.live_api_key) || '';
}

const seen = new Map();
const timeline = [];
let startedAt = 0;
let audioWhileOurSpeech = 0;
let sentSpeech = false;

function note(kind, extra) {
  if (!/output_audio\.delta/.test(kind)) {
    timeline.push({ at: startedAt ? Date.now() - startedAt : 0, kind });
    console.log(`[${new Date().toISOString().slice(11, 23)}] ${kind}${extra ? '  ' + extra : ''}`);
  }
  seen.set(kind, (seen.get(kind) || 0) + 1);
}

(async () => {
  const apiKey = await loadKey();
  if (!apiKey) { console.error('нет ключа'); process.exit(2); }

  let ws;
  try {
    ws = await new Promise((res, rej) => {
      const w = new WebSocket(LIVE_URL, { headers: { Authorization: 'Bearer ' + apiKey } });
      const t = setTimeout(() => rej(new Error('таймаут')), 8000);
      w.on('open', () => { clearTimeout(t); res(w); });
      w.on('error', (e) => { clearTimeout(t); rej(e); });
    });
  } catch (_) {
    ws = await new Promise((res, rej) => {
      const w = new WebSocket(FALLBACK, { headers: { Authorization: 'Bearer ' + apiKey } });
      const t = setTimeout(() => rej(new Error('таймаут')), 8000);
      w.on('open', () => { clearTimeout(t); res(w); });
      w.on('error', (e) => { clearTimeout(t); rej(e); });
    });
  }

  ws.send(JSON.stringify({
    type: 'session.start',
    session: {
      model: MODEL,
      instructions: 'Ты Олав. Говори по-русски, коротко. Начни сам: поздоровайся одной фразой.',
      audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'ash' } },
      delegation: { type: 'client', acknowledgement_delay_ms: 0 },
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Сеанс начался. Поздоровайся и расскажи в двух фразах, кто ты.' }] }],
    },
  }));
  console.log('→ session.start (без turn_detection)');

  ws.on('message', (raw) => {
    let ev; try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
    const kind = ev.type || '';
    if (kind === 'session.started') { startedAt = Date.now(); note('session.started'); return; }
    if (kind === 'session.output_audio.delta') {
      seen.set(kind, (seen.get(kind) || 0) + 1);
      if (sentSpeech) audioWhileOurSpeech += 1;
      return;
    }
    note(kind, kind === 'error' ? JSON.stringify(ev.error || ev).slice(0, 200) : '');
  });

  // Пока Олав говорит, шлём «речь человека» (тон 220 Гц, 2 с).
  setTimeout(async () => {
    sentSpeech = true;
    console.log('→ шлю кадры микрофона ВО ВРЕМЯ речи Олава (2 с)');
    const n = 24000 * 2;
    const pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      pcm.writeInt16LE(Math.round(Math.sin((i / 24000) * 2 * Math.PI * 220) * 12000), i * 2);
    }
    for (let off = 0; off < pcm.length; off += 48000) {
      if (ws.readyState !== 1) break;
      ws.send(JSON.stringify({
        type: 'session.input_audio.append',
        audio: pcm.subarray(off, Math.min(off + 48000, pcm.length)).toString('base64'),
      }));
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log('→ кадры отправлены');
  }, 5000);

  setTimeout(() => {
    console.log('\n───────── ИТОГ ─────────');
    console.log('аудио пришло во время нашей «речи»:', audioWhileOurSpeech, 'дельт');
    const dup = ['input_audio_buffer.speech_started', 'session.input_audio_buffer.speech_started'];
    const cleared = ['output_audio.clear', 'session.output_audio.clear'];
    const cancelled = timeline.filter((t) => /response\.done|cancelled|interrupt|speech_/.test(t.kind));
    console.log('speech_started пришёл     :', dup.some((k) => seen.has(k)) ? 'ДА' : 'НЕТ');
    console.log('obrыв реплики шлюзом      :', cleared.some((k) => seen.has(k)) || cancelled.length
      ? cancelled.map((c) => c.kind).join(', ') : 'НЕТ');
    console.log('\nвсе события:');
    for (const [k, n] of [...seen.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k} × ${n}`);
    console.log('────────────────────────');
    try { ws.close(); } catch (_) {}
    process.exit(0);
  }, 16000);

  ws.on('error', (e) => { console.log('!! ' + e.message); process.exit(1); });
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
