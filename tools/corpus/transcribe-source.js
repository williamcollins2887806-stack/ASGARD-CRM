'use strict';

/**
 * Транскрибация одного источника одной моделью: чанкинг длинных записей,
 * кэш raw/<source.id>/<key>.json, склейка.
 */

const fs = require('fs');
const path = require('path');
const C = require('./config');
const A = require('./audio');
const STT = require('./stt-client');

const RAW_DIR = path.join(C.WORK, 'raw');
const TMP_CHUNKS = path.join(C.WORK, 'tmpchunks');

const MODEL_OPTS = {
  scribe: { model: C.MODELS.scribe, opts: { response_format: 'verbose_json', diarize: 'true' } },
  voxtral: { model: C.MODELS.voxtral, opts: {} },
  gemini: { model: C.MODELS.gemini, opts: {} },
  gpt: { model: C.EXTRA_WITNESSES.gpt, opts: {} },
  assembly: { model: C.EXTRA_WITNESSES.assembly, opts: {} },
};

function rawPath(sourceId, key) {
  return path.join(RAW_DIR, sourceId, key + '.json');
}

function readCached(sourceId, key) {
  const p = rawPath(sourceId, key);
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (_) { return null; }
}

function writeCached(sourceId, key, data) {
  const p = rawPath(sourceId, key);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data), 'utf8');
}

function mergeChunks(results, modelKey) {
  const model = MODEL_OPTS[modelKey].model;
  if (results.length === 1) {
    const j = results[0].j;
    return { ...j, _offset: 0, _chunkDur: results[0].dur, _chunks: 1, _model: model, _modelKey: modelKey };
  }
  const out = { text: '', segments: [], words: [], usage: { cost: 0 }, duration: 0, _chunks: results.length, _model: model, _modelKey: modelKey, _offset: 0 };
  const speakerMap = new Map();
  let nextId = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const off = r.offset;
    const j = r.j;
    const isOverlapChunk = i > 0;
    const hasNext = i < results.length - 1;
    const overlapCut = r.dur - C.CHUNK_OVERLAP_SEC;
    out.duration = Math.max(out.duration, off + (j.duration || r.dur));
    if (j.usage && j.usage.cost) out.usage.cost += j.usage.cost;
    if (j.usage && j.usage.seconds) out.usage.seconds = (out.usage.seconds || 0) + j.usage.seconds;
    const mapSp = (sp) => {
      if (sp === undefined || sp === null) return sp;
      const k = i + ':' + sp;
      if (!speakerMap.has(k)) speakerMap.set(k, nextId++);
      return speakerMap.get(k);
    };
    const inKeepZone = (st) => {
      if (isOverlapChunk && st < off + C.CHUNK_OVERLAP_SEC) return false;
      if (hasNext && st > off + overlapCut) return false;
      return true;
    };
    if (Array.isArray(j.segments)) {
      for (const s of j.segments) {
        const st = (s.start || 0) + off;
        if (!inKeepZone(st)) continue;
        out.segments.push({ ...s, start: st, end: (s.end || 0) + off });
      }
    }
    if (Array.isArray(j.words)) {
      for (const w of j.words) {
        const st = (w.start || 0) + off;
        if (!inKeepZone(st)) continue;
        const sp = mapSp(w.speaker);
        out.words.push({ ...w, start: st, end: (w.end || 0) + off, speaker: sp, speaker_label: sp !== undefined ? 'speaker_' + sp : w.speaker_label });
      }
    }
    if (i === 0) out.text += String(j.text || '').trim();
    else if (j.text) {
      const words = String(j.text).split(/\s+/).filter(Boolean);
      const cut = Math.ceil(words.length * (C.CHUNK_OVERLAP_SEC / Math.max(1, r.dur)));
      out.text += ' ' + words.slice(cut).join(' ');
    }
  }
  out._merged = true;
  return out;
}

/**
 * @param {object} source — запись из sources.json
 * @param {string} key — scribe|voxtral|gemini|gpt|assembly
 * @param {object} [options] — { force }
 */
async function transcribeSource(source, key, options = {}) {
  if (!MODEL_OPTS[key]) throw new Error('unknown model key: ' + key);
  if (!options.force) {
    const cached = readCached(source.id, key);
    if (cached) return { data: cached, cached: true };
  }
  const spec = MODEL_OPTS[key];
  const chunkDir = path.join(TMP_CHUNKS, source.id);
  const chunks = A.splitChunks(source.audio, chunkDir);
  const results = [];
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    const cp = path.join(chunkDir, `${key}_c${i}.json`);
    let j;
    if (fs.existsSync(cp) && !options.force) {
      try { j = JSON.parse(fs.readFileSync(cp, 'utf8')); } catch (_) { j = null; }
    }
    if (!j) {
      j = await STT.transcribe(ch.file, spec.model, spec.opts);
      fs.writeFileSync(cp, JSON.stringify(j), 'utf8');
    }
    results.push({ offset: ch.offsetSec, dur: ch.durSec, j });
  }
  const merged = mergeChunks(results, key);
  merged._source = source.id;
  merged._chunked = chunks.length > 1;
  writeCached(source.id, key, merged);
  // чистим временные чанки этого источника
  try { fs.rmSync(chunkDir, { recursive: true, force: true }); } catch (_) {}
  return { data: merged, cached: false };
}

module.exports = { transcribeSource, MODEL_OPTS, RAW_DIR, readCached, writeCached };
