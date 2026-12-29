'use strict';

/**
 * Сборка итогового датасета и документа для команды, обучающей агентский ИИ.
 *
 * Вход:  tmp/corpus-work/sources.json, fused/(id).json, features.json, raw/(id)/(model).json
 * Выход: tmp/live-speech-corpus-2026-12-22/ + zip-архив рядом
 *
 * CLI:
 *   node tools/corpus/build.js
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./config');

const OUT = C.OUT;
const FUSED_DIR = path.join(C.WORK, 'fused');
const FEATURES_FILE = path.join(C.WORK, 'features.json');
const SOURCES_FILE = path.join(C.WORK, 'sources.json');
const ZIP_OUT = path.join(C.ROOT, 'tmp', 'live-speech-corpus-2026-12-22.zip');

const VERSION = '1.0.0';
const JOB_DATE = '2026-12-22';

function ensureDir(p) { fs.mkdirSync(p, { recursive: true }); }
function writeJsonl(file, rows) {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
}
function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 1), 'utf8');
}
function sha256File(file) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(file));
  return h.digest('hex');
}
function tailPunct(word) {
  const m = /([.,!?;:…]+)$/.exec(String(word || ''));
  return m ? m[1] : '';
}

/** Собрать реплики (turns) из слов fused. Смена спикера + пауза > 2 с режет реплику. */
function buildTurns(fused) {
  const words = (fused.words || []).filter((w) => w.type !== 'audio_event' && w.word);
  const labels = fused.speaker_labels || {};
  const turns = [];
  let cur = null;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    const sp = w.speaker === undefined || w.speaker === null ? 'unknown' : String(w.speaker);
    const label = (labels[sp] && labels[sp].label) || w.speaker_label || ('speaker_' + sp);
    const gap = cur ? (w.start || 0) - (cur.end || 0) : 0;
    const needNew = !cur || cur.speaker !== sp || gap > 2.0;
    if (needNew) {
      if (cur && cur.words.length) turns.push(cur);
      cur = {
        turn_id: turns.length + 1,
        speaker: sp,
        speaker_label: label,
        start: +(w.start || 0).toFixed(2),
        end: +(w.end || 0).toFixed(2),
        text: '',
        words: [],
      };
    }
    const isFirst = cur.words.length === 0;
    cur.words.push({
      word: w.word,
      start: +(w.start || 0).toFixed(2),
      end: +(w.end || 0).toFixed(2),
      confidence: w.confidence ?? null,
      source: w.source || 'scribe',
      ...(w.votes ? { votes: w.votes } : {}),
    });
    if (isFirst) cur.text = String(w.word || '');
    else cur.text += ' ' + String(w.word || '');
    cur.end = +(Math.max(cur.end, w.end || 0)).toFixed(2);
  }
  if (cur && cur.words.length) turns.push(cur);
  return turns;
}

