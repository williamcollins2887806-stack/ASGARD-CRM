'use strict';
/**
 * Локальный мок PlusVibe GPT-Live. Реальный шлюз не открывает.
 * Поведение ближе к живому Олаву: транскрипт дельтами, без обязательного .done.
 */

const { WebSocketServer } = require('ws');

function tone(frames, value) {
  const buf = Buffer.alloc(960 * frames);
  for (let i = 0; i < buf.length; i += 2) buf.writeInt16LE(value, i);
  return buf;
}

function startMockGateway(opts = {}) {
  const refuseExtra = opts.refuseExtra !== false;
  const hangDelegation = opts.hangDelegation === true;
  const emitDelegation = opts.emitDelegation === true;
  const startedModel = opts.startedModel || 'gpt-live-1.2';
  const startDelayMs = Number(opts.startDelayMs || 0);
  const stats = { audioBeforeStart: 0, audioAfterStart: 0, chunks: [], closed: 0, started: 0, sessionStart: 0 };
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });

  const ready = new Promise((resolve) => wss.on('listening', resolve));

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'ws://127.0.0.1');
    const qModel = url.searchParams.get('model');
    let started = false;

    ws.on('message', (raw) => {
      let ev;
      try { ev = JSON.parse(raw.toString()); } catch (_) { return; }

      if (ev.type === 'session.input_audio.append' && !started) {
        stats.audioBeforeStart += 1;
        ws.send(JSON.stringify({ type: 'error', error: { code: 'audio_before_start', message: 'аудио до session.started' } }));
        return;
      }

      if (ev.type === 'session.start') {
        stats.sessionStart += 1;
        const session = ev.session || {};
        if (qModel !== 'gpt-live-1.2') {
          ws.send(JSON.stringify({ type: 'error', error: { code: 'invalid_model', message: 'нужен ?model=gpt-live-1.2' } }));
          return;
        }
        if (session.model !== 'gpt-live-1.2') {
          ws.send(JSON.stringify({ type: 'error', error: { code: 'invalid_model', message: 'session.model должен быть gpt-live-1.2' } }));
          return;
        }
        const allowed = new Set(['model', 'instructions', 'input', 'audio', 'delegation']);
        const extra = Object.keys(session).filter((k) => !allowed.has(k));
        if (refuseExtra && (extra.length || (session.audio && session.audio.input) || session.turn_detection)) {
          ws.send(JSON.stringify({ type: 'error', error: { code: 'realtime_param_unsupported', message: 'лишнее поле' } }));
          return;
        }
        started = true;
        const sendStarted = () => {
          if (ws.readyState !== 1) return;
          stats.started += 1;
          ws.send(JSON.stringify({
            type: 'session.started',
            session: { model: startedModel, audio: session.audio },
          }));
          const greet = Array.isArray(session.input) && session.input.length;
          const pcm = tone(8, greet ? 1200 : 400);
          ws.send(JSON.stringify({ type: 'session.output_audio.delta', delta: pcm.toString('base64') }));
          const line = greet ? 'Алло, Никит, это Даша.' : 'Алло?';
          ws.send(JSON.stringify({ type: 'session.output_transcript.delta', delta: line }));
          if (emitDelegation) {
            ws.send(JSON.stringify({
              type: 'session.delegation.created',
              delegation: { id: 'pvdel_mock_1', target: 'client', type: 'client' },
            }));
          }
        };
        if (startDelayMs > 0) setTimeout(sendStarted, startDelayMs);
        else sendStarted();
        return;
      }

      if (!started) return;

      if (ev.type === 'session.input_audio.append') {
        const pcm = Buffer.from(ev.audio || '', 'base64');
        stats.audioAfterStart += 1;
        stats.chunks.push(pcm.length);
        let energy = 0;
        for (let i = 0; i + 1 < pcm.length; i += 2) energy += Math.abs(pcm.readInt16LE(i));
        if (energy > 1000) {
          const reply = tone(5, 800);
          ws.send(JSON.stringify({ type: 'session.output_audio.delta', delta: reply.toString('base64') }));
        }
        return;
      }

      if (ev.type === 'session.commentary.append' || ev.type === 'session.thinking.append') {
        if (hangDelegation) return;
        if (!ev.delegation_id) {
          ws.send(JSON.stringify({ type: 'error', error: { message: 'Unknown delegation_id' } }));
          return;
        }
        if (ev.type === 'session.commentary.append') {
          const pcm = tone(3, 600);
          ws.send(JSON.stringify({ type: 'session.output_audio.delta', delta: pcm.toString('base64') }));
          ws.send(JSON.stringify({ type: 'session.commentary.appended', delegation_id: ev.delegation_id }));
        }
        return;
      }

      if (ev.type === 'session.close') {
        stats.closed += 1;
        ws.send(JSON.stringify({ type: 'session.closed', usage: { seconds: 1 } }));
        ws.close();
      }
    });
  });

  return ready.then(() => {
    const { port } = wss.address();
    return {
      port,
      url: 'ws://127.0.0.1:' + port,
      stats,
      close: () => new Promise((resolve) => wss.close(resolve)),
    };
  });
}

module.exports = { startMockGateway, tone };
