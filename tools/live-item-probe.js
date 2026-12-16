'use strict';
/**
 * Какие поля несёт session.output_audio.delta?
 *
 * Нужно для перебивания: truncate требует item_id. Если шлюз его не даёт,
 * перебивание делаем без truncate (только локальная остановка звука).
 * Ключ берётся из PV_API_KEY (через ssh на прод), не печатается.
 */
const WebSocket = require('ws');

const KEY = (process.env.PV_API_KEY || '').trim();
if (!KEY) { console.error('нет PV_API_KEY'); process.exit(2); }
const URL = process.env.PV_LIVE_URL || 'wss://gw.plusvibeapi.ru/v1/live/sessions';

const ws = new WebSocket(URL, { headers: { Authorization: 'Bearer ' + KEY } });
let printed = 0;

ws.on('open', () => {
  ws.send(JSON.stringify({
    type: 'session.start',
    session: {
      model: 'gpt-live-1',
      instructions: 'Скажи одну короткую фразу по-русски.',
      audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'ash' } },
      delegation: { type: 'client', acknowledgement_delay_ms: 0 },
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Поздоровайся одной фразой.' }] }],
    },
  }));
});

ws.on('message', (raw) => {
  let ev; try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
  const t = ev.type || '';
  if (/output_audio\.delta/.test(t) && printed < 3) {
    const copy = { ...ev };
    if (copy.delta) copy.delta = '<' + copy.delta.length + ' chars>';
    console.log('KEYS:', Object.keys(ev).join(','));
    console.log('EV  :', JSON.stringify(copy).slice(0, 400));
    printed += 1;
    if (printed >= 3) setTimeout(() => { try { ws.close(); } catch (_) {} process.exit(0); }, 200);
  }
  if (t === 'error') console.log('ERR :', JSON.stringify(ev.error || ev).slice(0, 200));
  if (/output_audio\.done|response\.done/.test(t)) {
    console.log('DONE:', JSON.stringify(ev).slice(0, 300));
  }
});

ws.on('error', (e) => { console.log('!! ' + e.message); process.exit(1); });
setTimeout(() => { console.log('таймаут'); process.exit(1); }, 15000);
