'use strict';

/**
 * Сведение 3 моделей в единый транскрипт.
 *
 * - Каркас — слова Scribe (таймкоды, спикер, confidence, аудио-события).
 * - Свидетели (Voxtral, Gemini) — только текст; нормализуем и выравниваем
 *   к каркасу динамическим программированием (edit distance по словам).
 * - Голосование: 3 источника на каждое слово каркаса.
 * - Спорные места и сущности помечаются; по желанию — LLM-арбитраж по фрагменту.
 * - Для стерео CRM: роли спикеров по энергии каналов L (клиент) / R (оператор).
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const C = require('./config');
const A = require('./audio');

const FUSED_DIR = path.join(C.WORK, 'fused');
const CHANNEL_DIR = path.join(C.WORK, 'channels');

// ---------------------------------------------------------------- нормализация

const PUNCT_RE = /[.,!?;:()«»"'`„“”\-–—…\[\]{}]/g;

function normWord(w) {
  return String(w || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(PUNCT_RE, '')
    .replace(/\s+/g, '')
    .trim();
}

function tokenizeText(text) {
  // сохраняем исходные формы + нормализованные
  const out = [];
  const re = /[A-Za-zА-Яа-яЁё0-9]+(?:[-'][A-Za-zА-Яа-яЁё0-9]+)*/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    out.push(m[0]);
  }
  return out;
}

/** Похожи ли два слова (для выравнивания): точное совпадение или расстояние <= 1 для длинных. */
function similar(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  // числа и латиница — только точно
  if (/\d/.test(a) || /\d/.test(b)) return false;
  if (/[a-z]/.test(a) && /[a-z]/.test(b)) return false;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return false;
  if (la < 4) return false;
  if (la === lb) {
    let d = 0;
    for (let i = 0; i < la; i++) if (a[i] !== b[i]) d++;
    return d <= 1;
  }
  // вставка/удаление одного символа
  const [s, l] = la < lb ? [a, b] : [b, a];
  let i = 0, j = 0, diff = 0;
  while (i < s.length && j < l.length) {
    if (s[i] === l[j]) { i++; j++; continue; }
    diff++;
    if (diff > 1) return false;
    j++;
  }
  return true;
}

/** Выравнивание последовательностей слов (banded DP). Возвращает best[j] = i (для каждого свидетеля). */
function alignWitness(witnessWords, scribeWords) {
  const N = scribeWords.length;
  const M = witnessWords.length;
  if (!N || !M) return new Array(M).fill(-1);
  const band = Math.max(30, Math.ceil(Math.max(N, M) * 0.25));
  const INF = 1e9;
  // dp[i][j] только в полосе: храним по строкам i
  const W = band * 2 + 1;
  const prev = new Float32Array(W).fill(INF);
  const cur = new Float32Array(W).fill(INF);
  const dir = new Array(N + 1);
  for (let i = 0; i <= N; i++) dir[i] = new Uint8Array(W).fill(0);
  // dir: 0 = diag (match/sub), 1 = up (сдвиг i, вставка в свидетеля), 2 = left (сдвиг j, удаление из свидетеля)
  function idx(i, j) {
    const d = j - i;
    if (Math.abs(d) > band) return -1;
    return d + band;
  }
  prev[idx(0, 0)] = 0;
  for (let j = 1; j <= Math.min(M, band); j++) {
    const k = idx(0, j);
    if (k < 0) break;
    prev[k] = j;
    dir[0][k] = 2;
  }
  for (let i = 1; i <= N; i++) {
    cur.fill(INF);
    const jStart = Math.max(0, i - band);
    const jEnd = Math.min(M, i + band);
    for (let j = jStart; j <= jEnd; j++) {
      const k = idx(i, j);
      if (k < 0) continue;
      let best = INF;
      let bestD = 0;
      if (j > 0) {
        const kd = idx(i - 1, j - 1);
        if (kd >= 0) {
          const a = scribeWords[i - 1];
          const b = witnessWords[j - 1];
          const subCost = a === b ? 0 : (similar(a, b) ? 0.5 : 1);
          const v = prev[kd] + subCost;
          if (v < best) { best = v; bestD = 0; }
        }
      }
      {
        const ku = idx(i - 1, j);
        if (ku >= 0 && prev[ku] + 1 < best) { best = prev[ku] + 1; bestD = 1; }
      }
      if (j > 0) {
        const kl = idx(i, j - 1);
        if (kl >= 0 && cur[kl] + 1 < best) { best = cur[kl] + 1; bestD = 2; }
      }
      cur[k] = best;
      dir[i][k] = bestD;
    }
    prev.set(cur);
  }
  // обратный проход с конца (N, M)
  const map = new Array(M).fill(-1);
  let i = N, j = M;
  while (i > 0 || j > 0) {
    const k = idx(i, j);
    if (k < 0) break;
    const d = dir[i][k];
    if (i === 0) { j--; continue; }
    if (j === 0) { i--; continue; }
    if (d === 0) { map[j - 1] = i - 1; i--; j--; }
    else if (d === 1) { i--; }
    else { j--; }
  }
  return map;
}

