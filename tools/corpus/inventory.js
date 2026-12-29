'use strict';

/**
 * Инвентаризация корпуса: CRM (call_history) + внешние (creativecallproject.ru).
 * Готовит tmp/corpus-work/sources.json и копирует/конвертирует аудио.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const C = require('./config');

const WORK = C.WORK;
const AUDIO_DIR = path.join(WORK, 'audio');
const META_OUT = path.join(WORK, 'sources.json');

function ffprobe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration:stream=channels,sample_rate,codec_name', '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    const j = JSON.parse(r.stdout);
    const dur = parseFloat(j.format && j.format.duration) || 0;
    const st = (j.streams || [])[0] || {};
    return { duration: dur, channels: Number(st.channels) || 0, sampleRate: Number(st.sample_rate) || 0, codec: st.codec_name || '' };
  } catch (_) { return null; }
}

function toMonoMp3(src, dst) {
  const r = spawnSync('ffmpeg', ['-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'libmp3lame', '-b:a', '32k', dst], { encoding: 'utf8', timeout: 30 * 60 * 1000 });
  return r.status === 0;
}

function loadCrm() {
  const raw = JSON.parse(fs.readFileSync(path.join(WORK, 'crm_meta_raw.json'), 'utf8'));
  const out = [];
  for (const r of raw) {
    if (!r.record_path) continue;
    const rel = r.record_path.replace(/^\/var\/lib\/asgard-crm\/recordings\//, '');
    const local = path.join(WORK, 'var', 'lib', 'asgard-crm', 'recordings', rel);
    out.push({
      id: 'crm_' + r.id,
      source: 'crm',
      crm_id: r.id,
      file: local,
      rel_path: rel,
      db_duration: r.duration_seconds || null,
      created_at: r.created_at,
      transcript_status: r.transcript_status,
      ai_quality_score: r.ai_quality_score,
      ai_is_target: r.ai_is_target,
      ai_sentiment: r.ai_sentiment,
      ai_summary: r.ai_summary || null,
      db_transcript: r.transcript || null,
      call_type: r.call_type || null,
      direction: r.direction || null,
    });
  }
  return out;
}

function loadExternal() {
  const cards = JSON.parse(fs.readFileSync(path.join(C.ROOT, 'tmp', 'ccp_cards.json'), 'utf8'));
  const extraMeta = JSON.parse(fs.readFileSync(path.join(C.ROOT, 'tmp', 'ccp_transcripts_extra.json'), 'utf8'));
  const extraCards = extraMeta.map((x) => ({ src: x.url, title: x.file.replace(/\.mp3$/i, ''), desc: '' }));
  const all = [...cards, ...extraCards];
  const out = [];
  for (const c of all) {
    const name = decodeURIComponent(c.src.split('/').pop());
    const file = path.join(C.ROOT, 'tmp', 'ccp_audio', name);
    out.push({
      id: 'ext_' + name.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 60),
      source: 'external',
      title: c.title || '',
      desc: c.desc || '',
      url: c.src,
      file,
      name,
    });
  }
  return out;
}

function main() {
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
  const crm = loadCrm();
  const ext = loadExternal();
  const sources = [];
  let missing = 0;
  for (const s of [...crm, ...ext]) {
    if (!fs.existsSync(s.file)) { s.error = 'file_missing'; missing++; sources.push(s); continue; }
    const p = ffprobe(s.file);
    if (!p) { s.error = 'ffprobe_failed'; sources.push(s); continue; }
    s.duration = +p.duration.toFixed(2);
    s.channels = p.channels;
    s.sample_rate = p.sampleRate;
    s.codec = p.codec;
    s.size_mb = +(fs.statSync(s.file).size / 1048576).toFixed(2);
    s.audio = path.join(AUDIO_DIR, s.id + '.mp3');
    if (!fs.existsSync(s.audio)) {
      if (!toMonoMp3(s.file, s.audio)) s.error = 'convert_failed';
    }
    sources.push(s);
  }
  fs.writeFileSync(META_OUT, JSON.stringify(sources, null, 1), 'utf8');
  const ok = sources.filter((s) => !s.error);
  const hrs = ok.reduce((a, b) => a + (b.duration || 0), 0) / 3600;
  console.log(`sources=${sources.length} ok=${ok.length} missing=${missing} hours=${hrs.toFixed(2)}`);
  const bad = sources.filter((s) => s.error);
  if (bad.length) console.log('errors:', bad.slice(0, 10).map((s) => s.id + ':' + s.error).join(', '));
}

if (require.main === module) main();
module.exports = { ffprobe, toMonoMp3, loadCrm, loadExternal };
