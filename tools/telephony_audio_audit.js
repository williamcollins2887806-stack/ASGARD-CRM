#!/usr/bin/env node
'use strict';

/**
 * Аудит звука телефонии: ищет односторонние звонки по двум независимым признакам.
 *
 *  1) ЖИВАЯ метка `rtp_one_way` в мете плеча — её ставит src/pbx/rtp-watch.js,
 *     когда во время разговора tx растёт, а rx стоит (детектор появился 25.11.2026).
 *  2) Замер дорожек записи: MixMonitor пишет r()/t(), для ВХОДЯЩИХ
 *     r = что слышит клиент, t = что говорит клиент. Дорожка с уровнем ниже
 *     -55 dB — цифровая тишина, то есть эта сторона не слышала ничего.
 *
 * Только чтение. Ничего не меняет и не звонит.
 *
 * Usage:
 *   DATABASE_URL=... node tools/telephony_audio_audit.js [--days 7]
 *   DATABASE_URL=... node tools/telephony_audio_audit.js --days 21 --verbose
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SILENCE_DB = -55;
const MIN_DURATION = 3;

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function hasFlag(name) {
  return process.argv.includes(name);
}

/** Уровень дорожки через ffmpeg volumedetect (mean_volume, dB). */
function trackLevel(file) {
  if (!file || !fs.existsSync(file)) return null;
  const r = spawnSync('ffmpeg', [
    '-v', 'info', '-i', file, '-af', 'volumedetect', '-f', 'null', '/dev/null',
  ], { encoding: 'utf8' });
  const text = String((r.stderr || '') + (r.stdout || ''));
  const m = /mean_volume:\s*(-?[\d.]+)\s*dB/.exec(text);
  return m ? parseFloat(m[1]) : null;
}

function duration(file) {
  if (!file || !fs.existsSync(file)) return null;
  const r = spawnSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file,
  ], { encoding: 'utf8' });
  const d = parseFloat(String(r.stdout || '').trim());
  return Number.isFinite(d) ? d : null;
}

/**
 * Найти дорожки записи звонка.
 * MixMonitor кладёт `<uid>-r.wav` / `<uid>-t.wav` в YYYY/MM спула; после
 * финализации они могут быть уже склеены в стерео и удалены — тогда null.
 */
function findTracks(uid, spoolRoot) {
  if (!uid) return { r: null, t: null };
  const now = new Date();
  const dirs = [];
  for (let i = 0; i < 2; i += 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    dirs.push(path.join(
      spoolRoot,
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0')
    ));
  }
  for (const dir of dirs) {
    const r = path.join(dir, uid + '-r.wav');
    const t = path.join(dir, uid + '-t.wav');
    if (fs.existsSync(r) || fs.existsSync(t)) {
      return { r: fs.existsSync(r) ? r : null, t: fs.existsSync(t) ? t : null };
    }
  }
  return { r: null, t: null };
}

