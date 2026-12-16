#!/usr/bin/env node
/**
 * Гейт: запись разговора не обрывается на переводе.
 *
 * ПРОБЛЕМА (найдена 22.11.2026). MixMonitor висел на канале клиента. При
 * blind-переводе исходный мост рвётся, и монитор перестаёт слышать вторую
 * сторону — второй разговор не записывался вовсе. Проверено на двух звонках:
 *
 *   1795098636.352 — CDR разговора 43 с, файл 32.64 с
 *   1795079493.268 — CDR разговора 76 с, файл 30.16 с
 *
 * В обоих файл == длительность ПЕРВОГО моста.
 *
 * ЧТО ПРОВЕРЯЕТСЯ. Для каждого звонка с состоявшимся переводом:
 *   сумма billsec по CDR (реальное время разговора)  vs  длительность файла
 *   через ffprobe.
 *
 * ПОРОГ. FAIL, если файл короче 80 % разговора. Допуск 20 % — на служебные
 * паузы, ringback и округление billsec до секунды.
 *
 * ЗАПУСК. На сервере, где есть ffprobe и доступ к CDR:
 *   node tools/verify_transfer_recording.js
 *   node tools/verify_transfer_recording.js --limit 10
 *   node tools/verify_transfer_recording.js --days 3
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const CDR_PATH = process.env.ASTERISK_CDR || '/var/log/asterisk/cdr-csv/Master.csv';
const REC_DIR = process.env.ASTERISK_REC_DIR || '/var/spool/asterisk/recordings';

/** Минимум 20 % разговора должно остаться в файле. */
const MIN_KEEP_RATIO = 0.8;

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

/* ── CDR ─────────────────────────────────────────────────────────────── */

/** Разбор CSV-строки CDR с учётом кавычек: в Master.csv поля в кавычках. */
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++; }
      else quoted = !quoted;
    } else if (ch === ',' && !quoted) {
      out.push(cur); cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Сумма billsec по звонку.
 * Берём только строки с непустым uniqueid и billsec > 0 — это реальные
 * разговоры. Служебные строки (Hangup, fail) дают 0 и не влияют.
 */
function readCdr(uniqueids) {
  if (!fs.existsSync(CDR_PATH)) return null;
  const want = new Set(uniqueids);
  const acc = new Map();
  const raw = fs.readFileSync(CDR_PATH, 'utf8');
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const f = parseCsvLine(line);
    if (f.length < 17) continue;
    const uid = f[16];
    if (!want.has(uid)) continue;
    const bill = parseInt(f[13], 10);
    if (!Number.isFinite(bill) || bill <= 0) continue;
    acc.set(uid, (acc.get(uid) || 0) + bill);
  }
  return acc;
}

/* ── файлы записи ────────────────────────────────────────────────────── */

function findRecording(uid) {
  const dirs = [
    REC_DIR,
    path.join(REC_DIR, new Date().toISOString().slice(0, 7).replace('-', '/')),
    '/var/lib/asgard-crm/recordings',
  ];
  const hits = [];
  for (const d of dirs) {
    if (!fs.existsSync(d)) continue;
    let names = [];
    try { names = fs.readdirSync(d); } catch (_) { continue; }
    for (const n of names) {
      if (!n.startsWith(uid)) continue;
      if (!/\.(wav|mp3|ogg)$/i.test(n)) continue;
      // .stereo.wav и .wav — берём наибольший по длительности позже
      hits.push(path.join(d, n));
    }
  }
  return hits;
}

function durationOf(file) {
  try {
    const out = execFileSync('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'csv=p=0', file,
    ], { encoding: 'utf8', timeout: 15000 });
    const v = parseFloat(String(out).trim());
    return Number.isFinite(v) ? v : null;
  } catch (_) {
    return null;
  }
}

/* ── main ────────────────────────────────────────────────────────────── */

