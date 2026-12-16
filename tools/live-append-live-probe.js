#!/usr/bin/env node
'use strict';
/**
 * Проверка контекст-аппендов GPT-Live через PlusVibe с РЕАЛЬНЫМ delegation_id.
 *
 * Зачем: 16.12.2026 выяснено, что шлюз отклоняет `delegation_id: null` и любой
 * выдуманный id («delegation_id must be a string» / «Unknown delegation_id»).
 * Значит «Олав видит мысли Мимира» возможно ТОЛЬКО внутри реального
 * делегирования. Этот probe это подтверждает или опровергает.
 *
 * Запуск: PLUSVIBE_API_KEY=... node tools/live-append-live-probe.js
 */
const WebSocket = require('ws');

const LIVE_URL = process.env.PV_LIVE_URL || 'wss://plusvibeapi.ru/v1/live/sessions';
const FALLBACK = process.env.PV_LIVE_FALLBACK || 'wss://gw.plusvibeapi.ru/v1/live/sessions';
const MODEL = process.env.PV_LIVE_MODEL || 'gpt-live-1';

const log = (m) => console.log(m);

function connect(url, apiKey) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + apiKey } });
    const t = setTimeout(() => reject(new Error('таймаут соединения')), 8000);
    ws.on('open', () => { clearTimeout(t); resolve(ws); });
    ws.on('unexpected-response', (_q, res) => { clearTimeout(t); reject(new Error('HTTP ' + res.statusCode)); });
    ws.on('error', (e) => { clearTimeout(t); reject(e); });
  });
}

/** 100 мс речи: тон, чтобы VAD шлюза понял, что человек говорит. */
function speechPcm(ms) {
  const n = Math.round(24000 * ms / 1000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin(i / 6) * 12000 * (0.6 + 0.4 * Math.sin(i / 700)));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i * 2);
  }
  return buf;
}

(async () => {
  const apiKey = process.env.PLUSVIBE_API_KEY || process.env.MIMIR_LIVE_API_KEY || '';
  if (!apiKey) { console.error('Нет ключа шлюза'); process.exit(2); }

  let ws;
  try { ws = await connect(LIVE_URL, apiKey); log('подключён: ' + LIVE_URL); }
  catch (e) { ws = await connect(FALLBACK, apiKey); log('подключён: ' + FALLBACK); }

  const res = { started: false, delegationId: '', results: [], errors: [], commentaryAck: 0, thinkingAck: 0, instrAck: 0 };
  let finished = false;

  const finish = () => {
    if (finished) return;
    finished = true;
    try { ws.close(); } catch (_) {}
    console.log('\n───────── ИТОГ ─────────');
    console.log('session.started            :', res.started ? 'да' : 'НЕТ');
    console.log('реальный delegation.created:', res.delegationId || 'НЕТ');
    console.log('thinking.append принят     :', res.thinkingAck ? 'ДА (' + res.thinkingAck + ')' : 'НЕТ');
    console.log('commentary.append принят   :', res.commentaryAck ? 'ДА (' + res.commentaryAck + ')' : 'НЕТ');
    console.log('instructions.append принят :', res.instrAck ? 'ДА (' + res.instrAck + ')' : 'НЕТ');
    if (res.errors.length) res.errors.slice(0, 5).forEach((e) => console.log('  err ' + JSON.stringify(e).slice(0, 160)));
    const ok = res.thinkingAck > 0 || res.commentaryAck > 0;
    console.log('ВЕРДИКТ:', ok ? 'OK — вехи прогресса проходят с реальным id' : 'FAIL — аппенды не проходят');
    process.exit(ok ? 0 : 1);
  };

  ws.on('message', (raw) => {
    let ev;
    try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
    const kind = ev.type || '';
    if (kind === 'session.started') {
      res.started = true;
      log('session.started');
      // Говорим микрофоном, чтобы Live решил делегировать.
      const pcm = speechPcm(1200);
      let off = 0;
      const timer = setInterval(() => {
        if (off >= pcm.length) { clearInterval(timer); return; }
        const slice = pcm.subarray(off, Math.min(off + 4800, pcm.length));
        off += 4800;
        try { ws.send(JSON.stringify({ type: 'session.input_audio.append', audio: slice.toString('base64') })); } catch (_) {}
      }, 100);
      setTimeout(() => finish(), 25000);
      return;
    }
    if (kind === 'session.delegation.created') {
      const id = String((ev.delegation && ev.delegation.id) || '');
      if (id && !res.delegationId) {
        res.delegationId = id;
        log('delegation.created ' + id);
        ws.send(JSON.stringify({
          type: 'session.thinking.append',
          event_id: 'th_' + Date.now(),
          delegation_id: id,
          content: 'Мимир сейчас смотрит справочник сотрудников.',
        }));
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'session.commentary.append',
            event_id: 'cm_' + Date.now(),
            delegation_id: id,
            content: 'Спросил Мимира — он роется в справочнике. Ждём.',
          }));
        }, 500);
        setTimeout(() => {
          ws.send(JSON.stringify({
            type: 'session.instructions.append',
            event_id: 'in_' + Date.now(),
            delegation_id: id,
            content: 'Stop speaking right away and listen to the user.',
          }));
        }, 1000);
      }
      return;
    }
    if (kind === 'session.thinking.appended') { res.thinkingAck += 1; log('thinking.appended'); return; }
    if (kind === 'session.commentary.appended') { res.commentaryAck += 1; log('commentary.appended'); return; }
    if (kind === 'session.instructions.appended') { res.instrAck += 1; log('instructions.appended'); return; }
    if (kind === 'error') {
      res.errors.push(ev.error || ev);
      log('!! ' + JSON.stringify(ev.error || ev).slice(0, 180));
    }
  });

  ws.on('error', (e) => { log('!! ' + e.message); finish(); });
  ws.on('close', () => finish());
  setTimeout(() => finish(), 32000);

  ws.send(JSON.stringify({
    type: 'session.start',
    event_id: 'probe_start',
    session: {
      model: MODEL,
      instructions: 'Ты помощник ASGARD. На любой вопрос про сотрудников делегируй запрос в бэкенд.',
      audio: {
        format: { type: 'audio/pcm', rate: 24000 },
        output: { voice: 'ash' },
      },
      delegation: { type: 'client', acknowledgement_delay_ms: 800 },
      input: [{
        role: 'developer',
        content: [{ type: 'input_text', text: 'Спроси у бэкенда, кто сейчас в офисе, и ответь по его данным.' }],
      }],
    },
  }));
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
