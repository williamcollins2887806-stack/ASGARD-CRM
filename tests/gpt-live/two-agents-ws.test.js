'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startMockGateway } = require('./mock-gateway');
const { LiveClient, buildSessionStart, CHUNK_BYTES } = require(path.resolve(__dirname, '../../tools/gpt-live/live-client'));

function runCli(args, env, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.resolve(__dirname, '../../tools/gpt-live/two-agents.js'),
      ...args,
    ], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('таймаут CLI'));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

test('мок отвергает лишнее поле session.start', async () => {
  const gw = await startMockGateway();
  const WebSocket = require('ws');
  try {
    const err = await new Promise((resolve, reject) => {
      const ws = new WebSocket(gw.url + '?model=gpt-live-1.2');
      const timer = setTimeout(() => reject(new Error('нет ответа мока')), 4000);
      ws.on('open', () => {
        const start = buildSessionStart({ instructions: 'тест', voice: 'marin' });
        start.session.speech_eagerness = 'high';
        ws.send(JSON.stringify(start));
      });
      ws.on('message', (raw) => {
        const ev = JSON.parse(raw.toString());
        if (ev.type === 'error') {
          clearTimeout(timer);
          ws.close();
          resolve(ev.error);
        }
      });
      ws.on('error', reject);
    });
    assert.equal(err.code, 'realtime_param_unsupported');
  } finally {
    await gw.close();
  }
});

test('клиент отвергает чанк больше 5 секунд', async () => {
  const gw = await startMockGateway();
  process.env.GPT_LIVE_URL = gw.url;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    await client.connect(4000);
    const tooBig = Buffer.alloc(24000 * 2 * 5 + 2);
    assert.equal(client._sendAudio(tooBig), false);
    await client.close();
  } finally {
    delete process.env.GPT_LIVE_URL;
    client.hardClose();
    await gw.close();
  }
});

test('клиент не шлёт аудио до session.started и режет поток на 100 мс', async () => {
  const gw = await startMockGateway();
  process.env.GPT_LIVE_URL = gw.url;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    const early = client.appendAudio(Buffer.alloc(960));
    assert.equal(early, false);
    assert.equal(client.droppedBeforeStart, 1);
    await client.connect(4000);
    assert.equal(client.model, 'gpt-live-1.2');
    for (let i = 0; i < 5; i++) client.appendAudio(Buffer.alloc(960, 1));
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(gw.stats.audioBeforeStart, 0);
    assert.ok(gw.stats.chunks.includes(CHUNK_BYTES), 'ожидали чанк 100 мс = ' + CHUNK_BYTES);
    await client.close();
  } finally {
    delete process.env.GPT_LIVE_URL;
    client.hardClose();
    await gw.close();
  }
});

test('клиент падает, если шлюз открыл не gpt-live-1.2', async () => {
  const gw = await startMockGateway({ startedModel: 'gpt-live-1' });
  process.env.GPT_LIVE_URL = gw.url;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    await assert.rejects(() => client.connect(4000), /gpt-live-1/);
  } finally {
    delete process.env.GPT_LIVE_URL;
    client.hardClose();
    await gw.close();
  }
});

test('без ответа на делегирование сессия не продолжает речь', async () => {
  const gw = await startMockGateway({ emitDelegation: true });
  process.env.GPT_LIVE_URL = gw.url;
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  try {
    let heard = 0;
    client.on('audio', () => { heard += 1; });
    client.on('delegation', () => {});
    await client.connect(4000);
    const afterGreet = heard;
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(heard, afterGreet, 'без commentary шлюз молчит');
    client.answerDelegation('pvdel_mock_1', 'ответь сама');
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(heard > afterGreet, 'после ответа с живым id речь продолжается');
    await client.close();
  } finally {
    delete process.env.GPT_LIVE_URL;
    client.hardClose();
    await gw.close();
  }
});

test('клиент отвечает на делегирование живым id', async () => {
  const gw = await startMockGateway({ emitDelegation: true });
  const client = new LiveClient({ apiKey: 'mock', voice: 'marin', instructions: 'тест' });
  process.env.GPT_LIVE_URL = gw.url;
  try {
    const seen = [];
    client.on('delegation', (d) => {
      seen.push(d.id);
      client.answerDelegation(d.id, 'ответь сама');
    });
    await client.connect(4000);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(seen, ['pvdel_mock_1']);
    await client.close();
  } finally {
    delete process.env.GPT_LIVE_URL;
    client.hardClose();
    await gw.close();
  }
});

test('два агента на моке: старт до шины, транскрипт из дельт, WAV 24 кГц', async () => {
  const gw = await startMockGateway();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gptlive-mock-'));
  try {
    const result = await runCli(['--seconds', '2'], {
      GPT_LIVE_URL: gw.url,
      GPT_LIVE_TWO_DIR: outDir,
      PLUSVIBE_API_KEY: '',
    });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    const meta = JSON.parse(result.stdout);
    assert.equal(meta.model, 'gpt-live-1.2');
    assert.equal(meta.model_a, 'gpt-live-1.2');
    assert.equal(meta.model_b, 'gpt-live-1.2');
    assert.equal(meta.model_confirmed.A, true);
    assert.equal(meta.model_confirmed.B, true);
    assert.equal(meta.close_unconfirmed.A, false);
    assert.equal(meta.close_unconfirmed.B, false);
    assert.equal(meta.agents.A.voice, 'marin');
    assert.equal(meta.agents.B.voice, 'meridian');
    assert.equal(meta.dropped_before_start.A, 0);
    assert.equal(meta.dropped_before_start.B, 0);
    assert.equal(gw.stats.audioBeforeStart, 0);
    const wav = fs.readFileSync(path.join(outDir, 'audio.wav'));
    assert.ok(wav.length > 44);
    assert.equal(wav.readUInt32LE(24), 24000);
    const transcript = fs.readFileSync(path.join(outDir, 'transcript.txt'), 'utf8');
    assert.match(transcript, /Даша/);
    assert.match(transcript, /Никита/);
    const pcmBytes = wav.length - 44;
    const seconds = pcmBytes / 48000;
    assert.ok(seconds >= 1.6 && seconds <= 2.6, 'длительность WAV ' + seconds.toFixed(2) + ' с, ждали около 2 с разговора');
  } finally {
    await gw.close();
  }
});

test('без --live и без мока CLI не открывает PlusVibe', async () => {
  const result = await runCli(['--seconds', '1'], {
    GPT_LIVE_URL: '',
    PLUSVIBE_API_KEY: 'should-not-be-used',
  });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--live/);
});
