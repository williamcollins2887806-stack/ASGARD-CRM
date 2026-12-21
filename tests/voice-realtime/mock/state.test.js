'use strict';
/** Mock-тесты state machine RealtimeSession (без сети). */
const assert = require('assert');
const EventEmitter = require('events');
const { RealtimeSession, DNC_RE, VOICEMAIL_RE } = require('../../../tools/voice-realtime/state');

class FakeClient extends EventEmitter {
  constructor() { super(); this.sent = []; this.closed = false; this.connectCalls = 0; }
  async connect() { this.connectCalls++; this.emit('open'); }
  updateSession(s) { this.sent.push({ type: 'session.update', s }); this.emit('session.updated', { session: { audio: {} } }); }
  appendAudio(p) { this.sent.push({ type: 'append', len: p.length }); return true; }
  sendUserText(t) { this.sent.push({ type: 'user_text', t }); return true; }
  createResponse(o) { this.sent.push({ type: 'response.create', o }); return true; }
  sendToolOutput(callId, out) { this.sent.push({ type: 'tool_output', callId, out }); return true; }
  sendSystemTrigger(t) { this.sent.push({ type: 'system', t }); return true; }
  truncate(itemId, ci, ms) { this.sent.push({ type: 'truncate', itemId, ci, ms }); return true; }
  close() { this.closed = true; this.emit('close', { code: 1000 }); }
  hardClose() { this.closed = true; }
  respond(id, text) {
    this.emit('response.created', { response: { id } });
    this.emit('response.output_item.added', { item: { id: 'item_' + id, type: 'message', role: 'assistant' } });
    this.emit('response.content_part.added', { item_id: 'item_' + id, content_index: 1 });
    this.emit('response.output_text.delta', { response_id: id, delta: text });
    this.emit('response.output_audio.delta', { response_id: id, delta: Buffer.alloc(160).toString('base64') });
    this.emit('response.done', { response: { id, status: 'completed', output: [] } });
  }
}

class FakePlayback {
  constructor() { this.stopped = []; this.speaking = false; }
  softStop(ms) { this.stopped.push(ms); return { boundary: true, fadeMs: 40, playedMs: 400, playedFrames: 20 }; }
  waitDrain() { return Promise.resolve(true); }
  close() {}
}

function makeLog() {
  return {
    events: [], bugs: [], transcriptLines: [],
    sid: 'test', callId: 'c',
    event(name, data, opts) { this.events.push({ name, ...data }); },
    raw() {},
    bug(code, detail) { this.bugs.push({ code, detail }); },
    transcript() {},
    audioOut() {}, audioIn() {}, finalize(m) { return m || {}; },
    getDir() { return '/tmp'; },
  };
}

