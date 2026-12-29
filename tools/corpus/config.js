'use strict';

/**
 * Конвейер мультимодельной обработки звонков и корпус живой речи.
 * Общие пути, модели и словари.
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..', '..');
const WORK = path.join(ROOT, 'tmp', 'corpus-work');
const OUT = path.join(ROOT, 'tmp', 'live-speech-corpus-2026-12-22');

const MODELS = {
  scribe: 'elevenlabs/scribe-v3',
  voxtral: 'mistralai/voxtral-small-transcribe-3-0',
  gemini: 'google/gemini-3.5-transcribe',
};

// Свидетели для голосования (кроме каркаса Scribe).
const WITNESSES = [MODELS.voxtral, MODELS.gemini];

// Дополнительный свидетель — включается флагом --extra-witness.
const EXTRA_WITNESSES = {
  gpt: 'openai/gpt-transcribe',
  assembly: 'assemblyai/universal-3-6-pro',
};

const CHUNK_SEC = 600;
const CHUNK_OVERLAP_SEC = 10;
const CONF_THRESHOLD = 0.6;
const PAUSE_MIN = 0.3;
const PAUSE_LONG = 1.5;
const PARALLEL = 3;

function envKey() {
  if (process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY.trim();
  try {
    const env = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
    const m = env.match(/^OPENAI_API_KEY=(.+)$/m);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  } catch (_) { /* ignore */ }
  return '';
}

function apiUrl() {
  const env = fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '';
  const m = env.match(/^OPENAI_URL=(.+)$/m);
  const base = (m ? m[1].trim() : 'https://routerai.ru/api/v1/chat/completions');
  return base.replace(/\/chat\/completions$/, '/audio/transcriptions');
}

function chatUrl() {
  const env = fs.existsSync(path.join(ROOT, '.env')) ? fs.readFileSync(path.join(ROOT, '.env'), 'utf8') : '';
  const m = env.match(/^OPENAI_URL=(.+)$/m);
  return (m ? m[1].trim() : 'https://routerai.ru/api/v1/chat/completions');
}

function chatModel() {
  return process.env.CALL_FUSE_MODEL || process.env.OPENAI_MODEL || 'deepseek/deepseek-v4.1-flash';
}

// ---------------------------------------------------------------- словари живой речи

const LEXICON = {
  fillers: {
    // Продолженные (э-э, ммм) ловим отдельно по regex, здесь — слова.
    words: ['ну', 'вот', 'значит', 'короче', 'типа', 'какбы', 'этосамое', 'слушай', 'смотри', 'понимаешь', 'понимаете'],
    patterns: [
      '^(э|а|м|мм|м-м|э-э|ээ|эээ|ммм|эм|гм|хм|угу|ага)+$',
    ],
  },
  discourse: ['так', 'собственно', 'в общем', 'получается', 'значит', 'смотрите', 'слушайте', 'кстати', 'во-первых', 'во-вторых', 'то есть', 'как бы', 'в принципе', 'на самом деле'],
  hedges: ['наверное', 'может быть', 'вроде', 'как бы', 'насколько я знаю', 'я думаю', 'кажется', 'возможно', 'скорее всего', 'по-моему', 'в принципе'],
  backchannels: ['угу', 'ага', 'да-да', 'понятно', 'хорошо', 'ясно', 'так', 'да'],
  politeness: ['здравствуйте', 'добрый день', 'добрый вечер', 'подскажите', 'пожалуйста', 'спасибо', 'удобно', 'не отвлекаю', 'извините', 'прошу прощения', 'благодарю', 'до свидания', 'всего доброго'],
  disfluencies: ['то есть', 'как его', 'как это', 'это самое', 'вот это самое'],
};

module.exports = {
  ROOT, WORK, OUT, MODELS, WITNESSES, EXTRA_WITNESSES,
  CHUNK_SEC, CHUNK_OVERLAP_SEC, CONF_THRESHOLD, PAUSE_MIN, PAUSE_LONG, PARALLEL,
  envKey, apiUrl, chatUrl, chatModel, LEXICON,
};
