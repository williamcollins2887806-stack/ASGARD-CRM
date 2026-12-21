'use strict';
/**
 * Отчёт по звонку голосового ИИ-агента (realtime):
 *   node tools/voice-realtime/report.js <sid|last>
 *   node tools/voice-realtime/report.js --all  → tests/reports/VOICE-REALTIME-QUALITY.md
 * Строит report.md: таймлайн, метрики first_audio/detect→stop, BUG_*-флаги, quality_score (0–100), вердикт.
 */

const fs = require('fs');
const path = require('path');

const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..', '..');
const CALLS_DIR = path.join(ROOT, 'tmp', 'calls-rt');
const JSONL = path.join(ROOT, 'tmp', 'olesya-calls-rt.jsonl');

const PENALTY = {
  BUG_LONG_FIRST_AUDIO: 10,
  BUG_BARGE_OVER_400MS: 10,
  BUG_ECHO_BARGE: 10,
  BUG_DOUBLE_RESPONSE: 15,
  BUG_ACTIVE_RESPONSE: 10,
  BUG_LOST_USER_TURN: 10,
  BUG_TOOL_ERROR: 15,
  BUG_EMPTY_TRANSCRIPT: 10,
  BUG_TRUNCATE_FALLBACK: 5,
  BUG_RECONNECT: 5,
  BUG_NO_RECORDING: 5,
  BUG_HISTORY_WRITTEN: 20,
  BUG_NO_AUDIO: 15,
  BUG_STUCK_QUEUE: 15,
  BUG_STT_PHANTOM: 10,
  BUG_RESPONSE_CANCELLED: 5,
};

function pct(arr, p) {
  if (!arr.length) return null;
  const a = [...arr].sort((x, y) => x - y);
  const i = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[i];
}
function stats(arr) {
  if (!arr.length) return { n: 0 };
  return { n: arr.length, p50: pct(arr, 50), p95: pct(arr, 95), max: Math.max(...arr), min: Math.min(...arr) };
}

