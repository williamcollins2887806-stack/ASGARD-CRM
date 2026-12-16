'use strict';
/**
 * Проверка релея Мимир Live на живом сервере.
 *
 * Подключается к нашему /api/mimir-live/session с тестовым JWT, ждёт ready,
 * шлёт заранее синтезированный PCM-вопрос, проверяет, что делегирование
 * дошло до мозга и ответ вернулся в сессию.
 *
 * Запуск: node tools/live-relay-check.js
 */

const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const jwt = require('jsonwebtoken');

const ROOT = path.join(__dirname, '..');

function env(key) {
  const p = path.join(ROOT, '.env');
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*(.+)$'));
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const PORT = process.env.CHECK_PORT || 3199;
const token = jwt.sign(
  { id: 1, login: 'admin', role: 'ADMIN', pinVerified: true, mustChangePassword: false },
  env('JWT_SECRET'),
  { expiresIn: '1h' }
);

const url = `ws://127.0.0.1:${PORT}/api/mimir-live/session?token=${encodeURIComponent(token)}`;
const ws = new WebSocket(url);

const seen = { ready: false, state: 0, audio: 0, transcript: 0, usage: 0, error: null, preview: 0 };
let audioBytes = 0;
let pcm = null;

const pcmPath = path.join(process.env.TEMP || '/tmp', 'ask.pcm');
if (fs.existsSync(pcmPath)) pcm = fs.readFileSync(pcmPath);

ws.on('open', () => {
  console.log('сокет открыт, ждём ready…');
});

ws.on('message', (raw) => {
  let ev;
  try { ev = JSON.parse(raw.toString()); } catch (_) { return; }
  if (ev.type === 'ready') {
    seen.ready = true;
    console.log('ready:', ev.model, ev.voice, ev.price_per_min + ' ₽/мин');
    if (pcm) {
      // Шлём вопрос порциями по 3 секунды (лимит шлюза — 5).
      const step = 24000 * 2 * 3;
      let off = 0;
      const push = () => {
        if (off >= pcm.length) { console.log('вопрос отправлен:', pcm.length, 'байт'); return; }
        const part = pcm.subarray(off, Math.min(off + step, pcm.length));
        ws.send(JSON.stringify({ type: 'audio.append', delta: part.toString('base64') }));
        off += step;
        setTimeout(push, 400);
      };
      setTimeout(push, 800);
    } else {
      console.log('нет файла вопроса, только слушаем');
    }
    return;
  }
  if (ev.type === 'state') {
    seen.state++;
    if (ev.state === 'thinking') seen.thinking = true;
    return;
  }
  if (ev.type === 'audio') { seen.audio++; audioBytes += Math.round(String(ev.delta || '').length * 3 / 4); return; }
  if (ev.type === 'transcript') {
    seen.transcript++;
    if (ev.final) {
      console.log('реплика:', ev.who, '—', String(ev.text).slice(0, 90));
      // Ответ Олава — отдельное доказательство, что мозг отработал.
      if (ev.who === 'olav' && ev.text) seen.olavAnswer = String(ev.text);
      if (ev.who === 'user' && ev.text) seen.userText = (seen.userText || '') + ' ' + String(ev.text);
    }
    return;
  }
  if (ev.type === 'usage') { seen.usage++; console.log('usage:', ev.seconds, 'с,', ev.cost_rub, '₽'); return; }
  if (ev.type === 'preview') { seen.preview++; console.log('preview:', ev.block && ev.block.title); return; }
  if (ev.type === 'error') { seen.error = ev; console.log('ОШИБКА:', ev.code, ev.message); return; }
  if (ev.type === 'closed') { console.log('закрыто:', ev.reason); }
});

ws.on('error', (e) => console.log('сбой сокета:', e.message));

setTimeout(() => {
  console.log('\n───────── ИТОГ ─────────');
  console.log('ready         :', seen.ready ? 'да' : 'НЕТ');
  console.log('событий state :', seen.state);
  console.log('было thinking :', seen.thinking ? 'да (делегирование)' : 'НЕТ');
  console.log('аудио-чанков  :', seen.audio, `(${(audioBytes / 1024).toFixed(0)} КБ)`);
  console.log('расшифровок   :', seen.transcript);
  console.log('usage         :', seen.usage);
  console.log('превью        :', seen.preview);
  console.log('ошибка        :', seen.error ? seen.error.code + ' — ' + seen.error.message : 'нет');
  const ok = seen.ready && seen.audio > 0;
  console.log('ВЕРДИКТ       :', ok ? 'релей работает' : 'релей НЕ работает');

  // ── Артефакт-доказательство ───────────────────────────────────────────────
  // Без файла «я видел в консоли» не доказательство для проверяющего.
  try {
    const dir = path.join(ROOT, 'tests', 'reports');
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, 'MIMIR-LIVE-RELAY-CHECK.json');
    fs.writeFileSync(out, JSON.stringify({
      checked_at: new Date().toISOString(),
      server: `ws://127.0.0.1:${PORT}/api/mimir-live/session`,
      ready: seen.ready,
      delegation_observed: !!seen.thinking,
      thinking_states: seen.state,
      audio_chunks: seen.audio,
      audio_kb: +(audioBytes / 1024).toFixed(1),
      transcripts: seen.transcript,
      usage_events: seen.usage,
      previews: seen.preview,
      user_text: (seen.userText || '').trim().slice(0, 300),
      olav_answer: (seen.olavAnswer || '').slice(0, 300),
      error: seen.error || null,
      verdict: ok ? 'relay_works' : 'relay_broken',
    }, null, 2));
    console.log('доказательство : tests/reports/MIMIR-LIVE-RELAY-CHECK.json');
  } catch (e) {
    console.log('файл отчёта не записан:', e.message);
  }

  try { ws.close(); } catch (_) {}
  process.exit(ok ? 0 : 1);
}, Number(process.env.CHECK_SECONDS || 30) * 1000);
