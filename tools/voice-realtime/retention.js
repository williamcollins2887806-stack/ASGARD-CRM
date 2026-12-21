'use strict';
/**
 * Срок хранения диагностических записей голосового ИИ-агента.
 *
 * Что чистит:
 *   - uploads/private/voice-realtime/*.wav  — приватные записи звонков;
 *   - tmp/calls-rt/<sid>/recording.wav      — копии записей для журнала;
 *   - tmp/calls-rt/<sid>/audio-in.raw, audio-out.raw, audio-yandex.raw — сырой PCM для разбора эха.
 * Не трогает transcript.txt, events.jsonl, metrics.json, report.md — текстовый журнал остаётся.
 *
 * По умолчанию — только показывает, ничего не удаляет. Удаление — с `--apply`.
 * Срок: VOICE_REALTIME_RETENTION_DAYS (по умолчанию 90 дней).
 * Запуск: node tools/voice-realtime/retention.js [--days N] [--apply]
 */
const fs = require('fs');
const path = require('path');

const ROOT = process.env.ASGARD_ROOT || path.resolve(__dirname, '..', '..');
const DEFAULT_DAYS = Number(process.env.VOICE_REALTIME_RETENTION_DAYS || 90);

function listCandidates(root, days, now = Date.now()) {
  const cutoff = now - days * 24 * 3600 * 1000;
  const out = [];
  const privateDir = path.join(root, 'uploads', 'private', 'voice-realtime');
  if (fs.existsSync(privateDir)) {
    for (const f of fs.readdirSync(privateDir)) {
      if (!/\.wav$/i.test(f)) continue;
      const p = path.join(privateDir, f);
      try { const st = fs.statSync(p); if (st.isFile() && st.mtimeMs < cutoff) out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs }); } catch (_) {}
    }
  }
  const callsDir = path.join(root, 'tmp', 'calls-rt');
  if (fs.existsSync(callsDir)) {
    for (const sid of fs.readdirSync(callsDir)) {
      const dir = path.join(callsDir, sid);
      try { if (!fs.statSync(dir).isDirectory()) continue; } catch (_) { continue; }
      for (const f of fs.readdirSync(dir)) {
        if (!/^(recording\.wav|audio-in\.raw|audio-out\.raw|audio-yandex\.raw)$/i.test(f)) continue;
        const p = path.join(dir, f);
        try { const st = fs.statSync(p); if (st.isFile() && st.mtimeMs < cutoff) out.push({ path: p, size: st.size, mtimeMs: st.mtimeMs }); } catch (_) {}
      }
    }
  }
  return out;
}

function sweep(root = ROOT, days = DEFAULT_DAYS, apply = false) {
  const candidates = listCandidates(root, days);
  let removed = 0, total = 0;
  for (const c of candidates) {
    total += c.size;
    if (apply) { try { fs.unlinkSync(c.path); removed++; } catch (_) {} }
  }
  return { candidates, removed, total, apply, days };
}

function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const daysArg = args.includes('--days') ? Number(args[args.indexOf('--days') + 1]) : DEFAULT_DAYS;
  const days = Number.isFinite(daysArg) && daysArg > 0 ? daysArg : DEFAULT_DAYS;
  const r = sweep(ROOT, days, apply);
  for (const c of r.candidates) {
    console.log((apply ? 'удаляю' : 'к удалению'), path.relative(ROOT, c.path), c.size, 'байт', new Date(c.mtimeMs).toISOString());
  }
  console.log(`кандидатов: ${r.candidates.length}, объём: ${(r.total / 1048576).toFixed(2)} МБ, срок: ${days} дн., режим: ${apply ? 'УДАЛЕНИЕ' : 'просмотр (dry-run)'}.`);
  if (!apply && r.candidates.length) console.log('Чтобы удалить, запустите с --apply.');
  process.exitCode = 0;
}

if (require.main === module) main();
module.exports = { listCandidates, sweep, DEFAULT_DAYS };