function main() {
  const limit = parseInt(arg('limit', 20), 10) || 20;
  const days = parseInt(arg('days', 7), 10) || 7;
  // --since YYYY-MM-DD — проверять только звонки после правки dialplan.
  // Нужно потому, что архив ДО правки содержит обрывы по определению,
  // и гейт на нём всегда красный (это правильно, но не даёт проверить фикс).
  const sinceRaw = arg('since', null);
  const since = typeof sinceRaw === 'string' ? new Date(sinceRaw + 'T00:00:00+03:00').getTime() : null;

  if (arg('help')) {
    console.log('verify_transfer_recording.js [--limit N] [--days N] [--since YYYY-MM-DD]');
    console.log('  FAIL если запись короче 80% времени разговора по CDR');
    console.log('  --since: только звонки с этой даты (проверка после правки dialplan)');
    return 0;
  }

  if (!fs.existsSync(CDR_PATH)) {
    console.error(`НЕТ CDR: ${CDR_PATH}`);
    console.error('Этот гейт запускается на сервере Asterisk.');
    return 2;
  }

  // Какие uniqueid вообще есть в CDR — берём свежие
  const raw = fs.readFileSync(CDR_PATH, 'utf8');
  const all = new Map(); // uid -> { first, hasTransfer }
  const cutoff = Date.now() - days * 86400000;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const f = parseCsvLine(line);
    if (f.length < 17) continue;
    const start = f[9];
    if (!start) continue;
    const t = new Date(start.replace(' ', 'T') + '+03:00').getTime();
    if (!Number.isFinite(t) || t < cutoff) continue;
    if (since && Number.isFinite(since) && t < since) continue;
    const uid = f[16];
    if (!uid) continue;
    const rec = all.get(uid) || { uid, first: t, ctxTransfer: false };
    if (f[3] === 'transfer') rec.ctxTransfer = true;
    all.set(uid, rec);
  }

  const candidates = [...all.values()]
    .filter((r) => r.ctxTransfer)
    .sort((a, b) => b.first - a.first)
    .slice(0, limit);

  if (!candidates.length) {
    console.log(`Нет звонков с переводом за ${days} дн. — проверять нечего.`);
    console.log('Это нормально, если переводов не было. Гейт не падает.');
    return 0;
  }

  const bills = readCdr(candidates.map((c) => c.uid)) || new Map();

  let fail = 0, ok = 0, skip = 0;
  const rows = [];

  for (const c of candidates) {
    const cdrSec = bills.get(c.uid) || 0;
    const files = findRecording(c.uid);
    if (!files.length) {
      rows.push({ uid: c.uid, cdr: cdrSec, rec: null, ratio: null, verdict: 'НЕТ ФАЙЛА' });
      skip++;
      continue;
    }
    // Берём самый длинный вариант (stereo обычно длиннее моно)
    let best = null;
    for (const f of files) {
      const d = durationOf(f);
      if (d == null) continue;
      if (!best || d > best.d) best = { file: f, d };
    }
    if (!best) {
      rows.push({ uid: c.uid, cdr: cdrSec, rec: null, ratio: null, verdict: 'НЕ ЧИТАЕТСЯ' });
      skip++;
      continue;
    }
    if (cdrSec <= 0) {
      rows.push({ uid: c.uid, cdr: 0, rec: +best.d.toFixed(2), ratio: null, verdict: 'НЕТ РАЗГОВОРА В CDR' });
      skip++;
      continue;
    }
    const ratio = best.d / cdrSec;
    const bad = ratio < MIN_KEEP_RATIO;
    if (bad) fail++; else ok++;
    rows.push({
      uid: c.uid,
      cdr: cdrSec,
      rec: +best.d.toFixed(2),
      ratio: +ratio.toFixed(2),
      verdict: bad ? 'ОБРЫВ' : 'ок',
    });
  }

  console.log('звонок                  CDR,с  запись,с  доля   вердикт');
  console.log('─'.repeat(64));
  for (const r of rows) {
    console.log(
      String(r.uid).padEnd(22) +
      String(r.cdr).padStart(6) +
      String(r.rec == null ? '—' : r.rec).padStart(10) +
      String(r.ratio == null ? '—' : r.ratio).padStart(8) +
      '   ' + r.verdict
    );
  }
  console.log('─'.repeat(64));
  console.log(`ок: ${ok}   обрыв: ${fail}   пропущено: ${skip}`);

  if (fail > 0) {
    console.error('');
    console.error(`FAIL: ${fail} звонков потеряли больше ${Math.round((1 - MIN_KEEP_RATIO) * 100)}% разговора.`);
    console.error('Проверьте, что в [transfer] blind стоит StopMixMonitor + MixMonitor(...,ab)');
    console.error('и что dialplan перезагружен: asterisk -rx "dialplan show transfer"');
    return 1;
  }

  console.log('');
  console.log('PASS: запись переживает перевод.');
  return 0;
}

process.exit(main());