function main() {
  const sources = JSON.parse(fs.readFileSync(SOURCES_FILE, 'utf8'));
  const featuresDoc = JSON.parse(fs.readFileSync(FEATURES_FILE, 'utf8'));
  const featById = {};
  for (const r of featuresDoc.records) featById[r.id] = r;

  ensureDir(OUT);
  for (const sub of ['transcripts', 'turns', 'dialogue', 'lexicon', 'stats', 'schema']) {
    ensureDir(path.join(OUT, sub));
  }

  const callRows = [];
  const extRows = [];
  const turnsRows = [];
  const dialogues = [];
  const sftPairs = [];
  const skipped = [];

  // словарь: для каждого источника — что найдено
  const sourceFeat = {};
  for (const src of sources) {
    if (src.error) { skipped.push({ id: src.id, source: src.source, reason: 'source_error:' + src.error }); continue; }
    const fusedFile = path.join(FUSED_DIR, src.id + '.json');
    if (!fs.existsSync(fusedFile)) {
      const audioBad = !fs.existsSync(src.audio) || (fs.existsSync(src.audio) && fs.statSync(src.audio).size < 5000);
      skipped.push({ id: src.id, source: src.source, reason: audioBad ? 'audio_corrupt_225b' : 'no_fused', crm_id: src.crm_id || null });
      continue;
    }
    const fused = JSON.parse(fs.readFileSync(fusedFile, 'utf8'));
    const feat = featById[src.id] || null;
    const turns = buildTurns(fused);

    const rawRow = {
      id: fused.id,
      source: fused.source,
      source_meta: fused.source_meta,
      models: fused.models,
      speaker_labels: fused.speaker_labels,
      stats: fused.stats,
      events: fused.events,
      disputed: fused.disputed,
      entities: fused.entities,
      turns,
    };
    if (fused.source === 'crm') callRows.push(rawRow);
    else extRows.push(rawRow);

    turnsRows.push({
      call_id: fused.id,
      source: fused.source,
      duration: fused.source_meta.duration,
      speakers: fused.speaker_labels,
      turns,
    });

    dialogues.push({
      id: fused.id,
      source: fused.source,
      duration: fused.source_meta.duration,
      sentinel_seq: fused.source_meta.seq ?? null,
      turns: turns.map((t) => ({
        turn_id: t.turn_id,
        speaker: t.speaker,
        speaker_label: t.speaker_label,
        start: t.start,
        end: t.end,
        text: t.text,
      })),
    });

    // SFT-пары: реплика оператора как ответ на предыдущие реплики.
    // Помечаем, что это авторазметка (последняя реплика клиента + контекст).
    for (let i = 1; i < turns.length; i++) {
      const t = turns[i];
      const isOperator = /^Оператор/.test(t.speaker_label);
      if (!isOperator) continue;
      if (!t.text || t.text.length < 8) continue;
      const prev = turns[i - 1];
      const context = turns.slice(Math.max(0, i - 6), i).map((x) => ({
        speaker_label: x.speaker_label,
        text: x.text,
      }));
      sftPairs.push({
        call_id: fused.id,
        source: fused.source,
        quality_score: fused.source_meta.ai_quality_score ?? null,
        is_target: fused.source_meta.ai_is_target ?? null,
        context,
        response: t.text,
        meta: {
          speaker_label: t.speaker_label,
          turn_id: t.turn_id,
          start: t.start,
          end: t.end,
          auto_labeled: true,
        },
      });
    }

    if (feat) {
      sourceFeat[fused.id] = {
        id: fused.id,
        source: fused.source,
        crm_id: fused.source_meta.crm_id || null,
        duration: feat.duration,
        n_words: feat.n_words,
        speakers: feat.speakers,
        speech_rate: feat.speech_rate,
        counts: Object.fromEntries(Object.entries(feat.features || {}).map(([k, v]) => [k, Array.isArray(v) ? v.length : 0])),
      };
    }
  }

  writeJsonl(path.join(OUT, 'transcripts', 'calls.jsonl'), callRows);
  writeJsonl(path.join(OUT, 'transcripts', 'external.jsonl'), extRows);
  writeJsonl(path.join(OUT, 'turns', 'calls_turns.jsonl'), turnsRows.filter((r) => r.source === 'crm'));
  writeJsonl(path.join(OUT, 'turns', 'external_turns.jsonl'), turnsRows.filter((r) => r.source === 'external'));
  writeJsonl(path.join(OUT, 'dialogue', 'dialogues.jsonl'), dialogues);
  writeJsonl(path.join(OUT, 'dialogue', 'sft_pairs.jsonl'), sftPairs);

  // ------------------------------------------------ лексикон живой речи
  const agg = featuresDoc.aggregate.all;
  const aggCrm = featuresDoc.aggregate.crm;
  const aggExt = featuresDoc.aggregate.external;

  const buildLexicon = (aggData) => {
    const out = {};
    for (const [cat, counts] of Object.entries(aggData.counts || {})) {
      if (cat === 'entities') {
        const byType = {};
        for (const [k, v] of Object.entries(counts)) {
          const t = k.split(':')[0];
          byType[t] = (byType[t] || 0) + v;
        }
        out.entities_by_type = byType;
        continue;
      }
      const per10k = (aggData.per_10k_words || {})[cat] || {};
      out[cat] = Object.entries(counts || {}).map(([phrase, count]) => ({
        phrase,
        count,
        per_10k_words: per10k[phrase] ?? null,
        examples: ((aggData.examples || {})[cat] || {})[phrase] || [],
      }));
    }
    out.totals = aggData.totals;
    return out;
  };

  const lexAll = buildLexicon(agg);
  const lexCrm = buildLexicon(aggCrm);
  const lexExt = buildLexicon(aggExt);

  writeJson(path.join(OUT, 'lexicon', 'live_speech_ru.json'), {
    generated_at: new Date().toISOString(),
    scope: 'all',
    note: 'Частоты и примеры по всему корпусу (CRM + external). per_10k_words — частота на 10 000 слов.',
    data: lexAll,
  });
  writeJson(path.join(OUT, 'lexicon', 'crm_live_speech.json'), {
    generated_at: new Date().toISOString(),
    scope: 'crm',
    data: lexCrm,
  });
  writeJson(path.join(OUT, 'lexicon', 'external_live_speech.json'), {
    generated_at: new Date().toISOString(),
    scope: 'external',
    data: lexExt,
  });
  writeJson(path.join(OUT, 'lexicon', 'fillers_ru.json'), {
    generated_at: new Date().toISOString(),
    categories: {
      fillers: (lexAll.fillers || []).map((x) => x.phrase),
      elongations: (lexAll.elongations || []).map((x) => x.phrase),
      discourse: (lexAll.discourse || []).map((x) => x.phrase),
      hedges: (lexAll.hedges || []).map((x) => x.phrase),
      backchannels: (lexAll.backchannels || []).map((x) => x.phrase),
      politeness: (lexAll.politeness || []).map((x) => x.phrase),
      disfluencies: (lexAll.disfluencies || []).map((x) => x.phrase),
    },
    counts: Object.fromEntries(Object.entries(lexAll).filter(([k]) => !['totals', 'entities_by_type'].includes(k)).map(([k, arr]) => [k, arr.map((x) => ({ phrase: x.phrase, count: x.count }))])),
  });

  // ------------------------------------------------ статистика
  const stats = {
    generated_at: new Date().toISOString(),
    version: VERSION,
    job_date: JOB_DATE,
    sources_total: sources.length,
    processed: { crm: callRows.length, external: extRows.length, total: callRows.length + extRows.length },
    skipped: { total: skipped.length, by_reason: skipped.reduce((a, s) => { a[s.reason] = (a[s.reason] || 0) + 1; return a; }, {}) },
    models: {
      scribe: C.MODELS.scribe,
      voxtral: C.MODELS.voxtral,
      gemini: C.MODELS.gemini,
    },
    aggregate: {
      crm: aggCrm.totals,
      external: aggExt.totals,
      all: agg.totals,
    },
    speaker_roles: agg.by_speaker_role,
    turns: {
      total: turnsRows.reduce((a, r) => a + r.turns.length, 0),
      crm: turnsRows.filter((r) => r.source === 'crm').reduce((a, r) => a + r.turns.length, 0),
      external: turnsRows.filter((r) => r.source === 'external').reduce((a, r) => a + r.turns.length, 0),
    },
    sft_pairs: sftPairs.length,
    top_fillers: (lexAll.fillers || []).slice(0, 20).map((x) => ({ phrase: x.phrase, count: x.count, per_10k: x.per_10k_words })),
    top_discourse: (lexAll.discourse || []).slice(0, 15).map((x) => ({ phrase: x.phrase, count: x.count, per_10k: x.per_10k_words })),
    top_hedges: (lexAll.hedges || []).slice(0, 12).map((x) => ({ phrase: x.phrase, count: x.count, per_10k: x.per_10k_words })),
    top_politeness: (lexAll.politeness || []).slice(0, 15).map((x) => ({ phrase: x.phrase, count: x.count, per_10k: x.per_10k_words })),
  };
  writeJson(path.join(OUT, 'stats', 'stats.json'), stats);
  writeJson(path.join(OUT, 'stats', 'per_call_features.json'), { generated_at: new Date().toISOString(), calls: sourceFeat });

  // ------------------------------------------------ schema
  const schema = {
    '$schema': 'https://json-schema.org/draft/2020-12/schema',
    title: 'live-speech-corpus resource schemas',
    types: {
      turn: {
        type: 'object',
        required: ['turn_id', 'speaker', 'speaker_label', 'start', 'end', 'text', 'words'],
        properties: {
          turn_id: { type: 'integer' },
          speaker: { type: 'string' },
          speaker_label: { type: 'string' },
          start: { type: 'number' },
          end: { type: 'number' },
          text: { type: 'string' },
          words: {
            type: 'array',
            items: {
              type: 'object',
              required: ['word', 'start', 'end', 'source'],
              properties: {
                word: { type: 'string' },
                start: { type: 'number' },
                end: { type: 'number' },
                confidence: { type: ['number', 'null'] },
                source: { type: 'string', enum: ['scribe', 'voxtral', 'gemini', 'llm_arbitrated', 'disputed'] },
                votes: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
              },
            },
          },
        },
      },
      call: {
        type: 'object',
        required: ['id', 'source', 'source_meta', 'turns'],
        properties: {
          id: { type: 'string' },
          source: { type: 'string', enum: ['crm', 'external'] },
          source_meta: { type: 'object' },
          models: { type: 'object' },
          speaker_labels: { type: 'object' },
          stats: { type: 'object' },
          events: { type: 'array' },
          disputed: { type: 'array' },
          entities: { type: 'array' },
          turns: { type: 'array', items: { $ref: '#/types/turn' } },
        },
      },
      sft_pair: {
        type: 'object',
        required: ['call_id', 'context', 'response', 'meta'],
        properties: {
          call_id: { type: 'string' },
          source: { type: 'string' },
          quality_score: { type: ['number', 'null'] },
          is_target: { type: ['boolean', 'null'] },
          context: { type: 'array', items: { type: 'object', properties: { speaker_label: { type: 'string' }, text: { type: 'string' } } } },
          response: { type: 'string' },
          meta: { type: 'object' },
        },
      },
    },
  };
  writeJson(path.join(OUT, 'schema', 'schema.json'), schema);

  // ------------------------------------------------ документы
  const top = (arr, n = 10) => (arr || []).slice(0, n).map((x) => `${x.phrase} (${x.count})`).join(', ');
  const fmt = (n) => String(n ?? '—');
  const hours = (s) => (Math.round((s || 0) / 3600 * 100) / 100).toFixed(2);

  const readme = `# Корпус живой русской речи из звонков ASGARD CRM

Дата сборки: **${JOB_DATE}** · Версия: **${VERSION}**

Этот пакет — материал для команды, которая обучает **агентский ИИ живому разговору** (агент по телефону / ведению сделки). В нём нет кода приложения: только речь, разметка и статистика.

## Что внутри и откуда

| Источник | Записей | Часы | Что это |
|---|---|---|---|
| CRM ASGARD (\`call_history\`) | ${callRows.length} | ${hours(aggCrm.totals.hours * 3600)} | Реальные входящие/исходящие звонки компании (промышленный сервис: химчистка, гидродинамика, ОВКВ, промсервис) |
| Внешние демо (creativecallproject.ru) | ${extRows.length} | ${hours(aggExt.totals.hours * 3600)} | Публичные демо-записи колл-центра: холодные продажи, приём заявок, диспетчерская |
| **Итого** | **${callRows.length + extRows.length}** | **${hours(agg.totals.hours * 3600)}** | |

\`${skipped.length}\` источников не вошли: все — CRM-файлы с повреждённым аудио (225 байт, ffprobe «Invalid data», у них \`transcript_status='none'\`). Ещё 5 повреждённых файлов дошли до датасета как одно-«словесные» записи (\`[смеётся]\` / \`[музыка]\`) — это не речь, перед обучением их стоит отфильтровать по \`stats.words < 3\`. Полный список — \`stats/stats.json → skipped\`.

## Как получены транскрипты

Каждая запись прогнана через **3 модели STT** (RouterAI \`/audio/transcriptions\`, \`language=ru\`):

| Роль | Модель | Что даёт |
|---|---|---|
| Каркас | \`elevenlabs/scribe-v3\` (\`response_format=verbose_json\`, \`diarize=true\`) | слова с таймкодами, спикер, \`confidence\`, аудио-события |
| Свидетель | \`mistralai/voxtral-small-transcribe-3-0\` | текст; точен на именах и брендах |
| Свидетель | \`google/gemini-3.5-transcribe\` | текст; лучше держит смысл и связность |

**Сведение (\`fuse\`)**: слова Scribe — каркас; слова Voxtral и Gemini выравниваются к нему по расстоянию Левенштейна; по каждому слову каркаса — голосование трёх источников. Если свидетели согласны иначе, чем Scribe, слово исправляется (поле \`source\` = \`voxtral\` / \`gemini\`). Расхождения помечены \`disputed\`; сущности (числа, латиница, имена) при любом расхождении — в \`entities\`.

**Роли спикеров**: для стерео-звонков CRM (${sources.filter((s) => s.source === 'crm' && s.channels === 2).length} из ${sources.filter((s) => s.source === 'crm').length}) энергия каналов L/R посчитана по исходным WAV на сервере — кто говорит в левом канале, тот «Клиент», в правом — «Оператор». Для моно-записей и внешних используется диаризация Scribe (\`speaker_0…N\`). Односторонние звонки помечены \`one_sided\`.

## Что можно извлечь из речи (филлеры и живые обороты)

Все частоты — в \`lexicon/live_speech_ru.json\` (весь корпус), \`crm_live_speech.json\`, \`external_live_speech.json\`. Категории:

- **fillers** — слова-паразиты и заполнители: ${fmt(featTop(featuresDoc, 'fillers'))}
- **elongations** — протяжения \`э-э\`, \`ммм\`, \`а-а\`: ${fmt(featTop(featuresDoc, 'elongations'))}
- **discourse** — дискурсивные маркеры: ${fmt(featTop(featuresDoc, 'discourse'))}
- **hedges** — хеджи/неуверенность: ${fmt(featTop(featuresDoc, 'hedges'))}
- **backchannels** — реакции слушателя: ${fmt(featTop(featuresDoc, 'backchannels'))}
- **politeness** — вежливые формулы: ${fmt(featTop(featuresDoc, 'politeness'))}
- **disfluencies** — сбои речи: ${fmt(featTop(featuresDoc, 'disfluencies'))}
- **repeats / cutoffs** — повторы подряд и обрывы слов
- **codeswitching** — латиница внутри русской речи (бренды, термины)
- **entities** — телефоны, суммы, числа (только для разметки, не для обучения!)

Плюс просодика и тайминг: паузы (0.3–1.5 с и длиннее 1.5 с), скорость речи (слов/мин) по спикерам, аудио-события (\`[щелчок]\`, \`[гудок]\`, \`[смех]\`).

## Что в файлах

| Файл | Содержимое |
|---|---|
| \`transcripts/calls.jsonl\` | CRM: по звонку — мета, тексты 3 моделей, реплики (\`turns\`), события, спорные места, сущности |
| \`transcripts/external.jsonl\` | то же по 24 внешним записям |
| \`turns/calls_turns.jsonl\`, \`turns/external_turns.jsonl\` | реплики с таймкодами и словами (word/start/end/confidence/source) |
| \`dialogue/dialogues.jsonl\` | диалог как последовательность реплик (спикер + текст + таймкоды) |
| \`dialogue/sft_pairs.jsonl\` | **авторазмеченные пары для SFT**: контекст (до 6 реплик) → ответ оператора. ${sftPairs.length} пар |
| \`lexicon/*.json\` | частотные словари и примеры по категориям |
| \`stats/stats.json\`, \`stats/per_call_features.json\` | сводка и признаки по каждому звонку |
| \`schema/schema.json\` | JSON-схемы записей |
| \`manifest.json\`, \`checksums.sha256\` | версии, модели, объёмы, хэши |

## Как использовать для обучения

1. **Стиль и лексика.** \`lexicon/\` — взять частотные словари как ограничения/сэмплинг-распределение: «филлеры раз в N слов, пауза 0.4–1.2 с после реплики клиента, вежливая формула в начале».
2. **\`dialogues.jsonl\`** — для обучения продолжению диалога и для оценки качества (как реально говорят клиенты и операторы вашей отрасли).
3. **\`sft_pairs.jsonl\`** — для SFT: контекст → ответ оператора. **Важно:** это авторазметка из конфликта реплик; реплика «Оператор» определена по каналу, качество ответа не оценивалось отдельно. Перед обучением отфильтровать по \`quality_score\` и проверить выборку вручную.
4. **\`speaker_labels\` + тайминги + события** — для поведения голосового агента: когда перебить, когда переспросить, как держать паузу.

## Ограничения и риски

- **ПЕРСОНАЛЬНЫЕ ДАННЫЕ НЕ АНОНИМИЗИРОВАНЫ.** В тексте встречаются номера телефонов, имена, названия компаний, адреса. Датасет — **внутренний**: не публиковать, не коммитить в git, не отправлять во внешние сервисы без отдельного согласования и договора. См. \`PRIVACY_NOTE.md\`.
- Внешний корпус — **чужие демо-записи** (creativecallproject.ru), выложенные публично. Право на коммерческое обучение не проверялось — использовать как референс живой речи, не как единственный источник.
- \`overlaps = 0\` в этой версии: перебивания пока не считаются. Причина — методика детекции наложения по таймкодам не отлажена; не использовать это поле как «перебиваний нет».
- Политика ошибок ASR: слова с \`source=disputed\` — низкая уверенность; перед обучением фильтровать или проверять.
- \`sft_pairs\` — эвристика (последняя реплика клиента + до 6 реплик контекста → следующая реплика оператора). Для качественного SFT-датасета нужна разметка человеком.

## Как воспроизвести

\`\`\`bash
node tools/corpus/inventory.js               # метаданные + аудио
node tools/corpus/run.js --stage=models --source=all --resume --parallel=4
node tools/corpus/fuse.js                    # сведение 3 моделей + роли
node tools/corpus/features.js                # филлеры/паузы/события
node tools/corpus/build.js                   # этот датасет
node tools/corpus/verify.js                  # проверка
\`\`\`
`;

  function featTop(doc, cat) {
    const counts = (doc.aggregate.all.counts || {})[cat] || {};
    return Object.entries(counts).slice(0, 8).map(([k, v]) => `${k} (${v})`).join(', ');
  }

  const privacy = `# PRIVACY_NOTE — персональные данные в корпусе

## Статус: НЕ АНОНИМИЗИРОВАНО

Датасет \`live-speech-corpus-2026-12-22\` содержит **живую речь реальных клиентов и сотрудников** ASGARD CRM без маскировки:

- номера телефонов (в транскриптах и сущностях);
- имена, фамилии, отчества;
- названия компаний, ИНН/адреса/должности (если прозвучали);
- содержание коммерческих обращений и цен.

## Правила обращения

1. **Только внутреннее использование.** Не публиковать, не класть в публичные репозитории, не передавать третьим лицам без договора и согласия субъектов ПДн (152-ФЗ).
2. **Не отправлять папку \`tmp/live-speech-corpus-2026-12-22/\` в git и на прод.** Она не должна попадать в деплой; добавьте путь в исключения локально.
3. **Для внешней команды-разработчика ИИ** передавать только после юридического согласования и, желательно, в двух версиях: полной (для юрлица-партнёра с договором) и обезличенной (если нужна анонимизация — она не выполнена в этой версии).
4. Внешние записи (creativecallproject.ru) — чужие демо-звонки; их публичность не отменяет ограничений на обработку ПДн.

## Что можно сделать до передачи наружу

- прогнать сущности (телефоны/имена/бренды) через \`entities\` в \`features.json\` и прогнать маскирование по ним;
- вырезать / заменить конкретные записи, помеченные как персонально чувствительные;
- подписать DPA/NDA с получателем.
`;

  const card = `# DATASET CARD — Корпус живой русской речи (звонки ASGARD CRM)

- **Версия:** ${VERSION}
- **Дата сборки:** ${JOB_DATE}
- **Объём:** ${callRows.length + extRows.length} записей, ${hours(agg.totals.hours * 3600)} ч, ${fmt(agg.totals.words)} слов, ${turnsRows.reduce((a, r) => a + r.turns.length, 0)} реплик
- **Состав:** CRM ASGARD (${callRows.length}, ${hours(aggCrm.totals.hours * 3600)} ч) + внешние демо creativecallproject.ru (${extRows.length}, ${hours(aggExt.totals.hours * 3600)} ч)
- **Язык:** русский (основной), с англицизмами/брендами
- **Домен:** промышленный сервис и строительство (химчистка, гидродинамика, ОВКВ, промсервис), плюс общие бизнес-звонки
- **Способ получения:** 3 модели STT ($\{C.MODELS.scribe}, ${C.MODELS.voxtral}, ${C.MODELS.gemini}) → выравнивание и голосование → диаризация/роли → извлечение признаков
- **Метки:** авторазметка (роли по каналам, филлеры по словарям, SFT-пары эвристикой)
- **Лицензия/права:** внутренние данные компании; внешние записи — публичные демо, права на обучение не проверялись
- **PII:** не анонимизировано — см. \`PRIVACY_NOTE.md\`
- **Известные ограничения:** overlaps=0 (не отлажено), спорные слова \`disputed\`, SFT-пары требуют фильтрации по качеству
`;

  fs.writeFileSync(path.join(OUT, 'README.md'), readme, 'utf8');
  fs.writeFileSync(path.join(OUT, 'PRIVACY_NOTE.md'), privacy, 'utf8');
  fs.writeFileSync(path.join(OUT, 'DATASET_CARD.md'), card, 'utf8');

  // ------------------------------------------------ manifest + checksums
  const files = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'checksums.sha256') continue; // не включаем себя
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else files.push(p);
    }
  })(OUT);
  files.sort();
  const checks = [];
  for (const f of files) {
    const rel = path.relative(OUT, f).replace(/\\\\/g, '/');
    checks.push(`${sha256File(f)}  ${rel}`);
  }
  fs.writeFileSync(path.join(OUT, 'checksums.sha256'), checks.join('\n') + '\n', 'utf8');

  const manifest = {
    name: 'live-speech-corpus-2026-12-22',
    version: VERSION,
    generated_at: new Date().toISOString(),
    job_date: JOB_DATE,
    models: {
      scribe: C.MODELS.scribe,
      voxtral: C.MODELS.voxtral,
      gemini: C.MODELS.gemini,
    },
    counts: {
      sources_total: sources.length,
      processed_crm: callRows.length,
      processed_external: extRows.length,
      skipped: skipped.length,
      turns: turnsRows.reduce((a, r) => a + r.turns.length, 0),
      sft_pairs: sftPairs.length,
      words: agg.totals.words,
      hours: +(agg.totals.hours || 0).toFixed(2),
    },
    files: files.map((f) => f.replace(OUT, '').replace(/\\\\/g, '/').replace(/^[/]/, '')),
    pii_anonymized: false,
  };
  writeJson(path.join(OUT, 'manifest.json'), manifest);
  // пересчитываем checksums с manifest (без самого checksums.sha256)
  const files2 = [];
  (function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (name === 'checksums.sha256') continue;
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else files2.push(p);
    }
  })(OUT);
  files2.sort();
  const checks2 = files2.map((f) => `${sha256File(f)}  ${path.relative(OUT, f).replace(/\\\\/g, '/')}`);
  fs.writeFileSync(path.join(OUT, 'checksums.sha256'), checks2.join('\n') + '\n', 'utf8');

  // ------------------------------------------------ zip (tar.exe -a надёжнее Compress-Archive на больших jsonl)
  try {
    const { spawnSync } = require('child_process');
    if (fs.existsSync(ZIP_OUT)) fs.unlinkSync(ZIP_OUT);
    const r = spawnSync('tar.exe', ['-a', '-c', '-f', ZIP_OUT, path.basename(OUT)], { cwd: path.dirname(OUT), encoding: 'utf8' });
    if (r.status !== 0) console.log('[build] zip warn:', String(r.stderr || r.stdout).slice(0, 200));
    else console.log('[build] zip:', ZIP_OUT, (fs.statSync(ZIP_OUT).size / 1048576).toFixed(1) + ' MB');
  } catch (e) { console.log('[build] zip err:', e.message); }

  console.log('[build] calls=' + callRows.length + ' external=' + extRows.length + ' turns=' + turnsRows.reduce((a, r) => a + r.turns.length, 0) + ' sft=' + sftPairs.length + ' -> ' + OUT);
}

if (require.main === module) main();
module.exports = { main, buildTurns };
