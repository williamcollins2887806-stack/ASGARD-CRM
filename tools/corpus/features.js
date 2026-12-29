'use strict';

/**
 * Извлечение признаков живой речи из fused-транскриптов:
 * филлеры, дискурсивные маркеры, хеджи, бэкченнелы, вежливость, сбои речи,
 * паузы, перебивания, скорость речи, аудио-события.
 */

const fs = require('fs');
const path = require('path');
const C = require('./config');

const FUSED_DIR = path.join(C.WORK, 'fused');
const FEATURES_OUT = path.join(C.WORK, 'features.json');

// ---------------------------------------------------------------- классификаторы

function normLower(s) { return String(s || '').toLowerCase().replace(/ё/g, 'е'); }

const FILLER_RE = /^(э+|а+|м+|мм+|м-м|эм+|гм+|хм+|угу+|ага+|ээ+|э-э+|ммм+)$/;

// однословные и многословные фразы (в нижнем регистре, без пунктуации)
const PHRASES = {
  fillers: ['ну', 'вот', 'как бы', 'типа', 'короче', 'это самое', 'как его', 'как это', 'это', 'значит', 'слушай', 'смотри', 'понимаешь', 'понимаете'],
  discourse: ['так', 'собственно', 'в общем', 'получается', 'значит', 'смотрите', 'слушайте', 'кстати', 'во-первых', 'во-вторых', 'то есть', 'в принципе', 'на самом деле'],
  hedges: ['наверное', 'может быть', 'вроде', 'как бы', 'насколько я знаю', 'я думаю', 'кажется', 'возможно', 'скорее всего', 'по-моему', 'в принципе', 'наверно'],
  backchannels: ['угу', 'ага', 'да-да', 'понятно', 'хорошо', 'ясно', 'так', 'да'],
  politeness: ['здравствуйте', 'добрый день', 'добрый вечер', 'подскажите', 'пожалуйста', 'спасибо', 'удобно', 'не отвлекаю', 'извините', 'прошу прощения', 'благодарю', 'до свидания', 'всего доброго', 'очень приятно'],
  disfluencies: ['то есть', 'как его', 'как это', 'это самое'],
  codeswitching: [],
};

// сущности: телефоны, суммы, годы, номера
const ENTITY_PATTERNS = [
  { type: 'phone', re: /(?:\+?7|8)[\s\-()]?\d{3}[\s\-()]?\d{3}[\s\-]?\d{2}[\s\-]?\d{2}/ },
  { type: 'money', re: /\d[\d\s]*(?:руб|тыс|млн|₽)/i },
  { type: 'number', re: /\b\d{2,}\b/ },
];

function buildMatcher(phrases) {
  // Возвращает Map от первого слова к списку фраз (массив слов)
  const map = new Map();
  for (const p of phrases) {
    const ws = normLower(p).split(/\s+/).filter(Boolean);
    if (!ws.length) continue;
    const k = ws[0];
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(ws);
  }
  return map;
}

const MATCHERS = {
  fillers: buildMatcher(PHRASES.fillers),
  discourse: buildMatcher(PHRASES.discourse),
  hedges: buildMatcher(PHRASES.hedges),
  backchannels: buildMatcher(PHRASES.backchannels),
  politeness: buildMatcher(PHRASES.politeness),
  disfluencies: buildMatcher(PHRASES.disfluencies),
};