// ---------------------------------------------------------------- канальные роли

// RMS каналов L/R по 0.5 с, посчитанный на проде (tmp/corpus-work/stereo_rms.json).
// Локальный audio/<id>.mp3 — моно (inventory конвертирует -ac 1), поэтому
// выделять каналы из него бессмысленно: обе дорожки одинаковы. Используем
// заранее посчитанную карту энергии каналов исходных стерео-WAV.
const STEREO_RMS_FILE = path.join(C.WORK, 'stereo_rms.json');
const RMS_BIN_SEC = 0.5;
let STEREO_RMS = null;

function loadStereoRms() {
  if (STEREO_RMS === null) {
    try {
      STEREO_RMS = fs.existsSync(STEREO_RMS_FILE)
        ? JSON.parse(fs.readFileSync(STEREO_RMS_FILE, 'utf8'))
        : {};
    } catch (_) { STEREO_RMS = {}; }
  }
  return STEREO_RMS;
}

function rmsBinsRange(bins, startSec, endSec) {
  const a = Math.max(0, Math.floor(startSec / RMS_BIN_SEC));
  const b = Math.min(bins.length, Math.ceil(endSec / RMS_BIN_SEC));
  if (b <= a) return 0;
  let s = 0;
  for (let i = a; i < b; i++) s += bins[i] * bins[i];
  return Math.sqrt(s / (b - a));
}

/** Склонность спикера к каналу по карте RMS (0.5 с бины). */
function speakerChannelsFromRms(words, rmsData) {
  if (!rmsData || !Array.isArray(rmsData.l) || !Array.isArray(rmsData.r)) return null;
  const acc = new Map(); // speaker -> {L, R}
  for (const w of words) {
    if (w.type === 'audio_event') continue;
    const sp = w.speaker === undefined ? 'x' : String(w.speaker);
    if (!acc.has(sp)) acc.set(sp, { L: 0, R: 0 });
    const a = acc.get(sp);
    a.L += rmsBinsRange(rmsData.l, w.start || 0, w.end || 0);
    a.R += rmsBinsRange(rmsData.r, w.start || 0, w.end || 0);
  }
  const res = {};
  for (const [sp, a] of acc.entries()) {
    const tot = a.L + a.R;
    res[sp] = tot > 0 ? { l: +(a.L / tot).toFixed(3), r: +(a.R / tot).toFixed(3) } : { l: 0.5, r: 0.5 };
  }
  return res;
}

/** Односторонний звонок: один из каналов практически пуст. */
function oneSidedChannel(rmsData) {
  if (!rmsData) return null;
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  const l = sum(rmsData.l || []);
  const r = sum(rmsData.r || []);
  if (l < 0.05 && r >= 0.05) return 'R_only';
  if (r < 0.05 && l >= 0.05) return 'L_only';
  return null;
}

function buildChannelRms(source) {
  if (!source.audio || source.channels !== 2) return null;
  const dir = path.join(CHANNEL_DIR, source.id);
  fs.mkdirSync(dir, { recursive: true });
  const lw = path.join(dir, 'L.wav');
  const rw = path.join(dir, 'R.wav');
  try {
    if (!fs.existsSync(lw)) A.extractChannel(source.audio, 0, lw);
    if (!fs.existsSync(rw)) A.extractChannel(source.audio, 1, rw);
    const pcm = { L: A.readWavPcm(lw), R: A.readWavPcm(rw) };
    // Временные WAV-каналы занимают ~450 МБ на диск (C: был забит под ноль) —
    // удаляем сразу после чтения PCM, они нужны только для RMS.
    try { fs.unlinkSync(lw); } catch (_) {}
    try { fs.unlinkSync(rw); } catch (_) {}
    return pcm;
  } catch (_) { return null; }
}

