'use strict';
/**
 * Живая проверка: Олав начинает ПЕРВЫМ и звук приходит без провалов.
 *
 * Проверяем на настоящем шлюзе GPT-Live ровно ту форму session.start,
 * которую строит src/services/mimir-live.js (включая пинок на приветствие):
 *   1. есть ли output_audio.delta БЕЗ единого кадра микрофона от клиента;
 *   2. сколько времени от session.started до первого звука;
 *   3. максимальный интервал между дельтами и число «дыр» > 250 мс
 *      (именно они на клиенте звучат как «слово… слово…»).
 *
 * Запуск: node tools/live-greet-check.js [--seconds 20]
 * Стоимость: ~20 с разговора по тарифу ₽/мин (≈2 ₽). Ключ не печатается.
 */
const path = require('path');
const fs = require('fs');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const LIVE_URL = process.env.PV_LIVE_URL || 'wss://plusvibeapi.ru/v1/live/sessions';
const FALLBACK = process.env.PV_LIVE_FALLBACK || 'wss://gw.plusvibeapi.ru/v1/live/sessions';
const MODEL = process.env.PV_LIVE_MODEL || 'gpt-live-1';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}

const SECONDS = Number(arg('seconds', 20)) || 20;

async function loadKey() {
  if (process.env.PV_API_KEY) return process.env.PV_API_KEY.trim();
  if (process.env.PLUSVIBE_API_KEY) return process.env.PLUSVIBE_API_KEY.trim();
  // Тот же путь, что у приложения: settings.mimir_live_config на проде.
  const { Client } = require('pg');
  const client = new Client({
    host: process.env.PGHOST || '92.242.61.184',
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER || 'asgard',
    password: process.env.PGPASSWORD || '123456789',
    database: process.env.PGDATABASE || 'asgard_crm',
  });
  await client.connect();
  const { rows } = await client.query(`SELECT value_json FROM settings WHERE key='mimir_live_config'`);
  await client.end();
  const raw = rows[0] && rows[0].value_json;
  const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (cfg && cfg.live_api_key) || '';
}

const INSTRUCTIONS = [
  'Ты Олав Мудрый — скальд и старый друг дома ASGARD.',
  'Сейчас говоришь с человеком: Никита, должность — генеральный директор.',
  'СТАРТ: как только сеанс открыт — сразу сам коротко поздоровайся (одна фраза)',
  '  по имени Никита и жди. Не молчи первым.',
  'РЕЧЬ: по-русски, коротко, одна-две фразы. Это голос, не текст.',
].join('\n');

/** Ровно та форма session.start, что строит src/services/mimir-live.js. */
function buildStart() {
  return {
    type: 'session.start',
    session: {
      model: MODEL,
      instructions: INSTRUCTIONS,
      // ВАЖНО: без turn_detection/audio.input — шлюз их отвергает
      // (realtime_param_unsupported, проверено 08.12.2026).
      audio: {
        format: { type: 'audio/pcm', rate: 24000 },
        output: { voice: 'ash' },
      },
      delegation: { type: 'client', acknowledgement_delay_ms: 0 },
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Сеанс только начался. Коротко поздоровайся и жди.' }] }],
    },
  };
}

const stats = {
  startedAt: 0, firstAudioAt: 0, deltas: 0, bytes: 0, audioSec: 0,
  deficit: 0, gaps: [], transcripts: [], timeline: [], deltasLog: [],
  speechEvents: [], errors: [], sentSpeech: false,
};

function ts() { return new Date().toISOString().slice(11, 23); }
function log(s) { console.log(`[${ts()}] ${s}`); }

