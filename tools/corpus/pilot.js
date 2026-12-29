'use strict';

/**
 * Пилот: прогнать 3 источника (длинный стерео, короткий стерео, внешний моно)
 * через 3 модели, вывести структуру и сверить с ожиданиями.
 */

const fs = require('fs');
const path = require('path');
const C = require('./config');
const A = require('./audio');
const STT = require('./stt-client');

const PILOT_MODELS = {
  scribe: [C.MODELS.scribe, { response_format: 'verbose_json', diarize: 'true' }],
  voxtral: [C.MODELS.voxtral, {}],
  gemini: [C.MODELS.gemini, {}],
};

async function runOne(src, key, [model, opts], outDir) {
  const srcDir = path.join(outDir, src.id);
  fs.mkdirSync(srcDir, { recursive: true });
  const cached = path.join(srcDir, key + '.json');
  if (fs.existsSync(cached)) return JSON.parse(fs.readFileSync(cached, 'utf8'));
  // если длинный — чанки
  const chunks = A.splitChunks(src.audio, path.join(C.WORK, 'tmpchunks', src.id));
  const chunkDir = path.join(srcDir, 'chunks_' + key);
  fs.mkdirSync(chunkDir, { recursive: true });
  const results = [];
  for (let i = 0; i < chunks.length; i++) {
    const ch = chunks[i];
    const cp = path.join(chunkDir, `c${i}.json`);
    let j;
    if (fs.existsSync(cp)) j = JSON.parse(fs.readFileSync(cp, 'utf8'));
    else { j = await STT.transcribe(ch.file, model, opts); fs.writeFileSync(cp, JSON.stringify(j), 'utf8'); }
    results.push({ offset: ch.offsetSec, dur: ch.durSec, j });
  }
  const merged = mergeChunks(results, model);
  fs.writeFileSync(cached, JSON.stringify(merged), 'utf8');
  return merged;
}

function mergeChunks(results, model) {
  if (results.length === 1) return { ...results[0].j, _offset: 0, _chunkDur: results[0].dur, _chunks: 1, _model: model };
  const out = { text: '', segments: [], words: [], usage: { cost: 0 }, duration: 0, _chunks: results.length, _model: model, _offset: 0 };
  const speakerMap = new Map();
  let nextId = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const off = r.offset;
    const isOverlapChunk = i > 0;
    const overlapCut = r.dur - C.CHUNK_OVERLAP_SEC; // слова после этой границы отбрасываем, если есть следующий чанк
    const hasNext = i < results.length - 1;
    const j = r.j;
    out.duration = Math.max(out.duration, off + (j.duration || r.dur));
    if (j.usage && j.usage.cost) out.usage.cost += j.usage.cost;
    if (j.text && i === 0) out.text += j.text.trim();
    const mapSp = (sp) => {
      if (sp === undefined || sp === null) return sp;
      const key = i + ':' + sp;
      if (!speakerMap.has(key)) speakerMap.set(key, nextId++);
      return speakerMap.get(key);
    };
    if (Array.isArray(j.segments)) {
      for (const s of j.segments) {
        const st = (s.start || 0) + off;
        // сегмент целиком в зоне перекрытия (причина в конец чанка) — пропускаем, если это не первый чанк
        if (isOverlapChunk && st < off + C.CHUNK_OVERLAP_SEC) continue;
        if (hasNext && st > off + overlapCut) continue;
        out.segments.push({ ...s, start: st, end: (s.end || 0) + off });
      }
    }
    if (Array.isArray(j.words)) {
      for (const w of j.words) {
        const st = (w.start || 0) + off;
        if (isOverlapChunk && st < off + C.CHUNK_OVERLAP_SEC) continue;
        if (hasNext && st > off + overlapCut) continue;
        out.words.push({ ...w, start: st, end: (w.end || 0) + off, speaker: mapSp(w.speaker), speaker_label: w.speaker !== undefined ? 'speaker_' + mapSp(w.speaker) : w.speaker_label });
      }
    }
    if (i > 0 && j.text) {
      // текст склеиваем, отрезая перекрытие по словам
      const words = String(j.text).split(/\s+/);
      const cut = Math.ceil(words.length * (C.CHUNK_OVERLAP_SEC / Math.max(1, r.dur)));
      out.text += ' ' + words.slice(cut).join(' ');
    }
  }
  out._merged = true;
  return out;
}

(async () => {
  const sources = JSON.parse(fs.readFileSync(path.join(C.WORK, 'sources.json'), 'utf8'));
  const ok = sources.filter((s) => !s.error);
  const longStereo = ok.filter((s) => s.source === 'crm' && s.channels === 2 && s.duration >= 60).sort((a, b) => b.duration - a.duration)[0];
  const shortStereo = ok.filter((s) => s.source === 'crm' && s.channels === 2 && s.duration >= 20).sort((a, b) => a.duration - b.duration)[0];
  const monoExt = ok.filter((s) => s.source === 'external').sort((a, b) => b.duration - a.duration)[0];
  const pilot = [longStereo, shortStereo, monoExt];
  const outDir = path.join(C.WORK, 'pilot');
  fs.mkdirSync(outDir, { recursive: true });
  const report = [];
  for (const src of pilot) {
    console.log(`\n=== ${src.id} ${src.source} dur=${src.duration}s ch=${src.channels}`);
    const entry = { id: src.id, duration: src.duration, channels: src.channels, models: {} };
    for (const [k, spec] of Object.entries(PILOT_MODELS)) {
      const t0 = Date.now();
      try {
        const j = await runOne(src, k, spec, outDir);
        const words = j.words || [];
        const segs = j.segments || [];
        const ev = words.filter((w) => w.type === 'audio_event').length;
        entry.models[k] = {
          ms: Date.now() - t0,
          keys: Object.keys(j),
          text_len: String(j.text || '').length,
          words: words.length,
          events: ev,
          segments: segs.length,
          speakers: [...new Set(words.map((w) => w.speaker).filter((x) => x !== undefined))],
          confidence_sample: words.slice(0, 3).map((w) => w.confidence),
          duration: j.duration || null,
          usage: j.usage || null,
        };
        console.log(JSON.stringify({ k, model: spec[0], ...entry.models[k] }));
      } catch (e) {
        entry.models[k] = { error: String(e && e.message || e).slice(0, 300) };
        console.log(k, 'ERR', entry.models[k].error);
      }
    }
    report.push(entry);
  }
  fs.writeFileSync(path.join(outDir, 'pilot_report.json'), JSON.stringify(report, null, 1), 'utf8');
  console.log('\nSAVED pilot_report.json');
})();
