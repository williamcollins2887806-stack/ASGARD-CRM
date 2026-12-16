'use strict';
/**
 * ASGARD CRM — спайк GPT-Live через PlusVibe.
 *
 * Цель: доказать, что через прокси PlusVibe проходит режим
 * `delegation: { type: 'client' }`. Если делегирование не работает,
 * конструкция «Live говорит — DeepSeek думает» на этом шлюзе не собирается.
 *
 * Запуск:
 *   node tools/live-spike.js                     # только session.start и тишина
 *   node tools/live-spike.js --say "привет"      # отправить реплику голосом TTS
 *   node tools/live-spike.js --audio in.pcm      # отправить готовый PCM16 24кГц моно
 *   node tools/live-spike.js --ask "какая погода"# текстовая реплика без аудио
 *   node tools/live-spike.js --seconds 25        # сколько слушать (по умолчанию 20)
 *   node tools/live-spike.js --dump out.pcm      # сохранить ответное аудио
 *
 * Ключ берётся из $env:PV_API_KEY, $env:PLUSVIBE_API_KEY или .env (OPENAI_API_KEY/PLUSVIBE_API_KEY).
 * Ключ нигде не печатается.
 */

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const LIVE_URL = process.env.PV_LIVE_URL || 'wss://plusvibeapi.ru/v1/live/sessions';
const MODEL = process.env.PV_LIVE_MODEL || 'gpt-live-1';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return (v && !v.startsWith('--')) ? v : true;
}