/** Склонность спикера к каналу: отношение энергии R/(L+R) по его словам. */
function speakerChannels(words, channelPcm) {
  if (!channelPcm) return null;
  const acc = new Map(); // speaker -> {L, R}
  for (const w of words) {
    if (w.type === 'audio_event') continue;
    const sp = w.speaker === undefined ? 'x' : String(w.speaker);
    if (!acc.has(sp)) acc.set(sp, { L: 0, R: 0 });
    const eL = A.rmsRange(channelPcm.L, w.start || 0, w.end || 0);
    const eR = A.rmsRange(channelPcm.R, w.start || 0, w.end || 0);
    const a = acc.get(sp);
    a.L += eL; a.R += eR;
  }
  const res = {};
  for (const [sp, a] of acc.entries()) {
    const tot = a.L + a.R;
    res[sp] = tot > 0 ? { l: +(a.L / tot).toFixed(3), r: +(a.R / tot).toFixed(3) } : { l: 0.5, r: 0.5 };
  }
  return res;
}

function roleLabel(chan, source) {
  if (!chan) return 'speaker';
  if (source.source === 'crm' && source.channels === 2) {
    // каналы: L = клиент, R = оператор (так пишет PBX)
    if (chan.r >= 0.65) return 'Оператор';
    if (chan.l >= 0.65) return 'Клиент';
    return 'speaker';
  }
  return 'speaker';
}

// ---------------------------------------------------------------- слияние одного источника

const ENTITY_RE = /\d|[A-Za-z]|^[А-ЯЁ]/;