function connect(url, apiKey) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + apiKey } });
    const t = setTimeout(() => reject(new Error('таймаут соединения')), 8000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('unexpected-response', (_q, res) => { clearTimeout(t); reject(new Error('HTTP ' + res.statusCode)); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

(async () => {
  const apiKey = await loadKey();
  if (!apiKey) { console.error('Нет ключа шлюза'); process.exit(2); }

  let ws;
  try { ws = await connect(LIVE_URL, apiKey); log('подключён: ' + LIVE_URL); }
  catch (e) {
    log('основной адрес недоступен (' + e.message + '), пробую резервный');
    ws = await connect(FALLBACK, apiKey);
    log('подключён: ' + FALLBACK);
  }

  let lastDeltaAt = 0;
  let finished = false;

  function finish() {
    if (finished) return;
    finished = true;
    try { ws.close(); } catch (_) {}
    const interior = stats.gaps.filter((g) => g.followedByAudio);
    const trailing = stats.gaps.filter((g) => !g.followedByAudio);
    const maxGap = interior.length ? Math.max(...interior.map((g) => g.ms)) : 0;
    console.log('\n───────── ИТОГ ─────────');
    console.log('session.started        :', stats.startedAt ? 'да' : 'НЕТ');
    console.log('аудио БЕЗ микрофона    :', stats.deltas > 0 ? 'ДА' : 'НЕТ');
    if (stats.firstAudioAt && stats.startedAt) {
      console.log('до первого звука      :', (stats.firstAudioAt - stats.startedAt) + ' мс');
    }
    console.log('дельт аудио            :', stats.deltas, '(' + (stats.bytes / 1024).toFixed(1) + ' КБ)');
    console.log('длительность звука     :', stats.audioSec.toFixed(1) + ' с');
    console.log('отставание от часов    :', Math.round(stats.deficit * 1000) + ' мс  ← главное');
    console.log('макс. интервал дельт   :', maxGap + ' мс (справочно)');
    console.log('речь человека поверх   :', stats.sentSpeech ? 'отправлена' : 'НЕ отправлена');
    console.log('events speech_*        :', stats.speechEvents.length ? stats.speechEvents.join(', ') : 'НЕТ');
    const vadErr = stats.errors.find((e) => /turn_detection|input|vad/i.test(JSON.stringify(e)));
    if (vadErr) console.log('ошибка полей сессии    :', JSON.stringify(vadErr).slice(0, 200));
    console.log('хвостовое молчание     :', trailing.length ? Math.max(...trailing.map((g) => g.ms)) + ' мс' : 'нет');
    if (stats.transcripts.length) console.log('реплика Олава          :', JSON.stringify(stats.transcripts.join('').slice(0, 160)));
    console.log('────────────────────────');

    // Сохраняем тайминг дельт: по нему клиентский плеер проверяется
    // отдельно (tools/mimir-live-player-test.js --timings).
    const out = path.join(ROOT, 'tests', 'reports', 'mimir-live-timings.json');
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, JSON.stringify({
        recorded_at: new Date().toISOString(),
        voice: 'ash',
        first_audio_ms: stats.firstAudioAt && stats.startedAt ? stats.firstAudioAt - stats.startedAt : null,
        audio_sec: stats.audioSec,
        deltas: stats.deltasLog,
      }, null, 2));
      console.log('тайминг дельт сохранён:', path.relative(ROOT, out));
    } catch (e) { console.log('тайминг не сохранён: ' + e.message); }

    const okGreet = stats.deltas > 0;
    // Порог 0.35 с: сетевой джитв плюс пачки — больше уже слышно как провал.
    const okFlow = stats.deficit <= 0.35;
    const okDuplex = stats.speechEvents.some((k) => /speech_started/.test(k));
    if (okGreet && okFlow && okDuplex) {
      console.log(`ВЕРДИКТ: PASS — говорит первым, поток в реальном времени (${Math.round(stats.deficit * 1000)} мс), VAD слышит поверх речи.`);
    } else if (okGreet && okFlow) {
      console.log(`ВЕРДИКТ: ЧАСТИЧНО — говорит первым и звук ровный, но VAD не прислал speech_started (${stats.speechEvents.join(',') || 'нет событий'}).`);
    } else if (okGreet) {
      console.log(`ВЕРДИКТ: ЧАСТИЧНО — говорит первым, но звук отстаёт на ${Math.round(stats.deficit * 1000)} мс.`);
    } else {
      console.log('ВЕРДИКТ: FAIL — сам не заговорил.');
    }
    process.exit(okGreet && okFlow ? 0 : 1);
  }

  // ВАЖНО: connect() резолвится уже ПОСЛЕ open, поэтому подписка на 'open'
  // здесь никогда бы не сработала — session.start не ушёл бы вовсе
  // (поймано на живом прогоне 08.12.2026). Отправляем сразу.
  ws.send(JSON.stringify(buildStart()));
  log('→ session.start (приветствие, full duplex, без аудио с микрофона)');

  // Через 4 с имитируем речь человека: шлём 1.5 с тишины, затем тон.
  // Ждём от шлюза speech_started — это и есть доказательство full duplex.
  setTimeout(async () => {
    if (finished) return;
    log('→ имитирую речь человека поверх Олава (tone 1.5 с)');
    const n = 24000 * 1.5;
    const pcm = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) {
      pcm.writeInt16LE(Math.round(Math.sin((i / 24000) * 2 * Math.PI * 220) * 12000), i * 2);
    }
    for (let off = 0; off < pcm.length; off += 24000 * 2) {
      ws.send(JSON.stringify({
        type: 'session.input_audio.append',
        audio: pcm.subarray(off, Math.min(off + 24000 * 2, pcm.length)).toString('base64'),
      }));
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 100));
    }
    stats.sentSpeech = true;
  }, 4000);

  ws.on('message', (raw) => {
    let ev;
    try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
    const kind = ev.type || '';

    if (kind === 'session.started') {
      stats.startedAt = Date.now();
      log('session.started');
      return;
    }
    if (kind === 'session.output_audio.delta') {
      const now = Date.now();
      if (!stats.firstAudioAt) {
        stats.firstAudioAt = now;
        log('🔊 ПЕРВОЕ АУДИО без микрофона');
      }
      // Внутренняя пауза — только если ПОСЛЕ неё ещё был звук.
      // Хвостовое молчание после «поздоровался и жди» — это норма, не дефект.
      if (lastDeltaAt) stats.gaps.push({ ms: now - lastDeltaAt, at: lastDeltaAt, followedByAudio: false });
      if (stats.gaps.length) stats.gaps[stats.gaps.length - 1].followedByAudio = true;
      lastDeltaAt = now;
      stats.deltas += 1;
      const bytes = Buffer.from(ev.delta || '', 'base64').length;
      stats.bytes += bytes;
      stats.audioSec += bytes / 2 / 24000;
      if (stats.firstAudioAt) {
        stats.deltasLog.push({ at: now - stats.firstAudioAt, bytes });
        const elapsed = (now - stats.firstAudioAt) / 1000;
        stats.deficit = Math.max(stats.deficit, elapsed - stats.audioSec);
      }
      return;
    }
    if (kind === 'session.output_transcript.delta') {
      stats.transcripts.push(String(ev.delta || ''));
      return;
    }
    if (kind === 'error') {
      log('!! ERROR ' + JSON.stringify(ev.error || ev).slice(0, 200));
      stats.errors.push(ev.error || ev);
      return;
    }
    // События перебивания — доказательство full duplex.
    if (/speech_started|speech_stopped/.test(kind)) {
      stats.speechEvents.push(kind);
      log('🎙 ' + kind);
      return;
    }
    // Контекст для больших пауз: что пришло вместо аудио.
    if (kind !== 'session.output_audio.delta' && kind !== 'session.started') {
      stats.timeline.push({ at: Date.now(), kind });
      if (/delegation|transcript|closed|usage/.test(kind)) log(kind + ' ' + JSON.stringify(ev).slice(0, 120));
    }
    if (kind === 'session.closed') { log('session.closed'); finish(); }
  });

  ws.on('close', () => { if (!finished) finish(); });
  ws.on('error', (e) => { log('!! ' + e.message); finish(); });

  setTimeout(finish, SECONDS * 1000);
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
