'use strict';
/**
 * Регрессия: звонок закрылся (peer_close) до того, как шлюз прислал session.started.
 * Демон не должен открывать платную сессию GPT-Live после закрытия трубки
 * (инцидент 25.12.2026, заход 14:35:12: started пришёл через 2,5 с после close).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { startMockGateway } = require('./gpt-live/mock-gateway');
const { encodeFrame, KINDS } = require(path.resolve(__dirname, '../tools/voice-realtime/framer'));

const ROOT = path.resolve(__dirname, '..');
const OUT_BASE = path.join(ROOT, 'tmp/calls-rt/dasha-phone');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function waitFor(fn, timeoutMs = 10000, stepMs = 50) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      let v; try { v = fn(); } catch (_) { v = null; }
      if (v) { clearInterval(timer); resolve(v); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')); }
    }, stepMs);
  });
}

function runForUuid(uuidHex) {
  if (!fs.existsSync(OUT_BASE)) return null;
  for (const n of fs.readdirSync(OUT_BASE)) {
    const dir = path.join(OUT_BASE, n);
    const f = path.join(dir, 'events.jsonl');
    if (!fs.existsSync(f)) continue;
    if (fs.readFileSync(f, 'utf8').includes(uuidHex)) return dir;
  }
  return null;
}

test('демон Даши: закрытие трубки до session.started не оставляет открытую сессию GPT-Live', async () => {
  const gw = await startMockGateway({ startDelayMs: 1500 });
  const port = await freePort();
  const UUID_HEX = '22222222333344445555666666666666';
  const child = spawn(process.execPath, [path.join(ROOT, 'tools/dasha-phone/index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      GPT_LIVE_URL: gw.url,
      DASHA_LIVE_KEY: 'mock-key',
      DASHA_PHONE_PORT: String(port),
      DASHA_MAX_CALL_SEC: '20',
      VOICE_REALTIME_OFFLINE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });

  try {
    await waitFor(() => /слушает 127\.0\.0\.1:/.test(stdout), 8000);
    const sock = net.createConnection({ host: '127.0.0.1', port });
    await new Promise((r) => sock.once('connect', r));
    sock.write(encodeFrame(KINDS.UUID_ALT, Buffer.from('22222222-3333-4444-5555-666666666666')));
    // Трубку положили до того, как шлюз успел прислать session.started (задержка 1,5 с).
    await new Promise((r) => setTimeout(r, 200));
    sock.destroy();

    // Даём шлюзу время прислать отложенный session.started (если демон не закрыл сокет).
    await new Promise((r) => setTimeout(r, 2600));

    const run = runForUuid(UUID_HEX);
    assert.ok(run, 'демон создал каталог прогона для этого UUID');
    const ev = fs.readFileSync(path.join(run, 'events.jsonl'), 'utf8').trim().split('\n')
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    assert.ok(ev.some((e) => e.type === 'audio_socket_close'), 'закрытие зафиксировано');
    assert.ok(!ev.some((e) => e.type === 'started'), 'после закрытия трубки сессия не должна считаться стартовавшей: ' + JSON.stringify(ev));
    assert.equal(gw.stats.started, 0, 'шлюз не должен был прислать session.started (сокет уже закрыт демоном)');
  } finally {
    try { child.kill('SIGKILL'); } catch (_) {}
    await gw.close();
  }
});
