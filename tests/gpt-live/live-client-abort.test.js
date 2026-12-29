'use strict';
/**
 * Регрессия BLOCKER (L3-аудит 25.12.2026): трубку положили во время WebSocket-handshake.
 * Клиент обязан НЕ отправлять session.start, иначе шлюз откроет платную сессию
 * после закрытия звонка. Раньше проверка closed была только после await connect().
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
      const pipe = () => {
        client.pipe(upstream);
        upstream.pipe(client);
      };
      client.on('error', () => {});
      upstream.on('error', () => {});
      setTimeout(pipe, delayMs);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => new Promise((r) => srv.close(r)) }));
  });
}

test('отмена до handshake: session.start не отправляется, платная сессия не открывается', async () => {
  const gw = await startMockGateway();
  const proxy = await delayedProxy(gw.port, 400);
  process.env.GPT_LIVE_URL = 'ws://127.0.0.1:' + proxy.port;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    const p = client.connect(3000).catch((e) => e);
    await new Promise((r) => setTimeout(r, 100));
    client.abort(); // трубку положили до завершения handshake
    await p;
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(gw.stats.sessionStart, 0, 'session.start не должен уйти в шлюз после отмены');
    assert.equal(gw.stats.started, 0, 'session.started не должен прийти');
  } finally {
    delete process.env.GPT_LIVE_URL;
    try { client.hardClose(); } catch (_) {}
    await proxy.close();
    await gw.close();
  }
});
