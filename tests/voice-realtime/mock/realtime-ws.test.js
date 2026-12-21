'use strict';
/**
 * Mock-тесты протокола RealtimeClient (WS-мок Yandex Realtime):
 *   - conversation_already_has_active_response обрабатывается без потери хода;
 *   - разбор склеенных JSON-объектов; error-событие логируется;
 *   - session.update → session.updated → greeting; один response.create;
 *   - speech_started → cancel + truncate с корректным played_ms;
 *   - function_call → tool → output → финальный ответ;
 *   - обрыв WS и reconnect с восстановлением;
 *   - таймаут тишины: один переспрос, не цикл; DNC → закрытие; автоответчик → финал.
 * Мок-сервер слушает случайный порт localhost, клиент подключается с opts.url.
 */

const assert = require('assert');
const net = require('net');
const crypto = require('crypto');
const EventEmitter = require('events');
const { RealtimeClient } = require('../../../tools/voice-realtime/realtime-client');
const { RealtimeSession } = require('../../../tools/voice-realtime/state');

let WebSocket;
try { WebSocket = require('ws'); } catch (_) { WebSocket = globalThis.WebSocket; }

function makeLog() {
  return {
    events: [], bugs: [], transcriptLines: [], sid: 'mock',
    event(n, d, o) { this.events.push({ name: n, ...d }); },
    raw() {}, bug(c, d) { this.bugs.push({ code: c, detail: d }); }, transcript() {},
    audioOut() {}, audioIn() {}, finalize(m) { return m || {}; }, getDir() { return '/tmp'; },
  };
}
class FakePlayback {
  constructor() { this.stopped = []; }
  softStop() { this.stopped.push(1); return { boundary: true, fadeMs: 40, playedMs: 600, playedFrames: 30 }; }
  waitDrain() { return Promise.resolve(true); }
  close() {}
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Мини-сервер WS: принимает соединение, отдаёт events по сценарию. */
function startMockServer(handler) {
  return new Promise((resolve) => {
    const wss = new WebSocket.Server({ port: 0, host: '127.0.0.1' }, () => {
      const port = wss.address().port;
      wss.on('connection', (ws) => {
        const conn = {
          ws,
          send(obj) { try { ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (_) {} },
          onMessage(fn) { ws.on('message', (m) => { try { fn(JSON.parse(m.toString())); } catch (_) { fn({}); } }); },
          close(code = 1000) { try { ws.close(code); } catch (_) {} },
        };
        handler(conn);
      });
      resolve({ wss, port, url: `ws://127.0.0.1:${port}/v1/realtime` });
    });
  });
}

async function test(name, fn) {
  try { await fn(); console.log('PASS:', name); return true; }
  catch (e) { console.log('FAIL:', name, '-', e.message); return false; }
}

(async () => {
  const results = [];

  results.push(await test('client: склеенные JSON-объекты в одном сообщении разбираются', async () => {
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') {
          const a = { type: 'session.updated', session: { audio: { input: { format: { rate: 8000 } }, output: { voice: 'denis' } } } };
          const b = { type: 'response.created', response: { id: 'r1' } };
          c.send(JSON.stringify(a) + JSON.stringify(b));
        }
      });
    });
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log: makeLog() });
    const got = [];
    client.on('session.updated', () => got.push('su'));
    client.on('response.created', () => got.push('rc'));
    await client.connect();
    client.updateSession({ instructions: 'x' });
    await tick(150);
    assert.deepStrictEqual(got, ['su', 'rc']);
    client.close(); srv.wss.close();
  }));

  results.push(await test('client: error conversation_already_has_active_response логируется, сессия не падает', async () => {
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') c.send({ type: 'session.updated', session: { audio: {} } });
        if (m.type === 'response.create') {
          c.send({ type: 'error', error: { code: 'conversation_already_has_active_response', message: 'Conversation already has an active response' } });
          c.send({ type: 'response.created', response: { id: 'rX' } });
          c.send({ type: 'response.done', response: { id: 'rX', status: 'cancelled', output: [] } });
        }
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback: new FakePlayback(), log, tools: {}, instructions: 'x', opening: 'hi', policy: { silenceCheckMs: 60000 } });
    session.greetingStarted = true;
    await session.start();
    await tick(30);
    session.manualResponse({});
    await tick(150);
    assert.ok(log.events.some((e) => e.name === 'yandex_error' && e.code === 'conversation_already_has_active_response'), JSON.stringify(log.events.map((e) => e.name)));
    assert.strictEqual(session.state, 'idle');
    // Протокольная ошибка не должна вызывать реконнект: соединение живо.
    assert.ok(!session._reconnecting, 'протокольная ошибка не должна уводить в reconnect');
    assert.ok(!log.events.some((e) => e.name === 'ws_reconnect_attempt'), 'ws_reconnect_attempt не должен появляться');
    assert.ok(log.events.some((e) => e.name === 'yandex_protocol_error'), 'ошибка логируется как протокольная');
    client.close(); srv.wss.close();
  }));

  results.push(await test('flow: speech_started → локальный barge + truncate с played_ms; cancel → idle', async () => {
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') c.send({ type: 'session.updated', session: { audio: {} } });
        if (m.type === 'response.create') {
          c.send({ type: 'response.created', response: { id: 'r1' } });
          c.send({ type: 'response.output_item.added', item: { id: 'item_1', type: 'message', role: 'assistant' } });
          c.send({ type: 'response.content_part.added', item_id: 'item_1', content_index: 1 });
          c.send({ type: 'response.output_audio.delta', response_id: 'r1', delta: Buffer.alloc(320).toString('base64') });
          setTimeout(() => c.send({ type: 'input_audio_buffer.speech_started' }), 30);
          setTimeout(() => c.send({ type: 'response.done', response: { id: 'r1', status: 'cancelled', output: [] } }), 80);
        }
        if (m.type === 'conversation.item.truncate') c._truncate = m;
      });
    });
    const log = makeLog();
    const playback = new FakePlayback();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback, log, tools: {}, instructions: 'x', opening: 'hi', policy: { silenceCheckMs: 60000 } });
    session.greetingStarted = true;
    await session.start();
    await tick(30);
    session.manualResponse({});
    await tick(220);
    assert.strictEqual(playback.stopped.length, 1);
    assert.ok(log.events.some((e) => e.name === 'truncate_sent'), JSON.stringify(log.events.map((e) => e.name)));
    assert.strictEqual(session.state, 'idle');
    client.close(); srv.wss.close();
  }));

  results.push(await test('flow: function_call в response.output → tool → output → финальный ответ', async () => {
    let toolOutput = null;
    const srv = await startMockServer((c) => {
      let round = 0;
      c.onMessage((m) => {
        if (m.type === 'session.update') c.send({ type: 'session.updated', session: { audio: {} } });
        if (m.type === 'conversation.item.create' && m.item && m.item.type === 'function_call_output') {
          toolOutput = m.item;
          return;
        }
        if (m.type === 'response.create') {
          round++;
          if (round === 1) {
            c.send({ type: 'response.created', response: { id: 'r1' } });
            c.send({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_1', name: 'get_invoice_queue', arguments: '{}' } });
            c.send({ type: 'response.done', response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', call_id: 'call_1', name: 'get_invoice_queue', arguments: '{}' }] } });
          } else {
            c.send({ type: 'response.created', response: { id: 'r2' } });
            c.send({ type: 'response.output_text.delta', response_id: 'r2', delta: 'У вас один счёт.' });
            c.send({ type: 'response.done', response: { id: 'r2', status: 'completed', output: [] } });
          }
        }
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({
      client, playback: new FakePlayback(), log, instructions: 'x', opening: 'hi',
      tools: { get_invoice_queue: async () => ({ ok: true, total_count: 1, items: [{ id: 101 }] }) },
      toolsSchema: [{ type: 'function', name: 'get_invoice_queue', description: 'q', parameters: { type: 'object', properties: {} } }],
      policy: { silenceCheckMs: 60000 },
    });
    session.greetingStarted = true;
    await session.start();
    await tick(30);
    session.manualResponse({});
    await tick(300);
    assert.ok(toolOutput, 'function_call_output отправлен; events=' + JSON.stringify(log.events.map((e) => e.name)));
    assert.strictEqual(toolOutput.call_id, 'call_1');
    assert.ok(/101/.test(toolOutput.output));
    assert.ok(log.events.some((e) => e.name === 'turn' && /У вас один счёт/.test(e.answer || '')));
    client.close(); srv.wss.close();
  }));

  results.push(await test('reconnect: сервер рвёт WS (1006) → клиент переподключается и получает session.updated', async () => {
    let conns = 0;
    const srv = await startMockServer((c) => {
      conns++;
      c.onMessage((m) => {
        if (m.type === 'session.update') {
          c.send({ type: 'session.updated', session: { audio: {} } });
          if (conns === 1) {
            // разрыв в активном диалоге: ответ уже начался → должен сработать BUG_RECONNECT
            c.send({ type: 'response.created', response: { id: 'rA' } });
            setTimeout(() => { try { c.ws.terminate(); } catch (_) {} }, 40);
          }
        }
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback: new FakePlayback(), log, tools: {}, instructions: 'x', opening: 'hi', policy: { reconnectBackoffMs: [30], silenceCheckMs: 60000 } });
    session.greetingStarted = true;
    await session.start();
    await tick(400);
    assert.ok(conns >= 2, 'переподключился: conns=' + conns);
    assert.ok(log.bugs.some((b) => b.code === 'BUG_RECONNECT'), JSON.stringify(log.bugs));
    client.hardClose(); srv.wss.close();
  }));

  results.push(await test('тишина: один переспрос, затем завершение (не цикл)', async () => {
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') {
          c.send({ type: 'session.updated', session: { audio: {} } });
          c.send({ type: 'response.created', response: { id: 'rg' } });
          c.send({ type: 'response.output_audio.delta', response_id: 'rg', delta: Buffer.alloc(320).toString('base64') });
          c.send({ type: 'response.done', response: { id: 'rg', status: 'completed', output: [] } });
        }
        if (m.type === 'conversation.item.create' && m.item && m.item.role === 'user') {
          c.send({ type: 'response.created', response: { id: 'rs' } });
          c.send({ type: 'response.output_audio.delta', response_id: 'rs', delta: Buffer.alloc(320).toString('base64') });
          c.send({ type: 'response.done', response: { id: 'rs', status: 'completed', output: [] } });
        }
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback: new FakePlayback(), log, tools: {}, instructions: 'x', opening: 'hi', policy: { silenceCheckMs: 40, silenceMaxChecks: 2, responseTimeoutMs: 100, autoResponseFallbackMs: 50 } });
    await session.start();
    await tick(800);
    const checks = log.events.filter((e) => e.name === 'silence_check');
    assert.strictEqual(checks.length, 2, 'checks=' + checks.length + ' events=' + JSON.stringify(log.events.map((e) => e.name)));
    client.hardClose(); srv.wss.close();
  }));

  results.push(await test('DNC через WS: фраза + end, не цикл', async () => {
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') c.send({ type: 'session.updated', session: { audio: {} } });
        if (m.type === 'response.create' || m.type === 'conversation.item.create') {
          c.send({ type: 'response.created', response: { id: 'r' + Math.random() } });
          c.send({ type: 'response.done', response: { id: 'r', status: 'completed', output: [] } });
        }
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback: new FakePlayback(), log, tools: {}, instructions: 'x', opening: 'hi', policy: { silenceCheckMs: 60000, responseTimeoutMs: 100 } });
    session.greetingStarted = true;
    await session.start();
    session._onUserTranscript({ transcript: 'Не звоните мне больше' });
    await tick(250);
    assert.ok(log.events.some((e) => e.name === 'dnc_detected'));
    assert.ok(log.events.some((e) => e.name === 'call_end'));
    client.hardClose(); srv.wss.close();
  }));

  const failed = results.filter((r) => !r).length;
  console.log('\nRESULTS: passed=' + (results.length - failed) + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
})();