function stripPunct(w) {
  return String(w || '').replace(/^[.,!?;:()«»"'`„“”\-–—…\[\]{}]+|[.,!?;:()«»"'`„“”\-–—…\[\]{}]+$/g, '');
}

function normWord(w) {
  return normLower(stripPunct(w));
}

/** Поиск фраз в массиве слов (по нормализованным формам). */
function findPhrases(words, matcher) {
  const out = [];
  const norms = words.map((w) => normWord(w.word));
  for (let i = 0; i < norms.length; i++) {
    const list = matcher.get(norms[i]);
    if (!list) continue;
    for (const phrase of list) {
      let ok = true;
      for (let k = 1; k < phrase.length; k++) {
        if (norms[i + k] !== phrase[k]) { ok = false; break; }
      }
      if (ok) {
        out.push({ phrase: phrase.join(' '), startIdx: i, endIdx: i + phrase.length - 1, start: words[i].start, end: words[i + phrase.length - 1].end, speaker: words[i].speaker });
        i += phrase.length - 1;
        break;
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------- анализ одного звонка

function analyzeCall(fused) {
  const words = (fused.words || []).filter((w) => w.type !== 'audio_event');
  const events = fused.events || [];
  const res = {
    id: fused.id,
    source: fused.source,
    duration: fused.source_meta && fused.source_meta.duration,
    n_words: words.length,
    speakers: {},
    features: {},
    pauses: [],
    overlaps: [],
    events: events.map((e) => ({ type: e.type, start: e.start, end: e.end })),
    speech_rate: {},
  };

  // по спикерам
  const bySpeaker = new Map();
  for (const w of words) {
    const sp = w.speaker === undefined || w.speaker === null ? 'unknown' : String(w.speaker);
    if (!bySpeaker.has(sp)) bySpeaker.set(sp, []);
    bySpeaker.get(sp).push(w);
  }
  for (const [sp, ws] of bySpeaker.entries()) {
    const label = (ws[0] && ws[0].speaker_label) || ('speaker_' + sp);
    const dur = ws.length ? Math.max(0.1, (ws[ws.length - 1].end || 0) - (ws[0].start || 0)) : 0;
    res.speakers[sp] = { label, words: ws.length, first_start: ws[0].start, last_end: ws[ws.length - 1].end };
    res.speech_rate[sp] = { label, wpm: dur > 0 ? +(ws.length / (dur / 60)).toFixed(1) : null, duration_sec: +dur.toFixed(1) };
  }

  // фразы по всему тексту и по спикерам
  const allFeatures = {};
  const speakerFeatures = {};
  for (const [cat, matcher] of Object.entries(MATCHERS)) {
    allFeatures[cat] = findPhrases(words, matcher);
    speakerFeatures[cat] = {};
    for (const [sp, ws] of bySpeaker.entries()) {
      speakerFeatures[cat][sp] = findPhrases(ws, matcher);
    }
  }
  // филлеры-протяжения по regex (э-э, ммм, ээ)
  const elong = [];
  for (let i = 0; i < words.length; i++) {
    const nw = normWord(words[i].word);
    if (FILLER_RE.test(nw)) {
      elong.push({ phrase: nw, startIdx: i, start: words[i].start, end: words[i].end, speaker: words[i].speaker });
    }
  }
  allFeatures.elongations = elong;

  // повтор подряд одного слова (заикание)
  const repeats = [];
  for (let i = 1; i < words.length; i++) {
    if (normWord(words[i].word) === normWord(words[i - 1].word) && normWord(words[i].word).length > 1) {
      repeats.push({ phrase: normWord(words[i].word), startIdx: i, start: words[i].start, end: words[i].end, speaker: words[i].speaker });
    }
  }
  allFeatures.repeats = repeats;

  // обрывы слова: слово с дефисом на конце или заканчивающееся на "--"
  const cutoffs = [];
  for (let i = 0; i < words.length; i++) {
    if (/-{2,}$|--$/.test(String(words[i].word || ''))) {
      cutoffs.push({ phrase: words[i].word, startIdx: i, start: words[i].start, end: words[i].end, speaker: words[i].speaker });
    }
  }
  allFeatures.cutoffs = cutoffs;

  // латиница в русской речи
  const codes = [];
  for (let i = 0; i < words.length; i++) {
    if (/[A-Za-z]{2,}/.test(words[i].word) && !/^[A-Za-z\s]+$/.test(words[i].word)) {
      codes.push({ phrase: words[i].word, startIdx: i, start: words[i].start, end: words[i].end, speaker: words[i].speaker });
    }
  }
  allFeatures.codeswitching = codes;

  // сущности
  const entities = [];
  const fullText = words.map((w) => w.word).join(' ');
  for (const p of ENTITY_PATTERNS) {
    const re = new RegExp(p.re.source, 'g');
    let m;
    while ((m = re.exec(fullText)) && entities.length < 200) {
      entities.push({ type: p.type, value: m[0] });
    }
  }
  allFeatures.entities = entities;

  res.features = allFeatures;

  // паузы по спикерам (между словами одного спикера) и общие
  const sorted = words.slice().sort((a, b) => (a.start || 0) - (b.start || 0));
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    const gap = (cur.start || 0) - (prev.end || 0);
    if (gap >= C.PAUSE_MIN) {
      res.pauses.push({
        after: prev.word, before: cur.word,
        at: +(prev.end || 0).toFixed(2), sec: +gap.toFixed(2),
        speaker_before: prev.speaker, speaker_after: cur.speaker,
        long: gap >= C.PAUSE_LONG,
      });
    }
  }

  // перебивания/наложения: слово начинается до конца предыдущего слова другого спикера
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.speaker !== prev.speaker && (cur.start || 0) < (prev.end || 0) - 0.05) {
      res.overlaps.push({
        speaker_before: prev.speaker, speaker_after: cur.speaker,
        at: +cur.start.toFixed(2), overlap_sec: +((prev.end || 0) - cur.start).toFixed(2),
        word_before: prev.word, word_after: cur.word,
      });
    }
  }

  return res;
}

// ---------------------------------------------------------------- агрегация

function aggregate(records) {
  const totals = {
    calls: records.length,
    hours: 0,
    words: 0,
    pauses: 0, pauses_long: 0,
    overlaps: 0,
    events: 0,
  };
  const counts = {};
  const examples = {};
  const bySpeakerRole = {};
  for (const r of records) {
    totals.hours += (r.duration || 0) / 3600;
    totals.words += r.n_words || 0;
    totals.pauses += r.pauses.length;
    totals.pauses_long += r.pauses.filter((p) => p.long).length;
    totals.overlaps += r.overlaps.length;
    totals.events += r.events.length;
    for (const [cat, arr] of Object.entries(r.features || {})) {
      if (!Array.isArray(arr)) continue;
      for (const f of arr) {
        const key = f.phrase || f.type || '?';
        counts[cat] = counts[cat] || {};
        counts[cat][key] = (counts[cat][key] || 0) + 1;
        if (cat !== 'entities') {
          examples[cat] = examples[cat] || {};
          if (!examples[cat][key]) examples[cat][key] = [];
          if (examples[cat][key].length < 5) {
            examples[cat][key].push({ call_id: r.id, at: f.start, speaker: f.speaker });
          }
        }
      }
    }
    for (const [sp, info] of Object.entries(r.speakers || {})) {
      const role = /Оператор/i.test(info.label) ? 'operator' : (/Клиент/i.test(info.label) ? 'client' : 'speaker');
      if (!bySpeakerRole[role]) bySpeakerRole[role] = { words: 0, calls: 0 };
      bySpeakerRole[role].words += info.words;
      bySpeakerRole[role].calls += 1;
    }
  }
  const sortCounts = (obj) => Object.fromEntries(Object.entries(obj || {}).sort((a, b) => b[1] - a[1]));
  const sorted = {};
  for (const [cat, obj] of Object.entries(counts)) sorted[cat] = sortCounts(obj);
  return {
    totals: { ...totals, hours: +totals.hours.toFixed(2), events: totals.events },
    counts: sorted,
    examples,
    by_speaker_role: bySpeakerRole,
    per_10k_words: Object.fromEntries(Object.entries(sorted).map(([cat, obj]) => [
      cat,
      Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, totals.words ? +(v / totals.words * 10000).toFixed(1) : 0])),
    ])),
  };
}

function runAll() {
  const sources = JSON.parse(fs.readFileSync(path.join(C.WORK, 'sources.json'), 'utf8')).filter((s) => !s.error);
  const records = [];
  const missing = [];
  for (const s of sources) {
    const f = path.join(FUSED_DIR, s.id + '.json');
    if (!fs.existsSync(f)) { missing.push(s.id); continue; }
    const fused = JSON.parse(fs.readFileSync(f, 'utf8'));
    records.push(analyzeCall(fused));
  }
  const out = {
    generated_at: new Date().toISOString(),
    records,
    missing,
    aggregate: {
      crm: aggregate(records.filter((r) => r.source === 'crm')),
      external: aggregate(records.filter((r) => r.source === 'external')),
      all: aggregate(records),
    },
  };
  fs.writeFileSync(FEATURES_OUT, JSON.stringify(out), 'utf8');
  console.log(`[features] records=${records.length} missing=${missing.length} -> ${FEATURES_OUT}`);
  return out;
}

if (require.main === module) runAll();
module.exports = { analyzeCall, aggregate, runAll, findPhrases, normWord, PHRASES };
