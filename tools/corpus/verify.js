'use strict';

/**
 * Детерминированная проверка собранного датасета.
 *
 * Проверяет:
 * - полноту: каждый не-битый источник дал строку в transcripts;
 * - валидность JSONL (каждая строка парсится, обязательные поля на месте);
 * - что цифры stats.json пересчитываются из файлов;
 * - checksums.sha256 совпадает с файлами;
 * - негативный контроль: на «роботоподобном» тексте без филлеров/пауз извлечение даёт 0;
 * - выборочная ручная сверка (dead giveaway): sample_call печатает звонок с текстом и ролями.
 *
 * CLI: node tools/corpus/verify.js [--sample=crm_3632]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./config');

const OUT = C.OUT;
const SOURCES_FILE = path.join(C.WORK, 'sources.json');
const FUSED_DIR = path.join(C.WORK, 'fused');

function readJsonl(file) {
  const txt = fs.readFileSync(file, 'utf8').trim();
  if (!txt) return [];
  return txt.split(/\r?\n/).map((l, i) => {
    try { return JSON.parse(l); } catch (e) { throw new Error(`${path.basename(file)}:${i + 1}: ${e.message}`); }
  });
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function main() {
  const fails = [];
  const ok = [];
  const check = (name, cond, detail) => {
    if (cond) ok.push(name);
    else fails.push({ name, detail: detail || '' });
  };

  const sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const stats = JSON.parse(fs.readFileSync(path.join(OUT, 'stats', 'stats.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8'));

  const calls = readJsonl(path.join(OUT, 'transcripts', 'calls.jsonl'));
  const ext = readJsonl(path.join(OUT, 'transcripts', 'external.jsonl'));
  const turnsCalls = readJsonl(path.join(OUT, 'turns', 'calls_turns.jsonl'));
  const turnsExt = readJsonl(path.join(OUT, 'turns', 'external_turns.jsonl'));
  const dialogues = readJsonl(path.join(OUT, 'dialogue', 'dialogues.jsonl'));
  const sft = readJsonl(path.join(OUT, 'dialogue', 'sft_pairs.jsonl'));
  const lexAll = JSON.parse(fs.readFileSync(path.join(OUT, 'lexicon', 'live_speech_ru.json'), 'utf8'));
  const lexFill = JSON.parse(fs.readFileSync(path.join(OUT, 'lexicon', 'fillers_ru.json'), 'utf8'));

  // 1. Полнота
  const expectedWithAudio = sources.filter((s) => !s.error && !(fs.existsSync(path.join(FUSED_DIR, s.id + '.json')) === false));
  const transcriptsIds = new Set([...calls, ...ext].map((r) => r.id));
  check('все fused-источники попали в transcripts', expectedWithAudio.every((s) => transcriptsIds.has(s.id)),
    `${transcriptsIds.size}/${expectedWithAudio.length}`);
  check('calls+external = processed в stats',
    calls.length === stats.processed.crm && ext.length === stats.processed.external,
    `calls=${calls.length} crm=${stats.processed.crm} ext=${ext.length}/${stats.processed.external}`);
  check('число skipped = sources - processed',
    stats.skipped.total === sources.length - (calls.length + ext.length),
    `skipped=${stats.skipped.total} expected=${sources.length - (calls.length + ext.length)}`);

  // 2. Схема / обязательные поля
  const requiredCall = ['id', 'source', 'source_meta', 'turns'];
  check('transcripts: обязательные поля', [...calls, ...ext].every((r) => requiredCall.every((k) => k in r)), '');
  const turnBad = [...turnsCalls, ...turnsExt].flatMap((r) => r.turns).filter((t) => !('turn_id' in t && 'speaker_label' in t && 'text' in t && 'words' in t));
  check('turns: обязательные поля', turnBad.length === 0, `bad=${turnBad.length}`);
  check('dialogues: одинаковое число с turns',
    dialogues.length === turnsCalls.length + turnsExt.length,
    `dialogues=${dialogues.length}`);
  check('sft_pairs: у всех есть context+response',
    sft.every((p) => Array.isArray(p.context) && typeof p.response === 'string' && p.response.length > 0),
    `n=${sft.length}`);

  // 3. Пересчёт цифр
  const sumWords = [...calls, ...ext].reduce((a, r) => a + ((r.stats && r.stats.words) || 0), 0);
  check('stats.aggregate.all.words = сумма по transcripts', sumWords === stats.aggregate.all.words,
    `${sumWords} vs ${stats.aggregate.all.words}`);
  const sumTurns = [...turnsCalls, ...turnsExt].reduce((a, r) => a + r.turns.length, 0);
  check('stats.turns.total = сумма реплик', sumTurns === stats.turns.total, `${sumTurns} vs ${stats.turns.total}`);
  check('manifest.counts совпадает со stats',
    manifest.counts.processed_crm === stats.processed.crm &&
    manifest.counts.processed_external === stats.processed.external &&
    manifest.counts.sft_pairs === sft.length,
    `${JSON.stringify(manifest.counts)}`);

  // 4. checksums
  const chkLines = fs.readFileSync(path.join(OUT, 'checksums.sha256'), 'utf8').trim().split(/\r?\n/);
  let chkBad = 0;
  for (const line of chkLines) {
    const m = /^([0-9a-f]{64})\s+(.+)$/.exec(line);
    if (!m) { chkBad++; continue; }
    const f = path.join(OUT, m[2]);
    if (!fs.existsSync(f) || sha256File(f) !== m[1]) chkBad++;
  }
  check('checksums.sha256 сходится (кроме самого checksums)', chkBad === 0, `bad=${chkBad}/${chkLines.length}`);

  // 5. Роли спикеров
  const labels = {};
  for (const r of calls) {
    for (const v of Object.values(r.speaker_labels || {})) labels[v.label] = (labels[v.label] || 0) + 1;
  }
  const hasOp = (labels['Оператор'] || 0) > 0;
  const hasCl = (labels['Клиент'] || 0) > 0;
  check('есть размеченные роли Оператор/Клиент', hasOp && hasCl, JSON.stringify(labels));

  // 6. Негативный контроль: чистый «роботоподобный» текст без филлеров
  const F = require('./features');
  const robotFused = {
    id: 'robot_neg',
    source: 'crm',
    duration: 10,
    speaker_labels: { '0': { label: 'Оператор' } },
    words: [
      { word: 'Здравствуйте', start: 0, end: 0.4, speaker: 0, speaker_label: 'Оператор' },
      { word: 'чем', start: 0.4, end: 0.5, speaker: 0, speaker_label: 'Оператор' },
      { word: 'могу', start: 0.5, end: 0.7, speaker: 0, speaker_label: 'Оператор' },
      { word: 'помочь', start: 0.7, end: 0.9, speaker: 0, speaker_label: 'Оператор' },
    ],
    events: [],
  };
  const robotFeat = F.analyzeCall(robotFused);
  const robotFillers = (robotFeat.features.fillers || []).length + (robotFeat.features.elongations || []).length;
  check('негативный контроль: роботоподобный текст даёт 0 филлеров', robotFillers === 0, `got=${robotFillers}`);

  // 7. Обязательные документы
  for (const f of ['README.md', 'DATASET_CARD.md', 'PRIVACY_NOTE.md', 'manifest.json', 'checksums.sha256']) {
    check('есть файл ' + f, fs.existsSync(path.join(OUT, f)), '');
  }
  check('PII помечен как не анонимизированный', manifest.pii_anonymized === false, '');

  // 8. Сэмпл для ручной сверки
  const sampleArg = process.argv.find((a) => a.startsWith('--sample='));
  if (sampleArg) {
    const sid = sampleArg.split('=')[1];
    const a = readJsonl(path.join(OUT, 'turns', 'calls_turns.jsonl')).concat(readJsonl(path.join(OUT, 'turns', 'external_turns.jsonl'))).find((r) => r.call_id === sid);
    if (a) {
      console.log('\n===== SAMPLE', sid, 'speakers:', JSON.stringify(a.speakers));
      for (const t of a.turns.slice(0, 12)) {
        console.log(`  [${t.speaker_label}] ${t.start}-${t.end}: ${t.text.slice(0, 200)}`);
      }
    }
  }

  console.log('\n[verify] PASS ' + ok.length + ', FAIL ' + fails.length);
  if (fails.length) {
    for (const f of fails) console.log('  FAIL: ' + f.name + ' — ' + f.detail);
    process.exitCode = 1;
  } else {
    console.log('  Все проверки пройдены.');
  }
}

if (require.main === module) main();
module.exports = { main };