function loadKey() {
  const env = process.env.PV_API_KEY || process.env.PLUSVIBE_API_KEY;
  if (env) return env.trim();
  const envPath = path.join(ROOT, '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(PLUSVIBE_API_KEY|OPENAI_API_KEY)\s*=\s*(.+)$/);
      if (m) {
        const v = m[2].trim().replace(/^["']|["']$/g, '');
        if (v) return v;
      }
    }
  }
  return '';
}

const KEY = loadKey();
if (!KEY) {
  console.error('Нет ключа. Задайте PV_API_KEY или PLUSVIBE_API_KEY (или OPENAI_API_KEY в .env).');
  process.exit(2);
}

const SECONDS = Number(arg('seconds', 20)) || 20;
const SAY = arg('say', null);
const AUDIO_IN = arg('audio', null);
const ASK = arg('ask', null);
const DUMP = arg('dump', null);

const stats = {
  connectedAt: 0,
  startedAt: 0,
  firstAudioAt: 0,
  delegations: [],
  audioBytes: 0,
  events: 0,
  kinds: new Map(),
  errors: [],
};

function ts() {
  const d = new Date();
  return d.toISOString().slice(11, 23);
}

function note(kind, extra) {
  stats.events++;
  stats.kinds.set(kind, (stats.kinds.get(kind) || 0) + 1);
  if (process.argv.includes('--quiet') && !/delegation|started|closed|error|usage/.test(kind)) return;
  console.log(`[${ts()}] ${kind}${extra ? '  ' + extra : ''}`);
}

/** TTS через PlusVibe, чтобы получить PCM для отправки в Live. */
async function synthPcm(text) {
  const url = 'https://plusvibeapi.ru/v1/audio/speech';
  const body = {
    model: process.env.PV_TTS_MODEL || 'deepseek-v4.1-flash',
    input: text,
    voice: 'alloy',
    response_format: 'pcm',
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error('TTS ' + res.status + ': ' + t.slice(0, 200));
  }
  return Buffer.from(await res.arrayBuffer());
}

const ws = new WebSocket(LIVE_URL, {
  headers: { Authorization: 'Bearer ' + KEY },
});

let out = DUMP ? fs.createWriteStream(DUMP) : null;

ws.on('open', () => {
  stats.connectedAt = Date.now();
  console.log(`[${ts()}] WebSocket открыт: ${LIVE_URL}`);
  const start = {
    type: 'session.start',
    session: {
      model: MODEL,
      instructions:
        'Ты голосовой помощник ASGARD. Отвечай коротко, по-русски, одна-две фразы. ' +
        'Если тебя просят данные из CRM — делегируй задачу бэкенду, не выдумывай ответ.',
      // Ключевой параметр спайка: задача уходит НАШЕМУ приложению.
      delegation: { type: 'client', acknowledgement_delay_ms: 800 },
    },
  };
  if (ASK) {
    // Вопрос передаём историей: delegation_id для commentary.append требует реального значения.
    start.session.input = [{ role: 'user', content: [{ type: 'input_text', text: String(ASK) }] }];
  }
  ws.send(JSON.stringify(start));
  note('→ session.start', `model=${MODEL} delegation=client${ASK ? ' + input' : ''}`);
});

async function pushAudio() {
  let pcm = null;
  if (AUDIO_IN) {
    pcm = fs.readFileSync(AUDIO_IN);
    note('🗣  загружено аудио', `${pcm.length} байт`);
  } else if (SAY) {
    note('🗣  синтез реплики', JSON.stringify(String(SAY).slice(0, 60)));
    pcm = await synthPcm(String(SAY));
    note('🗣  синтез готов', `${pcm.length} байт PCM`);
  }
  if (!pcm) return;
  // По 5 секунд на сообщение — лимит шлюза.
  const chunk = 24000 * 2 * 5;
  for (let off = 0; off < pcm.length; off += chunk) {
    const part = pcm.subarray(off, Math.min(off + chunk, pcm.length));
    ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: part.toString('base64') }));
    note('→ input_audio.append', `${part.length} байт`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

ws.on('message', async (raw) => {
  let ev;
  try { ev = JSON.parse(raw.toString()); } catch (_) {
    note('?? не JSON', raw.toString().slice(0, 120));
    return;
  }
  const kind = ev.type || 'unknown';

  if (kind === 'session.started') {
    stats.startedAt = Date.now();
    note('session.started', JSON.stringify(ev.session || {}).slice(0, 160));
    // Вопрос уже передан историей в session.start — отдельный commentary.append
    // не нужен и падает с Unknown delegation_id (нет активного делегирования).
    try { await pushAudio(); } catch (e) { note('!! аудио не ушло', e.message); }
    return;
  }

  if (kind === 'session.delegation.created') {
    const d = ev.delegation || {};
    stats.delegations.push(d);
    note('✅ DELEGATION', `id=${d.id} target=${d.target} type=${d.type}`);
    // Отвечаем как должен ответить наш мозг.
    setTimeout(() => {
      const answer = 'Проверил. По тендеру четыреста двенадцать сумма один миллион двести тысяч рублей, статус в работе.';
      const did = String(d.id || '');
      ws.send(JSON.stringify({ type: 'session.thinking.append', content: 'Смотрю карточку тендера', delegation_id: did }));
      note('→ thinking.append', 'прогресс');
      ws.send(JSON.stringify({ type: 'session.commentary.append', content: answer, delegation_id: did }));
      note('→ commentary.append', 'ответ мозга');
    }, 600);
    return;
  }

  if (kind === 'session.output_audio.delta') {
    if (!stats.firstAudioAt) {
      stats.firstAudioAt = Date.now();
      const lag = stats.delegations.length
        ? ` (от delegation: ${stats.firstAudioAt - stats.startedAt} мс)`
        : '';
      note('🔊 первое аудио', `${ev.delta ? ev.delta.length : 0} b64${lag}`);
    }
    const buf = Buffer.from(ev.delta || '', 'base64');
    stats.audioBytes += buf.length;
    if (out) out.write(buf);
    return;
  }

  if (kind === 'session.output_transcript.delta') {
    note('📝 transcript', JSON.stringify(ev.delta || ev.text || '').slice(0, 120));
    return;
  }

  if (kind === 'session.usage.updated') {
    note('💰 usage', JSON.stringify(ev.usage || ev).slice(0, 200));
    return;
  }

  if (kind === 'error') {
    stats.errors.push(ev.error || ev);
    note('!! ERROR', JSON.stringify(ev.error || ev).slice(0, 300));
    return;
  }

  if (kind === 'session.closed') {
    note('session.closed', JSON.stringify(ev).slice(0, 200));
    return;
  }

  note(kind, JSON.stringify(ev).slice(0, 140));
});

ws.on('unexpected-response', (req, res) => {
  let body = '';
  res.on('data', (c) => { body += c; });
  res.on('end', () => {
    console.log(`[${ts()}] !! HTTP ${res.statusCode} при апгрейде`);
    console.log('   ' + body.slice(0, 500));
    finish(1);
  });
});

ws.on('error', (e) => {
  console.log(`[${ts()}] !! WebSocket: ${e.message}`);
  finish(1);
});

ws.on('close', (code, reason) => {
  console.log(`[${ts()}] закрыт код=${code} ${reason ? reason.toString().slice(0, 120) : ''}`);
});

let finished = false;
function finish(exitCode) {
  if (finished) return;
  finished = true;
  if (out) { out.end(); out = null; }

  console.log('\n───────── ИТОГ ─────────');
  console.log('session.started      :', stats.startedAt ? 'да' : 'НЕТ');
  console.log('delegation.created   :', stats.delegations.length ? `да, ${stats.delegations.length}` : 'НЕТ');
  for (const d of stats.delegations) console.log('   id=' + d.id + ' target=' + d.target);
  console.log('аудио получено       :', (stats.audioBytes / 1024).toFixed(1) + ' КБ');
  if (stats.firstAudioAt && stats.startedAt) {
    console.log('задержка до аудио    :', (stats.firstAudioAt - stats.startedAt) + ' мс');
  }
  console.log('всего событий        :', stats.events);
  const top = [...stats.kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  for (const [k, n] of top) console.log('   ' + k + ' × ' + n);
  if (stats.errors.length) {
    console.log('ОШИБКИ:');
    for (const e of stats.errors) console.log('   ' + JSON.stringify(e).slice(0, 200));
  }
  console.log('────────────────────────');
  if (!stats.delegations.length) {
    console.log('ВЕРДИКТ: делегирование НЕ подтверждено — «Live говорит, DeepSeek думает» на этом шлюзе не собирается.');
    console.log('Проверять: возможно, прокси режет поле delegation или нужен суффикс/канал модели.');
  } else {
    console.log('ВЕРДИКТ: делегирование РАБОТАЕТ. План можно продолжать.');
  }
  try { ws.close(); } catch (_) {}
  process.exit(exitCode);
}

setTimeout(() => finish(0), SECONDS * 1000);

process.on('SIGINT', () => finish(0));