function readEvents(sid) {
  const dir = path.join(CALLS_DIR, sid);
  const out = [];
  const ef = path.join(dir, 'events.jsonl');
  if (fs.existsSync(ef)) {
    for (const l of fs.readFileSync(ef, 'utf8').split(/\r?\n/)) {
      if (!l.trim()) continue;
      try { out.push(JSON.parse(l)); } catch (_) {}
    }
  }
  // Дополняем событиями из общего JSONL по sid (если есть)
  if (fs.existsSync(JSONL)) {
    for (const l of fs.readFileSync(JSONL, 'utf8').split(/\r?\n/)) {
      if (!l.trim()) continue;
      try { const e = JSON.parse(l); if (e.sid === sid && e.type !== 'raw') out.push(e); } catch (_) {}
    }
  }
  // Дедупликация по ts+type+seq
  const seen = new Set();
  return out.filter((e) => {
    const k = `${e.ts}|${e.type}|${e.seq || ''}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => (a.seq || 0) - (b.seq || 0) || String(a.ts).localeCompare(String(b.ts)));
}

function analyze(events) {
  const turns = events.filter((e) => e.type === 'turn');
  const barks = events.filter((e) => e.type === 'barge_stop' || e.type === 'barge_detect' || e.type === 'barge_detect_local');
  const bugs = events.filter((e) => /^BUG_/.test(e.type || ''));
  const userTurns = events.filter((e) => e.type === 'user_transcript' && e.partial === false);
  const answers = turns.map((t) => String(t.answer || ''));
  const firstAudio = turns.map((t) => t.latency && t.latency.first_audio_ms).filter((x) => typeof x === 'number');
  const detectStop = events.filter((e) => e.type === 'barge_stop' && typeof e.detect_to_stop_ms === 'number').map((e) => e.detect_to_stop_ms);
  const words = turns.map((t) => (t.latency && t.latency.words) || (String(t.answer || '').split(/\s+/).filter(Boolean).length));
  const longAnswers = words.filter((w) => w > 30).length;
  const repeats = (() => {
    let r = 0;
    const prev = {};
    for (const a of answers) { const k = a.trim().slice(0, 60); if (k && prev[k]) r++; prev[k] = true; }
    return r;
  })();
  const bugSet = [...new Set(bugs.map((b) => b.type))];
  let score = 100;
  const deductions = [];
  for (const code of bugSet) {
    const p = PENALTY[code] || 5;
    const count = bugs.filter((b) => b.type === code).length;
    const d = p * Math.min(count, 2);
    score -= d;
    deductions.push(`${code} x${count}: -${d}`);
  }
  if (longAnswers) { score -= 5 * Math.min(longAnswers, 2); deductions.push(`ответ >30 слов x${longAnswers}: -${5 * Math.min(longAnswers, 2)}`); }
  if (repeats) { score -= 5; deductions.push(`повтор ответа x${repeats}: -5`); }
  score = Math.max(0, Math.min(100, Math.round(score)));
  return {
    turns, barks, bugs, bugSet, userTurns, answers,
    metrics: {
      turns: turns.length,
      user_turns: userTurns.length,
      first_audio: stats(firstAudio),
      detect_stop: stats(detectStop),
      barge_count: barks.filter(b=>b.type==='barge_detect').length || barks.filter(b=>b.type==='barge_detect_local').length,
      bug_count: bugs.length,
      words: { avg: words.length ? Math.round(words.reduce((a, b) => a + b, 0) / words.length) : 0, max: words.length ? Math.max(...words) : 0 },
      long_answers: longAnswers,
      repeats,
    },
    quality_score: score,
    deductions,
    verdict: score >= 80 ? 'OK' : (score >= 50 ? 'WARN' : 'FAIL'),
  };
}

function findSession(arg) {
  if (!fs.existsSync(CALLS_DIR)) return null;
  const dirs = fs.readdirSync(CALLS_DIR).filter((d) => fs.statSync(path.join(CALLS_DIR, d)).isDirectory());
  if (arg === 'last') {
    let best = null;
    for (const d of dirs) {
      const st = fs.statSync(path.join(CALLS_DIR, d));
      if (!best || st.mtimeMs > best.mtimeMs) best = { d, mtimeMs: st.mtimeMs };
    }
    return best ? best.d : null;
  }
  if (dirs.includes(arg)) return arg;
  const found = dirs.find((d) => d.startsWith(String(arg)));
  return found || null;
}

function renderReport(sid, events, a) {
  const lines = [];
  lines.push(`# Отчёт по звонку ${sid}`);
  lines.push('');
  lines.push(`- Вердикт: **${a.verdict}**`);
  lines.push(`- Качество: **${a.quality_score}/100** (${a.verdict === 'FAIL' ? 'есть баги — нужно чинить' : a.verdict === 'WARN' ? 'внимание' : 'хорошо'})`);
  lines.push(`- Событий: ${events.length}`);
  lines.push('');
  lines.push('## Метрики');
  lines.push('');
  lines.push(`- Ходов: ${a.metrics.turns} (реплик пользователя: ${a.metrics.user_turns})`);
  lines.push(`- first_audio, мс: p50=${a.metrics.first_audio.p50 ?? '—'}, p95=${a.metrics.first_audio.p95 ?? '—'}, max=${a.metrics.first_audio.max ?? '—'}`);
  lines.push(`- detect→stop, мс: p50=${a.metrics.detect_stop.p50 ?? '—'}, p95=${a.metrics.detect_stop.p95 ?? '—'}, max=${a.metrics.detect_stop.max ?? '—'}`);
  lines.push(`- Перебиваний: ${a.metrics.barge_count}`);
  lines.push(`- Ответов: средняя длина ${a.metrics.words.avg} слов, максимальная ${a.metrics.words.max}; длинных (>30): ${a.metrics.long_answers}; повторов: ${a.metrics.repeats}`);
  lines.push('');
  if (a.bugs.length) {
    lines.push('## Сработавшие BUG_* флаги');
    lines.push('');
    for (const b of a.bugs) lines.push(`- **${b.type}** (${b.t_mono_ms} мс): ${String(b.detail || '').slice(0, 200)}`);
    lines.push('');
  } else {
    lines.push('## BUG_* флаги');
    lines.push('');
    lines.push('- Нет.');
    lines.push('');
  }
  lines.push('## Список вычитаний качества');
  lines.push('');
  if (a.deductions.length) for (const d of a.deductions) lines.push(`- ${d}`);
  else lines.push('- Нет вычитаний.');
  lines.push('');
  lines.push('## Таймлайн диалога');
  lines.push('');
  for (const e of events) {
    if (e.type === 'user_transcript' && e.partial === false) lines.push(`- [${e.t_mono_ms} мс] **ОВ:** ${e.text}`);
    else if (e.type === 'turn') lines.push(`- [${e.t_mono_ms} мс] **ИИ:** ${String(e.answer || '').slice(0, 300)} ${e.latency && e.latency.first_audio_ms !== null ? `(first_audio ${e.latency.first_audio_ms} мс)` : ''}`);
    else if (e.type === 'function_call') lines.push(`- [${e.t_mono_ms} мс] TOOL: ${e.name} ${String(e.args_json || '').slice(0, 200)}`);
    else if (e.type === 'tool_result') lines.push(`- [${e.t_mono_ms} мс] TOOL_RESULT: ${e.name} ${e.ok ? 'ok' : 'error'} ${e.error || ''}`);
    else if (e.type === 'barge_detect' || e.type === 'barge_detect_local') lines.push(`- [${e.t_mono_ms} мс] ПЕРЕБИВАНИЕ (${e.source || ''}, rms=${e.rms})`);
    else if (e.type === 'barge_stop') lines.push(`- [${e.t_mono_ms} мс] остановка (boundary=${e.boundary}, fade=${e.fade_ms} мс, played=${e.played_ms} мс)`);
    else if (e.type === 'silence_check') lines.push(`- [${e.t_mono_ms} мс] проверка связи #${e.n}`);
    else if (e.type === 'end_call_tool' || e.type === 'call_end') lines.push(`- [${e.t_mono_ms} мс] ${e.type} (${e.reason || ''})`);
  }
  lines.push('');
  return lines.join('\n');
}

function runOne(arg) {
  const sid = findSession(arg);
  if (!sid) { console.error('сессия не найдена:', arg); process.exit(2); }
  const events = readEvents(sid);
  const a = analyze(events);
  const report = renderReport(sid, events, a);
  const out = path.join(CALLS_DIR, sid, 'report.md');
  fs.writeFileSync(out, report, 'utf8');
  // metrics.json
  try {
    const m = { sid, quality_score: a.quality_score, verdict: a.verdict, ...a.metrics, bugs: a.bugSet };
    fs.writeFileSync(path.join(CALLS_DIR, sid, 'metrics.json'), JSON.stringify(m, null, 2), 'utf8');
  } catch (_) {}
  console.log(report);
  console.log('\nСохранено:', out);
  return { sid, a, report };
}

function runAll() {
  if (!fs.existsSync(CALLS_DIR)) { console.error('нет tmp/calls-rt'); process.exit(2); }
  const dirs = fs.readdirSync(CALLS_DIR).filter((d) => fs.statSync(path.join(CALLS_DIR, d)).isDirectory());
  const rows = [];
  for (const sid of dirs) {
    const events = readEvents(sid);
    if (!events.length) continue;
    const a = analyze(events);
    const report = renderReport(sid, events, a);
    try { fs.writeFileSync(path.join(CALLS_DIR, sid, 'report.md'), report, 'utf8'); } catch (_) {}
    rows.push({ sid, a });
  }
  const lines = ['# VOICE-REALTIME-QUALITY — сводка по звонкам ИИ-агента', '',
    '| Сессия | Вердикт | Качество | Ходов | first_audio p50/p95 | barge | Баги |',
    '|---|---|---|---|---|---|---|'];
  for (const r of rows) {
    const fa = r.a.metrics.first_audio;
    lines.push(`| ${r.sid} | ${r.a.verdict} | ${r.a.quality_score} | ${r.a.metrics.turns} | ${fa.p50 ?? '—'}/${fa.p95 ?? '—'} | ${r.a.metrics.barge_count} | ${r.a.bugSet.join(', ') || '—'} |`);
  }
  const total = rows.length;
  const ok = rows.filter((r) => r.a.verdict !== 'FAIL').length;
  lines.push('', `Итого: ${total} звонков, без FAIL: ${ok}, с FAIL (<50): ${total - ok}.`);
  const repDir = path.join(ROOT, 'tests', 'reports');
  fs.mkdirSync(repDir, { recursive: true });
  const out = path.join(repDir, 'VOICE-REALTIME-QUALITY.md');
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  console.log('\nСохранено:', out);
}

if (require.main === module) {
  const arg = process.argv[2] || 'last';
  if (arg === '--all') runAll();
  else if (arg === '--json') {
    const sid = findSession(process.argv[3] || 'last');
    const events = readEvents(sid);
    const a = analyze(events);
    console.log(JSON.stringify({ sid, quality_score: a.quality_score, verdict: a.verdict, metrics: a.metrics, bugs: a.bugSet, deductions: a.deductions }, null, 2));
  } else runOne(arg);
}

module.exports = { analyze, renderReport, readEvents, findSession, PENALTY };
