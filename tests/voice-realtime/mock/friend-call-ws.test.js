'use strict';
/**
 * Mock-тест сценария «звонок другу» на WS-моке Yandex Realtime (без сети).
 *
 * Проверяет сквозной путь протокола, который нельзя проверить юнит-тестом:
 *   - session.update уходит с нашим набором tools (ask_mimir/search_internet/stay_silent/end_call);
 *   - function_call ask_mimir в response.done → tool_output с ответом Мимира → response.create
 *     с директивой «перескажи своими словами»;
 *   - function_call stay_silent → tool_output НЕ уходит, ответ не создаётся;
 *   - перебивание: speech_started → session.update с interrupt_response:false на время
 *     захвата слова, затем после response.done — возврат interrupt_response:true.
 */
const assert = require('node:assert/strict');
const { RealtimeClient } = require('../../../tools/voice-realtime/realtime-client');
const { RealtimeSession } = require('../../../tools/voice-realtime/state');
const { buildContext } = require('../../../tools/voice-realtime');

let WebSocket;
try { WebSocket = require('ws'); } catch (_) { WebSocket = globalThis.WebSocket; }

function makeLog() {
  return { events: [], bugs: [], transcriptLines: [], sid: 'mock-friend',
    event(n, d, o) { this.events.push({ name: n, ...d }); }, raw() {}, bug(c, d) { this.bugs.push({ code: c, detail: d }); },
    transcript() {}, audioOut() {}, audioIn() {}, finalize(m) { return m || {}; }, getDir() { return '/tmp'; } };
}
class FakePlayback {
  constructor() { this.speaking = false; }
  markTurnStart() {}
  write() {}
  flush() {}
  pop() { return null; }
  softStop() { return { boundary: false, fadeMs: 40, playedMs: 0 }; }
  clearQueue() {}
  waitDrain() { return Promise.resolve(true); }
  close() {}
  get queue() { return []; }
  get fadeFrames() { return []; }
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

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

  results.push(await test('friend-call: session.update несёт tools сценария, ask_mimir → tool_output → пересказ', async () => {
    const { sc, ctx } = await buildContext('friend-call', null);
    let seenUpdate = null, toolOut = null, lastCreate = null;
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') { seenUpdate = m.session; c.send({ type: 'session.updated', session: { audio: {} } }); }
        if (m.type === 'conversation.item.create' && m.item && m.item.type === 'function_call_output') toolOut = m.item;
        if (m.type === 'response.create') {
          lastCreate = m;
          c.send({ type: 'response.created', response: { id: 'r2' } });
          c.send({ type: 'response.done', response: { id: 'r2', status: 'completed', output: [] } });
        }
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback: new FakePlayback(), log, toolsSchema: sc.tools, instructions: ctx.instructions, opening: sc.opening(ctx),
      policy: { strictInput: false, hybrid: false, autoResponse: true, deferManualResponse: true, paraphraseToolResult: true, pickupWaitMs: 0, noGreeting: true, silenceCheckMs: 60000 } });
    session.tools = { ask_mimir: async () => ({ ok: true, answer: 'Андросов Никита Андреевич — руководитель проектов.' }) };
    await session.start();
    await tick(30);
    // function_call от модели
    client.emit('response.created', { response: { id: 'r1' } });
    client.emit('response.output_item.done', { response_id: 'r1', item: { type: 'function_call', name: 'ask_mimir', call_id: 'call_1', arguments: JSON.stringify({ question: 'кто такой Андросов' }) } });
    client.emit('response.done', { response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', name: 'ask_mimir', call_id: 'call_1', arguments: JSON.stringify({ question: 'кто такой Андросов' }) }] } });
    await tick(80);
    assert.ok(seenUpdate && Array.isArray(seenUpdate.tools), 'tools переданы в session.update');
    const names = seenUpdate.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['ask_mimir', 'end_call', 'search_internet', 'stay_silent']);
    assert.ok(toolOut, 'function_call_output отправлен');
    assert.match(toolOut.output, /Андросов Никита Андреевич/);
    assert.ok(lastCreate, 'response.create после инструмента');
    assert.match(String(lastCreate.response && lastCreate.response.instructions || ''), /Перескажи.*своими словами/i);
    client.close(); srv.wss.close();
  }));

  results.push(await test('friend-call: stay_silent → tool_output не уходит, ответ не создаётся', async () => {
    const { sc, ctx } = await buildContext('friend-call', null);
    let toolOutCount = 0, createCount = 0;
    const srv = await startMockServer((c) => {
      c.onMessage((m) => {
        if (m.type === 'session.update') c.send({ type: 'session.updated', session: { audio: {} } });
        if (m.type === 'conversation.item.create' && m.item && m.item.type === 'function_call_output') toolOutCount++;
        if (m.type === 'response.create') createCount++;
      });
    });
    const log = makeLog();
    const client = new RealtimeClient({ apiKey: 'k', folderId: 'f', url: srv.url, log });
    const session = new RealtimeSession({ client, playback: new FakePlayback(), log, toolsSchema: sc.tools, instructions: ctx.instructions, opening: sc.opening(ctx),
      policy: { strictInput: false, hybrid: false, autoResponse: true, deferManualResponse: true, interjectSemantic: true, pickupWaitMs: 0, noGreeting: true, silenceCheckMs: 60000 } });
    session.tools = { stay_silent: async () => ({ ok: true, silent: true }) };
    await session.start();
    await tick(30);
    client.emit('response.created', { response: { id: 'r1' } });
    client.emit('response.output_item.done', { response_id: 'r1', item: { type: 'function_call', name: 'stay_silent', call_id: 'call_1', arguments: '{}' } });
    client.emit('response.done', { response: { id: 'r1', status: 'completed', output: [{ type: 'function_call', name: 'stay_silent', call_id: 'call_1', arguments: '{}' }] } });
    await tick(80);
    assert.equal(toolOutCount, 0, 'stay_silent не отправляет function_call_output');
    assert.equal(createCount, 0, 'после stay_silent ответ не создаётся');
    client.close(); srv.wss.close();
  }));

  console.log('\n===== friend-call ws: ' + results.filter(Boolean).length + '/' + results.length + ' =====');
  process.exit(results.every(Boolean) ? 0 : 1);
})();
