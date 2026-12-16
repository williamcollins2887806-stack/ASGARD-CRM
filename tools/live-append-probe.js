#!/usr/bin/env node
'use strict';
/**
 * Проверка, что шлюз принимает контекст-аппенды GPT-Live:
 *   • session.thinking.append  (тихий контекст, Олав «видит» вехи Мимира)
 *   • session.commentary.append (Олав говорит вслух)
 *   • session.instructions.append (barge-in: «замолчи и слушай»)
 *
 * Зачем отдельный probe: у PlusVibe набор полей уже расходился с каноном
 * (turn_detection отклоняется, speech_started не приходит). Если он молча
 * отклонит append — Олав снова будет молчать в паузах, а мы не узнаем.
 *
 * Запуск: node tools/live-append-probe.js
 *   ключ: PLUSVIBE_API_KEY или settings.mimir_live_config (через psql на проде)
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

(async () => {
  const apiKey = process.env.PLUSVIBE_API_KEY || process.env.MIMIR_LIVE_API_KEY || '';
  if (!apiKey) { console.error('Нет ключа шлюза (PLUSVIBE_API_KEY)'); process.exit(2); }

  let ws;
  try { ws = await connect(LIVE_URL, apiKey); log('подключён: ' + LIVE_URL); }
  catch (e) {
    log('основной недоступен (' + e.message + '), пробую резервный');
    ws = await connect(FALLBACK, apiKey);
    log('подключён: ' + FALLBACK);
  }

  const results = {
    started: false,
    delegationId: '',
    thinkingAck: 0,
    commentaryAck: 0,
    instructionsAck: 0,
    errors: [],
    transcript: '',
  };
  let finished = false;

  const finish = (code) => {
    if (finished) return;
    finished = true;
    try { ws.close(); } catch (_) {}
    const tg = results.thinkingAck > 0;
    const cm = results.commentaryAck > 0;
    const ins = results.instructionsAck > 0;
    console.log('\n───────── ИТОГ ─────────');
    console.log('session.started          :', results.started ? 'да' : 'НЕТ');
    console.log('thinking.append принят   :', tg ? 'ДА (' + results.thinkingAck + ')' : 'НЕТ');
    console.log('commentary.append принят :', cm ? 'ДА (' + results.commentaryAck + ')' : 'НЕТ');
    console.log('instructions.append принят:', ins ? 'ДА (' + results.instructionsAck + ')' : 'НЕТ');
    if (results.errors.length) {
      console.log('ошибки шлюза             :');
      results.errors.slice(0, 6).forEach((e) => console.log('  ' + JSON.stringify(e)));
    }
    const ok = results.started && tg && cm;
    if (results.delegationId) console.log('delegation_id           :', results.delegationId);
    console.log('ВЕРДИКТ:', ok ? 'OK — вехи и реплики прогресса поддерживаются' : 'FAIL — паузы нечем заполнить');
    process.exit(ok ? 0 : 1);
  };

  const sendAppends = (delegationId) => {
    // 1) тихая веха: Олав видит, что Мимир смотрит справочник
    ws.send(JSON.stringify({
      type: 'session.thinking.append',
      event_id: 'probe_thinking_1',
      delegation_id: delegationId,
      content: 'Мимир сейчас смотрит справочник сотрудников.',
    }));
    // 2) озвучиваемая реплика прогресса
    setTimeout(() => {
      ws.send(JSON.stringify({
        type: 'session.commentary.append',
        event_id: 'probe_commentary_1',
        delegation_id: delegationId,
        content: 'Спросил Мимира — он роется в справочнике. Ждём.',
      }));
    }, 400);
    // 3) barge-in инструкция
    setTimeout(() => {
      ws.send(JSON.stringify({
        type: 'session.instructions.append',
        event_id: 'probe_instr_1',
        delegation_id: delegationId,
        content: 'Stop speaking right away and listen to the user.',
      }));
    }, 800);
  };

  ws.on('message', (raw) => {
    let ev;
    try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
    const kind = ev.type || '';
    if (kind === 'session.started') {
      results.started = true;
      log('session.started');
      // Просим у Live делегирование: аппенды принимаются только с реальным
      // delegation_id («Unknown delegation_id» на любой выдуманный/пустой).
      ws.send(JSON.stringify({
        type: 'session.thinking.append',
        event_id: 'probe_kick',
        delegation_id: 'probe_kick',
        content: 'Скажи, что смотришь справочник сотрудников.',
      }));
      setTimeout(() => finish(0), 12000);
      return;
    }
    if (kind === 'session.delegation.created') {
      const id = String((ev.delegation && ev.delegation.id) || '');
      results.delegationId = id;
      log('delegation.created ' + id);
      if (id) sendAppends(id);
      return;
    }
    if (kind === 'session.thinking.appended') { results.thinkingAck += 1; log('thinking.appended'); return; }
    if (kind === 'session.commentary.appended') { results.commentaryAck += 1; log('commentary.appended'); return; }
    if (kind === 'session.instructions.appended') { results.instructionsAck += 1; log('instructions.appended'); return; }
    if (kind === 'session.output_transcript.delta') { results.transcript += ev.delta || ''; return; }
    if (kind === 'error') {
      results.errors.push(ev.error || ev);
      log('!! ERROR ' + JSON.stringify(ev.error || ev).slice(0, 200));
      return;
    }
    if (/delegation|closed|usage/.test(kind)) log(kind + ' ' + JSON.stringify(ev).slice(0, 120));
  });

  ws.on('error', (e) => { log('!! ' + e.message); finish(1); });
  ws.on('close', () => finish(0));
  setTimeout(() => finish(1), 30000);

  // ВАЖНО: сокет уже открыт — connect() резолвится на 'open', поэтому
  // обработчик ws.on('open') ниже никогда бы не сработал. Шлём сразу.
  ws.send(JSON.stringify({
    type: 'session.start',
    event_id: 'probe_start',
    session: {
      model: MODEL,
      instructions: 'Ты голосовой ассистент ASGARD. Отвечай коротко по-русски. На вопрос про справочник сотрудников — сходи за данными в бэкенд.',
      audio: {
        format: { type: 'audio/pcm', rate: 24000 },
        output: { voice: 'ash' },
      },
      delegation: { type: 'client', acknowledgement_delay_ms: 800 },
      input: [{
        role: 'developer',
        content: [{ type: 'input_text', text: 'Скажи: «Спросил Мимира, он смотрит справочник», затем делегируй запрос.' }],
      }],
    },
  }));
})().catch((e) => { console.error('FATAL:', e.message); process.exit(1); });