function newSession(opts = {}) {
  const client = new FakeClient();
  const playback = new FakePlayback();
  const log = makeLog();
  const tools = opts.tools || {};
  const s = new RealtimeSession({
    client, playback, log, tools, toolsSchema: [],
    instructions: 'test', opening: 'Здравствуйте!',
    policy: Object.assign({ silenceCheckMs: 60000, autoResponseFallbackMs: 50, requestTimeoutMs: 500, cancelTimeoutMs: 300 }, opts.policy || {}),
    onEnded: opts.onEnded || (() => {}),
  });
  return { s, client, playback, log };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function test(name, fn) {
  try { await fn(); console.log('PASS:', name); return true; }
  catch (e) { console.log('FAIL:', name, '-', e.message); return false; }
}

(async () => {
  const results = [];
  results.push(await test('отказ авторизации останавливает повторы подключения', async () => {
    const { s, client } = newSession();
    await s.start();
    client.emit('error', { error: { code: 'invalid_credentials' } });
    assert.ok(s.ended && client.closed && !s.reconnectTimer);
  }));
  results.push(await test('пятый раунд запрещён до следующей реплики', async () => {
    let calls = 0;
    const { s, client } = newSession({ tools: { read: () => { calls++; return { ok:true }; } } });
    for (let n=1;n<=6;n++) {
      if (n===6) client.emit('conversation.item.input_audio_transcription.completed', { transcript:'Продолжайте' });
      const id = `r${n}`;
      client.emit('response.created', { response: { id } });
      client.emit('response.done', { response: { id, status:'completed', output:[{type:'function_call',name:'read',call_id:`c${n}`,arguments:'{}'}] } });
      await tick();
      assert.strictEqual(calls, n===6 ? 5 : Math.min(n,4));
    }
    s._clearAllTimers();
  }));
  for (const status of ['cancelled', 'failed', 'incomplete', undefined]) {
    results.push(await test(`незавершённый ответ (${status}) не запускает накопленную операцию`, async () => {
      let calls = 0;
      const { s, client } = newSession({ tools: { decide: () => { calls++; return { ok: true }; } } });
      const item = { type: 'function_call', name: 'decide', call_id: 'a', arguments: '{}' };
      client.emit('response.created', { response: { id: 'r' } });
      client.emit('response.output_item.done', { response_id: 'r', item });
      client.emit('response.done', { response: { id: 'r', status, output: [item] } });
      await tick(); s._clearAllTimers();
      assert.strictEqual(calls, 0);
    }));
  }
  results.push(await test('частичный отказ CRM сохраняет результат по счетам и не считается успехом', async () => {
    const result = { ok: false, results: [{ id: 1, ok: true }, { id: 2, ok: false }] };
    const { s, client, log } = newSession({ tools: { decide: () => result } });
    client.emit('response.created', { response: { id: 'r' } });
    client.emit('response.done', { response: { id: 'r', status: 'completed', output: [{ type: 'function_call', call_id: 'a', name: 'decide', arguments: '{}' }] } });
    await tick(); s._clearAllTimers();
    assert.strictEqual(s.stats.toolErrors, 1);
    assert.strictEqual(log.events.find(e => e.name === 'tool_result').ok, false);
    assert.deepStrictEqual(client.sent.find(e => e.type === 'tool_output').out.results, result.results);
  }));

  results.push(await test('start: ждём session.updated → greeting → один response.create', async () => {
    const { s, client } = newSession();
    await s.start();
    assert.ok(client.sent.some((x) => x.type === 'session.update'));
    assert.ok(client.sent.some((x) => x.type === 'response.create'));
    assert.strictEqual(client.sent.filter((x) => x.type === 'response.create').length, 1);
    assert.strictEqual(s.state, 'greeting');
    client.respond('r1', 'Здравствуйте!');
    assert.strictEqual(s.state, 'idle');
  }));

  results.push(await test('active response: второй response.create коалесцируется, не дублируется', async () => {
    const { s, client } = newSession();
    await s.start();
    // В тестовом FakeClient session.updated пришёл синхронно, response.created ещё не пришёл —
    // сработал fallback таймер? Проверим, что пока ждём response.created, повтор не шлётся.
    const n0 = client.sent.filter((x) => x.type === 'response.create').length;
    client.emit('response.created', { response: { id: 'rX' } });
    const n1 = client.sent.filter((x) => x.type === 'response.create').length;
    s.manualResponse({});
    assert.strictEqual(client.sent.filter((x) => x.type === 'response.create').length, n1, 'пока активен — не шлём');
    assert.ok(s.pendingTrigger);
    // pendingTrigger ждёт response.done; проверим, что приходит ровно один новый create
    client.emit('response.output_text.delta', { response_id: 'rX', delta: 'ok' });
    client.emit('response.done', { response: { id: 'rX', status: 'completed', output: [] } });
    await tick(10);
    assert.strictEqual(client.sent.filter((x) => x.type === 'response.create').length, n1 + 1, 'после done — отправлен pending');
    // завершаем отложенный ответ, чтобы не осталось таймера
    client.emit('response.created', { response: { id: 'rY' } });
    client.emit('response.done', { response: { id: 'rY', status: 'completed', output: [] } });
  }));

  results.push(await test('function calling: только после response.done; несколько tool; output + один response.create', async () => {
    const { s, client } = newSession({ tools: {
      get_invoice_queue: async () => ({ ok: true, items: [{ id: 1 }] }),
      approve_invoices: async (a) => ({ ok: true, ps: a.payment_source }),
    } });
    await s.start();
    client.emit('response.created', { response: { id: 'r2' } });
    client.emit('response.function_call_arguments.done', { call_id: 'c1', name: 'get_invoice_queue', arguments: '{}' });
    // ещё не response.done → инструмент не должен выполниться
    assert.strictEqual(client.sent.filter((x) => x.type === 'tool_output').length, 0);
    client.emit('response.output_item.done', { item: { type: 'function_call', call_id: 'c1', name: 'get_invoice_queue', arguments: '{}' } });
    client.emit('response.output_item.done', { item: { type: 'function_call', call_id: 'c2', name: 'approve_invoices', arguments: '{"ids":[1],"payment_source":"obs"}' } });
    client.emit('response.done', { response: { id: 'r2', status: 'completed', output: [] } });
    await tick(20);
    const outs = client.sent.filter((x) => x.type === 'tool_output');
    assert.strictEqual(outs.length, 2);
    assert.ok(outs.some((x) => x.callId === 'c1'));
    assert.ok(outs.some((x) => x.callId === 'c2' && x.out.ok));
    const rc = client.sent.filter((x) => x.type === 'response.create');
    assert.ok(rc.length >= 2, 'один response.create после tool');
    assert.strictEqual(s.state, 'awaiting_tool_response');
  }));

  results.push(await test('tool error доходит до модели; таймаут tool', async () => {
    const { s, client, log } = newSession({ tools: {
      fail_tool: async () => ({ ok: false, error: '409 счёт уже оплачен' }),
      slow_tool: () => new Promise((r) => setTimeout(() => r({ ok: true }), 1000)),
    }, policy: { toolTimeoutMs: 30 } });
    await s.start();
    client.emit('response.created', { response: { id: 'r3' } });
    client.emit('response.output_item.done', { item: { type: 'function_call', call_id: 'c3', name: 'fail_tool', arguments: '{}' } });
    client.emit('response.output_item.done', { item: { type: 'function_call', call_id: 'c4', name: 'slow_tool', arguments: '{}' } });
    client.emit('response.done', { response: { id: 'r3', status: 'completed', output: [] } });
    await tick(80);
    const outs = client.sent.filter((x) => x.type === 'tool_output');
    assert.strictEqual(outs.length, 2);
    assert.ok(outs.find((x) => x.callId === 'c3').out.error.includes('409'));
    assert.ok(/timeout/.test(outs.find((x) => x.callId === 'c4').out.error));
    assert.ok(log.bugs.some((b) => b.code === 'BUG_TOOL_ERROR'));
  }));

  results.push(await test('barge: local barge → softStop + truncate + cancelling → idle', async () => {
    const { s, client, playback, log } = newSession();
    await s.start();
    client.emit('response.created', { response: { id: 'r4' } });
    client.emit('response.output_item.added', { item: { id: 'item_4', type: 'message', role: 'assistant' } });
    client.emit('response.content_part.added', { item_id: 'item_4', content_index: 1 });
    client.emit('response.output_audio.delta',{response_id:'r4',item_id:'item_4',delta:Buffer.alloc(48000).toString('base64')});
    s.notifyLocalBarge({ detectMs: 150, rms: 4000, echoResidual: 100, doubleTalk: true });
    assert.strictEqual(playback.stopped.length, 1);
    const tr = client.sent.find((x) => x.type === 'truncate');
    assert.ok(tr, 'truncate отправлен');
    assert.strictEqual(tr.itemId, 'item_4');
    assert.strictEqual(tr.ci, 1);
    assert.ok(tr.ms >= 400);
    assert.strictEqual(s.state, 'cancelling');
    client.emit('response.done', { response: { id: 'r4', status: 'cancelled', output: [] } });
    assert.strictEqual(s.state, 'idle');
    assert.strictEqual(s.stats.bargeCount, 1);
  }));

  results.push(await test('late deltas после cancel игнорируются', async () => {
    const { s, client, playback } = newSession();
    await s.start();
    client.emit('response.created', { response: { id: 'r5' } });
    s.notifyLocalBarge({ detectMs: 100, rms: 4000, echoResidual: 100, doubleTalk: true });
    let audioOut = 0;
    s.on('audio_out_24k', () => audioOut++);
    client.emit('response.output_audio.delta', { response_id: 'r5', delta: Buffer.alloc(160).toString('base64') });
    assert.strictEqual(audioOut, 0, 'после barge звук не подаём');
    assert.ok(playback.stopped.length === 1);
  }));

  results.push(await test('double response.created → BUG_DOUBLE_RESPONSE', async () => {
    const { s, client, log } = newSession();
    await s.start();
    client.emit('response.created', { response: { id: 'r6' } });
    client.emit('response.created', { response: { id: 'r7' } });
    assert.ok(log.bugs.some((b) => b.code === 'BUG_DOUBLE_RESPONSE'));
  }));

  results.push(await test('DNC и автоответчик → фраза + end', async () => {
    assert.equal(DNC_RE.test('Мне звоните завтра'),false);
    assert.equal(DNC_RE.test('Не звони мне'),true);
    for (const [re, text, evName] of [[DNC_RE, 'Не звоните сюда больше', 'dnc_detected'], [VOICEMAIL_RE, 'Оставьте сообщение после сигнала', 'voicemail_detected']]) {
      assert.ok(re.test(text), text);
      const { s, client, log } = newSession();
      await s.start();
      client.emit('response.created', { response: { id: 'r8' } });
      client.emit('response.done', { response: { id: 'r8', status: 'completed', output: [] } });
      client.emit('conversation.item.input_audio_transcription.completed', { transcript: text });
      assert.ok(log.events.some((e) => e.name === evName), evName);
      assert.ok(s.ending);
      await tick(); // локальная фраза завершается после waitDrain, без вымышленного response.done
      assert.ok(s.ended && client.closed);
    }
  }));

  results.push(await test('пустой транскрипт → BUG_EMPTY_TRANSCRIPT', async () => {
    const { s, client, log } = newSession();
    await s.start();
    client.emit('conversation.item.input_audio_transcription.completed', { transcript: '' });
    assert.ok(log.bugs.some((b) => b.code === 'BUG_EMPTY_TRANSCRIPT'));
  }));

  results.push(await test('response.done failed → idle без падения', async () => {
    const { s, client } = newSession();
    await s.start();
    client.emit('response.created', { response: { id: 'r10' } });
    client.emit('response.done', { response: { id: 'r10', status: 'failed', output: [] } });
    assert.strictEqual(s.state, 'idle');
  }));

  results.push(await test('reconnect: обрыв WS → backoff → connect; greeting снова', async () => {
    const { s, client, log } = newSession({ policy: { reconnectBackoffMs: [10], sessionUpdatedTimeoutMs: 200 } });
    await s.start();
    client.emit('response.created', { response: { id: 'r11' } });
    client.emit('close', { code: 1006, reason: 'abnormal' });
    assert.strictEqual(s.state, 'reconnecting');
    assert.ok(log.bugs.some((b) => b.code === 'BUG_RECONNECT'));
    await tick(60);
    assert.ok(client.connectCalls >= 2, 'переподключился');
  }));

  results.push(await test('end_call: ждём response.done, дренаж, ended', async () => {
    const { s, client } = newSession();
    let ended = false;
    s.onEnded = () => { ended = true; };
    await s.start();
    client.respond('r12', 'Хорошо, до свидания!');
    s.beginEnd('test');
    await tick(30);
    assert.ok(ended);
    assert.strictEqual(s.state, 'ended');
  }));

  results.push(await test('10 параллельных сессий независимы', async () => {
    const arr = Array.from({ length: 10 }, () => newSession());
    await Promise.all(arr.map((x) => x.s.start()));
    for (let i = 0; i < arr.length; i++) arr[i].client.respond('r' + i, 'ответ ' + i);
    for (let i = 0; i < arr.length; i++) assert.strictEqual(arr[i].s.state, 'idle');
    const logs = arr.map((x) => x.log.events.length);
    assert.ok(logs.every((n) => n > 0));
  }));

  results.push(await test('разрыв до session.updated → таймаут → переподключение без приветствия-дубля', async () => {
    const { s, client, log } = newSession({ policy: { reconnectBackoffMs: [10], sessionUpdatedTimeoutMs: 40 } });
    // Сервер не отвечает session.updated: имитируем зависший session.update.
    client.updateSession = (x) => { client.sent.push({ type: 'session.update', s: x }); };
    await s.start();
    assert.strictEqual(s.state, 'awaiting_session_updated');
    await tick(80);
    assert.ok(log.events.some((e) => e.name === 'session_updated_timeout'), JSON.stringify(log.events.map(e => e.name)));
    assert.ok(client.connectCalls >= 2, 'переподключился после таймаута');
    // Приветствие не ушло, пока не пришёл session.updated: ни одного response.create.
    assert.strictEqual(client.sent.filter((x) => x.type === 'response.create').length, 0);
    assert.ok(!log.events.some((e) => e.name === 'greeting_sent'), 'приветствие без session.updated');
    s._clearAllTimers();
  }));

  results.push(await test('разрыв после tool output: sendToolOutput=false → reconnect, без повторной операции', async () => {
    let calls = 0;
    const { s, client, log } = newSession({ tools: { read: () => { calls++; return { ok: true }; } },
      policy: { reconnectBackoffMs: [10], sessionUpdatedTimeoutMs: 200 } });
    client.sendToolOutput = () => false;
    await s.start();
    client.emit('response.created', { response: { id: 'r20' } });
    client.emit('response.done', { response: { id: 'r20', status: 'completed', output: [{ type: 'function_call', call_id: 'c20', name: 'read', arguments: '{}' }] } });
    await tick(30);
    assert.strictEqual(calls, 1, 'операция выполнена ровно один раз');
    assert.ok(log.events.some((e) => e.name === 'tool_output_failed'), JSON.stringify(log.events.map(e => e.name)));
    assert.ok(client.connectCalls >= 2, 'переподключился');
    s._clearAllTimers();
  }));

  const failed = results.filter((r) => !r).length;
  console.log('\nRESULTS: passed=' + (results.length - failed) + ' failed=' + failed);
  process.exit(failed ? 1 : 0);
})();
