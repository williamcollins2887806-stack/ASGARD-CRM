'use strict';
/**
 * Регрессия graceful-close: штатное закрытие открытой сессии отправляет
 * session.close, а закрытие во время handshake отменяется без session.start.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const { startMockGateway } = require('./mock-gateway');
const { LiveClient } = require(path.resolve(__dirname, '../../tools/gpt-live/live-client'));

function delayedProxy(targetPort, delayMs) {
  return new Promise((resolve) => {
    const srv = net.createServer((client) => {
      const upstream = net.createConnection({ host: '127.0.0.1', port: targetPort });
      const pipe = () => { client.pipe(upstream); upstream.pipe(client); };
      client.on('error', () => {});
      upstream.on('error', () => {});
      setTimeout(pipe, delayMs);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => new Promise((r) => srv.close(r)) }));
  });
}

test('shutdown открытой сессии шлёт session.close (graceful)', async () => {
  const gw = await startMockGateway();
  process.env.GPT_LIVE_URL = gw.url;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    await client.connect(4000);
    await client.shutdown();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(gw.stats.closed, 1, 'session.close должен уйти в шлюз');
  } finally {
    delete process.env.GPT_LIVE_URL;
    try { client.hardClose(); } catch (_) {}
    await gw.close();
  }
});

test('shutdown во время handshake отменяет подключение без session.start', async () => {
  const gw = await startMockGateway();
  const proxy = await delayedProxy(gw.port, 400);
  process.env.GPT_LIVE_URL = 'ws://127.0.0.1:' + proxy.port;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    const p = client.connect(3000).catch((e) => e);
    await new Promise((r) => setTimeout(r, 100));
    await client.shutdown();
    await p;
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(gw.stats.sessionStart, 0, 'session.start не должен уйти после shutdown');
  } finally {
    delete process.env.GPT_LIVE_URL;
    try { client.hardClose(); } catch (_) {}
    await proxy.close();
    await gw.close();
  }
});