function fuseSource(source, opts = {}) {
  const rawScribe = require('./transcribe-source').readCached(source.id, 'scribe');
  const rawVoxtral = require('./transcribe-source').readCached(source.id, 'voxtral');
  const rawGemini = require('./transcribe-source').readCached(source.id, 'gemini');
  if (!rawScribe) throw new Error('нет scribe для ' + source.id);

  const scribeWords = (rawScribe.words || []).map((w) => ({
    word: w.word,
    norm: normWord(w.word),
    type: w.type || 'word',
    start: w.start,
    end: w.end,
    speaker: w.speaker,
    speaker_label: w.speaker_label,
    confidence: w.confidence,
  }));
  // слова без audio_event — каркас для выравнивания
  const cardIdx = [];
  const card = [];
  for (let i = 0; i < scribeWords.length; i++) {
    if (scribeWords[i].type === 'audio_event') continue;
    if (!scribeWords[i].norm) continue;
    cardIdx.push(i);
    card.push(scribeWords[i].norm);
  }

  const witnesses = {};
  for (const [key, raw] of [['voxtral', rawVoxtral], ['gemini', rawGemini]]) {
    if (!raw) continue;
    const toks = tokenizeText(raw.text || '');
    const norms = toks.map(normWord);
    const map = alignWitness(norms, card);
    witnesses[key] = { toks, norms, map };
  }
  const wKeys = Object.keys(witnesses);

  // голосование по словам каркаса
  const outWords = scribeWords.map((w) => ({ ...w }));
  const disputed = [];
  const entities = [];
  const consumed = new Set(); // индексы слов каркаса, уже отданные свидетелю в групповом сопоставлении

  // сопоставление «1 свидетель-слово ↔ группа слов каркаса» и наоборот
  // для каждого слова каркаса (card index ci) собираем совпавших свидетелей
  for (let ci = 0; ci < card.length; ci++) {
    const sw = outWords[cardIdx[ci]];
    const votes = [];
    // голос Scribe — сам каркас
    for (const key of wKeys) {
      const wit = witnesses[key];
      // ищем j с map[j] === ci
      let found = [];
      for (let j = 0; j < wit.map.length; j++) if (wit.map[j] === ci) found.push(j);
      if (found.length === 1) {
        votes.push({ key, norm: wit.norms[found[0]], forms: [wit.toks[found[0]]] });
      } else if (found.length > 1) {
        // группа слов свидетеля на одно слово каркаса — берём склейку, если она совпадает
        const joinedNorm = found.map((j) => wit.norms[j]).join('');
        votes.push({ key, norm: joinedNorm, forms: found.map((j) => wit.toks[j]) });
      }
      // если не найдено — голоса нет
    }
    const sNorm = sw.norm;
    let common = null;
    if (wKeys.length >= 2) {
      const norms = wKeys.map((k) => (votes.find((v) => v.key === k) || {}).norm || null);
      if (norms[0] && norms[0] === norms[1] && norms[0] !== sNorm) {
        common = norms[0];
      }
    }
    const agreeCount = votes.filter((v) => v.norm === sNorm).length;
    let chosen = 'scribe';
    if (common) {
      chosen = wKeys.find((k) => (votes.find((v) => v.key === k) || {}).norm === common);
    } else if (agreeCount === 0 && wKeys.length >= 1) {
      // никто не совпал со Scribe
      if (sw.confidence != null && sw.confidence < C.CONF_THRESHOLD) {
        const first = votes[0];
        if (first) chosen = first.key;
        else chosen = 'disputed';
      } else if (votes.length && votes.every((v) => v.norm === votes[0].norm)) {
        // свидетели согласны между собой (даже если один) при низком доверии
        chosen = votes[0].key;
      } else {
        chosen = 'scribe';
      }
    }
    let finalWord = sw.word;
    if (chosen !== 'scribe') {
      const v = votes.find((x) => x.key === chosen);
      if (v && v.forms && v.forms.length) {
        // сохраняем пунктуацию Scribe в конце
        const tail = /([.,!?;:]+)$/.exec(sw.word);
        finalWord = v.forms.join(' ') + (tail ? tail[1] : '');
        sw.word = finalWord;
        sw.norm = normWord(finalWord);
        sw.source = chosen;
        sw.votes = { scribe: sNorm, ...Object.fromEntries(votes.map((x) => [x.key, x.norm])) };
      }
    } else {
      sw.source = 'scribe';
    }
    const uniqueNorms = [...new Set(votes.map((v) => v.norm).filter(Boolean).concat([sNorm]))];
    if (uniqueNorms.length > 1) {
      const isEnt = ENTITY_RE.test(sw.word);
      if (isEnt) entities.push({ word: sw.word, at: sw.start, variants: uniqueNorms });
      if (sw.confidence != null && sw.confidence < C.CONF_THRESHOLD * 1.1) {
        disputed.push({ index: cardIdx[ci], word: finalWord, at: sw.start, confidence: sw.confidence, variants: uniqueNorms });
      }
    }
  }

  // Итоговые канальные роли. Сначала — карта RMS стерео-звонка (стерео-звонки
  // CRM). Фолбэк — прежний путь по локальному PCM (нужен только для внешних
  // записей, у которых в sources.json стоит channels: 2).
  const channelPcm = buildChannelRms(source);
  const spChannels = channelPcm ? speakerChannels(outWords, channelPcm) : null;
  const rmsData = source.source === 'crm' && source.channels === 2 ? loadStereoRms()[source.id] : null;
  const roleChannels = rmsData ? speakerChannelsFromRms(outWords, rmsData) : spChannels;
  const oneSided = rmsData ? oneSidedChannel(rmsData) : null;

  // Односторонний звонок (второй канал пуст): роль «Клиент» не выставляем —
  // один спикер в канале оператора должен быть «Оператор», в пустом/клиентском — speaker_N.
  const finalRoleChannels = {};
  if (roleChannels) {
    for (const [sp, ch] of Object.entries(roleChannels)) {
      if (oneSided === 'R_only' && ch.r >= 0.65) finalRoleChannels[sp] = ch;
      else if (oneSided === 'L_only' && ch.l >= 0.65) finalRoleChannels[sp] = ch;
      else if (!oneSided) finalRoleChannels[sp] = ch;
      else finalRoleChannels[sp] = { l: 0.5, r: 0.5 };
    }
  }

  // speakerLabel по ролям
  const speakerLabels = {};
  for (const sp of new Set(outWords.map((w) => w.speaker).filter((x) => x !== undefined))) {
    const ch = finalRoleChannels ? finalRoleChannels[String(sp)] : null;
    const role = roleLabel(ch, source);
    const label = role === 'speaker' ? speakerLabelOf(source, sp) : role;
    speakerLabels[sp] = {
      id: sp,
      label,
      channel: ch,
      one_sided: oneSided,
    };
  }
  for (const w of outWords) {
    if (w.speaker !== undefined && speakerLabels[w.speaker]) {
      w.speaker_label = speakerLabels[w.speaker].label;
    }
  }

  return {
    id: source.id,
    source: source.source,
    source_meta: {
      crm_id: source.crm_id || null,
      title: source.title || null,
      desc: source.desc || null,
      duration: source.duration,
      channels: source.channels,
      created_at: source.created_at || null,
      ai_quality_score: source.ai_quality_score ?? null,
      ai_is_target: source.ai_is_target ?? null,
    },
    models: {
      scribe: { model: C.MODELS.scribe, text: rawScribe.text || '', usage: rawScribe.usage || null },
      voxtral: rawVoxtral ? { model: C.MODELS.voxtral, text: rawVoxtral.text || '', usage: rawVoxtral.usage || null } : null,
      gemini: rawGemini ? { model: C.MODELS.gemini, text: rawGemini.text || '', usage: rawGemini.usage || null } : null,
    },
    words: outWords,
    events: outWords.filter((w) => w.type === 'audio_event').map((w) => ({ type: w.word, start: w.start, end: w.end, speaker: w.speaker, confidence: w.confidence })),
    speaker_labels: speakerLabels,
    disputed,
    entities,
    stats: {
      words: outWords.filter((w) => w.type !== 'audio_event').length,
      events: outWords.filter((w) => w.type === 'audio_event').length,
      disputed: disputed.length,
      entities: entities.length,
      switched: outWords.filter((w) => w.source && w.source !== 'scribe').length,
    },
  };
}

