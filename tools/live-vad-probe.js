'use strict';
/**
 * Перебор имён полей turn_detection на живом шлюзе.
 *
 * Шлюз отверг `session.audio.input` с кодом realtime_param_unsupported
 * (08.12.2026). Гадать нельзя: пробуем по одному кандидату, каждый —
 * отдельная сессия, и печатаем ТОЧНЫЙ ответ шлюза.
 *
 * Запуск: node tools/live-vad-probe.js
 * Стоимость: короткие сессии по ~3 с, копейки.
 */
const path = require('path');
const WebSocket = require('ws');

const ROOT = path.join(__dirname, '..');
const LIVE_URL = process.env.PV_LIVE_URL || 'wss://plusvibeapi.ru/v1/live/sessions';
const FALLBACK = process.env.PV_LIVE_FALLBACK || 'wss://gw.plusvibeapi.ru/v1/live/sessions';
const MODEL = process.env.PV_LIVE_MODEL || 'gpt-live-1';

async function loadKey() {
  if (process.env.PV_API_KEY) return process.env.PV_API_KEY.trim();
  const { Client } = require('pg');
  const client = new Client({
    host: '92.242.61.184', port: 5432, user: 'asgard', password: '123456789', database: 'asgard_crm',
  });
  await client.connect();
  const { rows } = await client.query(`SELECT value_json FROM settings WHERE key='mimir_live_config'`);
  await client.end();
  const raw = rows[0] && rows[0].value_json;
  const cfg = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (cfg && cfg.live_api_key) || '';
}

const VARIANTS = [
  { name: 'audio.input (как в доках Realtime)', patch: { audio: { input: { turn_detection: { type: 'server_vad', interrupt_response: true } } } } },
  { name: 'session.turn_detection', patch: { turn_detection: { type: 'server_vad', interrupt_response: true } } },
  { name: 'session.audio.turn_detection', patch: { audio: { turn_detection: { type: 'server_vad', interrupt_response: true } } } },
  { name: 'session.input.turn_detection', patch: { inputAudio: { turn_detection: { type: 'server_vad', interrupt_response: true } } } },
  { name: 'session.detection', patch: { detection: { type: 'server_vad', interrupt_response: true } } },
];

function connect(url, apiKey) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + apiKey } });
    const t = setTimeout(() => reject(new Error('таймаут')), 8000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('unexpected-response', (_q, res) => { clearTimeout(t); reject(new Error('HTTP ' + res.statusCode)); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object'
      ? deepMerge(out[k], v) : v;
  }
  return out;
}

async function probe(apiKey, baseUrl, variant) {
  return new Promise((resolve) => {
    const ws = new WebSocket(baseUrl, { headers: { Authorization: 'Bearer ' + apiKey } });
    const result = { variant: variant.name, started: false, errors: [], note: '' };
    const done = () => { try { ws.close(); } catch (_) {} resolve(result); };
    const timer = setTimeout(done, 6000);

    ws.on('open', () => {
      const session = deepMerge({
        model: MODEL,
        instructions: 'Проверка параметров. Ответь одним словом «ok».',
        audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'ash' } },
        delegation: { type: 'client', acknowledgement_delay_ms: 0 },
      }, variant.patch);
      ws.send(JSON.stringify({ type: 'session.start', session }));
    });
    ws.on('message', (raw) => {
      let ev; try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
      if (ev.type === 'session.started') { result.started = true; result.note = 'ПРИНЯТ'; clearTimeout(timer); setTimeout(done, 400); }
      if (ev.type === 'error') result.errors.push(ev.error || ev);
    });
    ws.on('error', (e) => { result.errors.push({ message: e.message }); clearTimeout(timer); done(); });
  });
}

(async () => {
  const apiKey = await loadKey();
  if (!apiKey) { console.error('нет ключа'); process.exit(2); }

  let base = LIVE_URL;
  try {
    const t = await connect(LIVE_URL, apiKey); t.close();
  } catch (e) {
    base = FALLBACK;
  }
  console.log('адрес:', base);
  console.log('модель:', MODEL, '\n');

  const results = [];
  for (const v of VARIANTS) {
    // eslint-disable-next-line no-await-in-loop
    const r = await probe(apiKey, base, v);
    results.push(r);
    const err = r.errors[0];
    console.log(`${r.started ? '  ПРИНЯТ ' : '  отказ  '} ${v.name}`);
    if (err) console.log(`          → ${err.code || ''} ${err.message || ''} ${err.param ? '(param=' + err.param + ')' : ''}`);
  }

  console.log('\n───────── ИТОГ ─────────');
  const good = results.filter((r) => r.started);
  if (good.length) {
    console.log('работают поля:');
    for (const g of good) console.log('  • ' + g.variant);
  } else {
    console.log('НИ ОДИН вариант не принят — turn_detection на этом шлюзе не настраивается.');
  }
  const outPath = path.join(ROOT, 'tests', 'reports', 'mimir-live-vad-probe.json');
  require('fs').mkdirSync(path.dirname(outPath), { recursive: true });
  require('fs').writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
  console.log('отчёт:', path.relative(ROOT, outPath));
})();
