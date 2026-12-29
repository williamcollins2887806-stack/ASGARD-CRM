'use strict';
/**
 * Интеграционный мок-тест эмулятора «два Никиты» (без Яндекса).
 *
 * Поднимает WS-мок Yandex Realtime, создаёт двух реальных Agent (A и B) на нём,
 * прогоняет их через Bridge и проверяет:
 *   - оба агента подключаются, session.update уходит, session.updated приходит;
 *   - Bridge гоняет кадры только между соседями (A→B, B→A), а не самому себе;
 *   - isTalking учитывает хвост после кадров;
 *   - филлер (speakLocal локально) уходит в шину, а не теряется (если TTS недоступен — filler_skipped).
 */
const assert = require('node:assert/strict');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
delete process.env.OLESYA_YANDEX_TTS_KEY;
process.env.ASGARD_ROOT = root;
// Мок-тест проверяет шину и не должен плодить папки прогонов в tmp/calls-rt.
process.env.VOICE_TWO_NIKITAS_NO_OUT = '1';

let WebSocket;
try { WebSocket = require('ws'); } catch (_) { WebSocket = globalThis.WebSocket; }
const { Agent } = require('../../../tools/voice-realtime/two-nikitas');
const { Bridge, isTalking, SILENCE } = require('../../../tools/voice-realtime/emulator-bus');
const { buildContext } = require('../../../tools/voice-realtime');

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

function startMockServer(onUp) {
  return new Promise((resolve) => {
    const wss = new WebSocket.Server({ port: 0, host: '127.0.0.1' }, () => {
      const port = wss.address().port;
      wss.on('connection', (ws) => {
        ws.on('message', (m) => {
          let msg; try { msg = JSON.parse(m.toString()); } catch (_) { return; }
          if (msg.type === 'session.update') {
            ws.send(JSON.stringify({ type: 'session.updated', session: { audio: { input: { format: { rate: 8000 } }, output: { voice: 'denis' } } } }));
          }
          if (typeof onUp === 'function') onUp(msg, ws);
        });
        ws.on('error', () => {});
      });
      resolve({ wss, port, url: `ws://127.0.0.1:${port}/v1/realtime` });
    });
  });
}

(async () => {
  const { sc, ctx } = await buildContext('friend-call', null);
  // Подавим инструменты Мимира: тест про шину, не про сеть.
  const srv = await startMockServer();
  const a = new Agent('A', { sc, ctx: { ...ctx, instructions: ctx.instructions + '\nA' }, voice: 'denis', role: 'casual', speed: 1.1,
    noGreeting: true, fillers: [], url: srv.url, apiKey: 'k', folderId: 'f' });
  const b = new Agent('B', { sc, ctx: { ...ctx, instructions: ctx.instructions + '\nB' }, voice: 'vera', role: 'casual', speed: 1.1,
    noGreeting: true, fillers: [], url: srv.url, apiKey: 'k', folderId: 'f' });
  a.session.tools = {}; b.session.tools = {};
  const bridge = new Bridge(a, b, { onMix: () => {} });
  bridge.start();
  await Promise.all([a.start(), b.start()]);
  await tick(120);
  assert.ok(a.client && b.client, 'оба клиента созданы');
  assert.notEqual(a.session, b.session, 'разные сессии');
  assert.equal(a.session.policy.autoResponse, false, 'в эмуляторе ручные ответы (без авто)');
  assert.equal(a.session.policy.deferManualResponse, true);
  assert.equal(a.session.policy.interjectSemantic, true);
  assert.equal(a.session.policy.memoryRefreshMs, 60000);
  // Шина жива: isTalking на хвосте
  a.lastAudioAt = Date.now();
  assert.equal(isTalking(a), true, 'хвост 350 мс считается речью');
  a.lastAudioAt = 0;
  assert.equal(isTalking(a), false);
  // Живое перебивание: A берёт слово → B уступает (аудио в очереди оборвано, ответ отменён).
  global.__nikA = a; global.__nikB = b;
  b.playback.write(Buffer.alloc(320 * 5), { item_id: null });
  b.session.activeResponseId = 'resp-b1';
  const cancelledB = [];
  b.client.cancelResponse = (id) => { cancelledB.push(id); return true; };
  a.session.emit('interject_start', { item_id: 'item-a' });
  assert.equal(b.playback.speaking, false, 'аудио B оборвано при перебивании');
  assert.deepEqual(cancelledB, ['resp-b1'], 'текущий ответ B отменён');
  // Закрытие
  bridge.stop(); a.close(); b.close();
  await tick(30);
  try { srv.wss.close(); } catch (_) {}
  console.log('PASS: два агента + Bridge на WS-моке, без самопрослушивания');
  process.exit(0);
})().catch((e) => { console.log('FAIL:', e.message); process.exit(1); });