function speakerLabelOf(source, sp) {
  return 'speaker_' + sp;
}

// ---------------------------------------------------------------- LLM-арбитраж (опционально)

const ARBITRATE_PROMPT = `Ты — редактор транскрипции русской речи. Тебе дан фрагмент с вариантами слова от трёх разных систем распознавания. Нужно выбрать ОДИН вариант, который реально прозвучал, опираясь на контекст.
Правила:
1. Верни только одно слово или словосочетание из предложенных вариантов. Не придумывай новых слов.
2. Если ни один вариант не подходит по смыслу, верни вариант с пометкой "неслышно" — это слово "неслышно".
3. Ответ — строго JSON: {"choice":"..."} без пояснений.`;

async function arbitrate(fused, opts = {}) {
  if (!fused.disputed || !fused.disputed.length) return fused;
  const maxItems = opts.maxDisputed || 60;
  const key = C.envKey();
  if (!key) return fused;
  const words = fused.words;
  const list = fused.disputed.slice(0, maxItems);
  const { chatUrl, chatModel } = C;
  let changed = 0;
  for (const d of list) {
    const i = d.index;
    const ctx = words.slice(Math.max(0, i - 5), i + 6)
      .map((w, k) => (k === 5 ? `[?${w.word}?]` : w.word))
      .join(' ');
    let res = null;
    try {
      const body = {
        model: chatModel(),
        max_tokens: 80,
        temperature: 0,
        messages: [
          { role: 'system', content: ARBITRATE_PROMPT },
          { role: 'user', content: `Фрагмент: ${ctx}\nВарианты слова: ${d.variants.join(' | ')}` },
        ],
      };
      const r = await fetch(chatUrl(), {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const j = await r.json();
      const txt = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      const m = String(txt || '').match(/\{[\s\S]*\}/);
      if (m) res = JSON.parse(m[0]);
    } catch (_) { /* оставляем как есть */ }
    if (res && res.choice && d.variants.includes(normWord(res.choice))) {
      const w = words[i];
      const tail = /([.,!?;:]+)$/.exec(w.word);
      w.word = res.choice + (tail ? tail[1] : '');
      w.norm = normWord(w.word);
      w.source = 'llm_arbitrated';
      changed++;
      d.resolved = res.choice;
    }
  }
  fused.stats.llm_arbitrated = changed;
  return fused;
}

// ---------------------------------------------------------------- прогон

function sourceList() {
  const list = JSON.parse(fs.readFileSync(path.join(C.WORK, 'sources.json'), 'utf8')).filter((s) => !s.error);
  const ids = process.argv.filter((a) => a.startsWith('--ids=')).map((a) => a.slice(6).split(','))[0];
  if (!ids) return list;
  const want = new Set(ids);
  return list.filter((s) => want.has(s.id));
}

async function runAll({ sources } = {}) {
  fs.mkdirSync(FUSED_DIR, { recursive: true });
  const list = sources || sourceList();
  const arbitrateOn = !!process.argv.find((a) => a === '--arbitrate' || a.startsWith('--arbitrate='));
  const disputedCap = process.argv.find((a) => a.startsWith('--max-disputed='));
  const maxDisputed = disputedCap ? parseInt(disputedCap.split('=')[1], 10) : 60;
  let ok = 0, failed = 0;
  for (const s of list) {
    try {
      const f = fuseSource(s);
      if (arbitrateOn) await arbitrate(f, { maxDisputed });
      fs.writeFileSync(path.join(FUSED_DIR, s.id + '.json'), JSON.stringify(f), 'utf8');
      ok++;
      if (ok % 25 === 0) console.log(`[fuse] ${ok}/${list.length} (${s.id} words=${f.stats.words} disputed=${f.stats.disputed} entities=${f.stats.entities})`);
    } catch (e) {
      failed++;
      console.log(`[fuse ERR] ${s.id}: ${String(e && e.message || e).slice(0, 200)}`);
    }
  }
  console.log(`[fuse] done ok=${ok} failed=${failed}`);
}

if (require.main === module) {
  runAll().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { fuseSource, runAll, normWord, tokenizeText, alignWitness };