async function main() {
  const days = Math.max(1, parseInt(arg('--days', '7'), 10) || 7);
  const verbose = hasFlag('--verbose');
  const spoolRoot = process.env.ASTERISK_RECORDINGS_DIR || '/var/spool/asterisk/recordings';

  const cs = process.env.DATABASE_URL;
  if (!cs) {
    console.error('нужен DATABASE_URL');
    process.exit(2);
  }

  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const pool = new Pool({ connectionString: cs });
  const out = { days, byMarker: [], byTrack: [], totals: {} };

  try {
    // ── 1. Живые метки детектора ──
    const marked = await pool.query(
      `SELECT ch.id, ch.pbx_uid, ch.direction, ch.status,
              to_char(ch.started_at, 'DD.MM HH24:MI') AS at,
              COALESCE(ch.duration_seconds, 0) AS sec,
              l.target_type, l.meta->>'rtp_at' AS rtp_at
         FROM call_history ch
         JOIN pbx_call_legs l
           ON l.call_id IN ('pbx_' || ch.pbx_uid, ch.pbx_uid)
          AND l.role = 'ring'
        WHERE l.meta->>'rtp_one_way' = 'true'
          AND ch.started_at > NOW() - ($1 || ' days')::interval
        ORDER BY ch.started_at DESC
        LIMIT 200`,
      [String(days)]
    );
    out.byMarker = marked.rows;

    // ── 2. Замер дорожек записей ──
    const recs = await pool.query(
      `SELECT pbx_uid,
              to_char(started_at, 'DD.MM HH24:MI') AS at,
              direction, status,
              COALESCE(duration_seconds, 0) AS sec
         FROM call_history
        WHERE pbx_uid IS NOT NULL
          AND source = 'pbx'
          AND COALESCE(duration_seconds, 0) >= $2
          AND started_at > NOW() - ($1 || ' days')::interval
        ORDER BY started_at DESC
        LIMIT 500`,
      [String(days), MIN_DURATION]
    );

    let measured = 0;
    for (const row of recs.rows) {
      const tracks = findTracks(String(row.pbx_uid), spoolRoot);
      if (!tracks.r && !tracks.t) continue;
      const dur = duration(tracks.r || tracks.t);
      if (!dur || dur < MIN_DURATION) continue;
      const lvR = trackLevel(tracks.r);
      const lvT = trackLevel(tracks.t);
      measured += 1;

      // Для входящих r = клиенту, t = от клиента. Для исходящих наоборот,
      // но симметричная проверка «одна сторона мертва» от этого не зависит.
      let verdict = null;
      if (lvR != null && lvT != null) {
        if (lvR < SILENCE_DB && lvT > SILENCE_DB + 10) verdict = 'нет звука к клиенту';
        else if (lvT < SILENCE_DB && lvR > SILENCE_DB + 10) verdict = 'не слышим клиента';
        else if (lvR < SILENCE_DB && lvT < SILENCE_DB) verdict = 'тишина обе стороны';
      } else if (lvR != null && lvR < SILENCE_DB) {
        verdict = 'нет звука к клиенту';
      } else if (lvT != null && lvT < SILENCE_DB) {
        verdict = 'не слышим клиента';
      }
      if (verdict) {
        out.byTrack.push({ ...row, dur, r: lvR, t: lvT, verdict });
      } else if (verbose) {
        out.byTrack.push({ ...row, dur, r: lvR, t: lvT, verdict: 'ok' });
      }
    }

    out.totals = {
      marked_one_way: out.byMarker.length,
      recordings_measured: measured,
      recordings_one_way: out.byTrack.filter((r) => r.verdict !== 'ok').length,
    };
  } finally {
    await pool.end();
  }

  const bad = out.byTrack.filter((r) => r.verdict !== 'ok');
  console.log(`Аудит звука за ${days} дн.`);
  console.log(`  метки детектора (в момент звонка): ${out.totals.marked_one_way}`);
  console.log(`  записей замерено: ${out.totals.recordings_measured}, из них односторонних: ${bad.length}`);
  console.log('');
  if (out.byMarker.length) {
    console.log('Детектор поймал вживую:');
    for (const r of out.byMarker) {
      console.log(`  ${r.at}  ${r.pbx_uid}  ${r.direction}/${r.status}  ${r.sec}с  плечо=${r.target_type || '?'}`);
    }
    console.log('');
  }
  if (bad.length) {
    console.log('По записям:');
    for (const r of bad) {
      console.log(`  ${r.at}  ${r.pbx_uid}  ${r.direction}/${r.status}  ${r.dur}s  r=${r.r} t=${r.t}  → ${r.verdict}`);
    }
    console.log('');
  }
  console.log(out.totals.marked_one_way || bad.length ? 'ИТОГ: есть случаи — разбирать' : 'ИТОГ: чисто');
}

main().catch((e) => {
  console.error('FAIL', e.message);
  process.exit(1);
});
