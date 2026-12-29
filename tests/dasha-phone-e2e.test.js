'use strict';
/**
 * E2E телефонного демона Даши через AudioSocket + мок-шлюз GPT-Live.
 * Реальный PlusVibe и телефония не задействованы.
 *
 * Проверяет путь: UUID → аудио 8k → делегирование → ответ Мимира → commentary → запись файлов.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { startMockGateway } = require('./gpt-live/mock-gateway');
const { encodeFrame, KINDS } = require(path.resolve(__dirname, '../tools/voice-realtime/framer'));

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function waitFor(fn, timeoutMs = 12000, stepMs = 50) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const timer = setInterval(() => {
      let v;
      try { v = fn(); } catch (_) { v = null; }
      if (v) { clearInterval(timer); resolve(v); }
      else if (Date.now() - t0 > timeoutMs) { clearInterval(timer); reject(new Error('waitFor timeout')); }
    }, stepMs);
  });
}

test('демон Даши: AudioSocket → GPT-Live mock → делегирование → Мимир → transcript/meta', async () => {
  const gw = await startMockGateway({ emitDelegation: true });
  const port = await freePort();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dasha-phone-e2e-'));
  const child = spawn(process.execPath, [path.join(ROOT, 'tools/dasha-phone/index.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      GPT_LIVE_URL: gw.url,
      DASHA_LIVE_KEY: 'mock-key',
      DASHA_PHONE_PORT: String(port),
      DASHA_MAX_CALL_SEC: '8',
      DASHA_VOICE: 'marin',
      // Герметично: мост Мимира отвечает офлайн, без БД и LLM.
      VOICE_REALTIME_OFFLINE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });

  try {
    await waitFor(() => /слушает 127\.0\.0\.1:/.test(stdout), 10000);
    const sock = net.createConnection({ host: '127.0.0.1', port });
    await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); });

    // UUID (kind 0x01, 36 байт ASCII) → старт сессии, затем аудио 8 кГц.
    sock.write(encodeFrame(KINDS.UUID_ALT, Buffer.from('11111111-2222-3333-4444-555555555555')));
    await waitFor(() => /session started/.test(stdout), 10000);
    const pcm8 = Buffer.alloc(320 * 10);
    for (let i = 0; i < pcm8.length; i += 2) pcm8.writeInt16LE(400, i);
    for (let k = 0; k < 6; k++) sock.write(encodeFrame(KINDS.AUDIO, pcm8));

    await waitFor(() => gw.stats.audioAfterStart > 0, 8000);

    // Без кадров от Asterisk демон обязан слать тишину: иначе GPT-Live не начинает реплику.
    const beforeSilence = gw.stats.audioAfterStart;
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(gw.stats.audioAfterStart > beforeSilence, 'демон шлёт тишину в GPT-Live, когда Asterisk молчит');

    // Мок шлёт delegation.created сразу на session.started; ждём ответ демона.
    await waitFor(() => {
      const runDirs = fs.existsSync(path.join(ROOT, 'tmp/calls-rt/dasha-phone'))
        ? fs.readdirSync(path.join(ROOT, 'tmp/calls-rt/dasha-phone')).map((n) => path.join(ROOT, 'tmp/calls-rt/dasha-phone', n))
        : [];
      const latest = runDirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (!latest) return null;
      const evFile = path.join(latest, 'events.jsonl');
      if (!fs.existsSync(evFile)) return null;
      const lines = fs.readFileSync(evFile, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
      const start = lines.find((e) => e.type === 'started' && e.t_ms >= 0 && e.model === 'gpt-live-1.2');
      const deleg = lines.find((e) => e.type === 'delegation');
      const commentary = lines.find((e) => e.type === 'delegation_commentary');
      const result = lines.find((e) => e.type === 'mimir_result');
      return (deleg && commentary) ? { lines, deleg, commentary, result } : null;
    }, 15000);

    // Офлайн-заглушка моста не должна уйти в commentary как факт.
    const latest = fs.readdirSync(path.join(ROOT, 'tmp/calls-rt/dasha-phone'))
      .map((n) => path.join(ROOT, 'tmp/calls-rt/dasha-phone', n))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    const ev = fs.readFileSync(path.join(latest, 'events.jsonl'), 'utf8').trim().split('\n')
      .map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
    const res = ev.find((e) => e.type === 'mimir_result');
    assert.ok(res, 'mimir_result записан');
    assert.equal(res.filtered, true, 'офлайн-заглушка должна быть отфильтрована');
    assert.match(res.sent_preview, /данных нет/i, 'в речь уходит нейтральный отказ');
    assert.ok(!/не могу посмотреть/i.test(res.sent_preview || ''), 'заглушка не должна уйти в речь');

    sock.destroy();
  } finally {
    try { child.kill('SIGTERM'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 500));
    try { child.kill('SIGKILL'); } catch (_) {}
    await gw.close();
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch (_) {}
  }
  assert.ok(!/start_failed/.test(stdout + stderr), 'демон не должен падать на старте: ' + stdout + stderr);
});
