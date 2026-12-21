'use strict';
/**
 * Предгенерация локальных фраз ядра (тишина, DNC, автоответчик) — 8 кГц PCM
 * в tools/voice-realtime/audio/fallbacks/ + manifest.json.
 *
 * Тексты берутся из общего речевого модуля voice-language.js, чтобы озвучка
 * и запись в журнал совпадали.
 *
 * Источники синтеза:
 *   1) Yandex LiveTTS (штатный, голос denis) — когда есть доступ к API;
 *   2) запасной — локальный Silero на сервере (http://127.0.0.1:5500/tts)
 *      через ssh, если Yandex недоступен. Формат: WAV → ffmpeg → 8 кГц s16le.
 *
 * Запуск: node tools/voice-realtime/audio/gen-fallbacks.js [--check] [--silero]
 * Проверка: node tools/voice-realtime/audio/gen-fallbacks.js --check
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const lib = require('../../olesya-lib');
const language = require('../voice-language');

const OUT = path.join(__dirname, 'fallbacks');
// Ключ файла -> текст фразы (из voice-language.js).
const PHRASES = {
  'silence-check': language.LOCAL_PHRASES.silence1,
  'goodbye': language.LOCAL_PHRASES.dnc,
  'no-connection': language.LOCAL_PHRASES.silence2,
  'voicemail': language.LOCAL_PHRASES.voicemail,
};

function readManifest() {
  try { return JSON.parse(fs.readFileSync(path.join(OUT, 'manifest.json'), 'utf8')); } catch (_) { return {}; }
}

/** Локальный Silero на сервере через ssh: WAV → 8 кГц s16le через ffmpeg. */
function sileroSlin(text) {
  const host = process.env.VOICE_REALTIME_SILERO_HOST || 'root@92.242.61.184';
  const key = process.env.VOICE_REALTIME_SILERO_KEY || path.join(require('os').homedir(), '.ssh', 'asgard_crm_deploy');
  const url = `${process.env.SILERO_URL || 'http://127.0.0.1:5500'}/tts?text=${encodeURIComponent(text)}&speaker=${encodeURIComponent(process.env.OLAV_SILERO_SPEAKER || 'aidar')}&speed=${encodeURIComponent(process.env.OLAV_SILERO_SPEED || '1.0')}`;
  const wav = execFileSync('ssh', ['-o', 'BatchMode=yes', '-i', key, host, `curl -s -m 20 '${url}'`], { maxBuffer: 16 * 1024 * 1024 });
  if (!wav || wav.length < 44 || wav.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Silero не вернул WAV');
  const tmpWav = path.join(require('os').tmpdir(), `vr-fb-${process.pid}-${Date.now()}.wav`);
  const tmpSlin = tmpWav.replace(/\.wav$/, '.slin');
  try {
    fs.writeFileSync(tmpWav, wav);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', tmpWav, '-ac', '1', '-ar', '8000', '-f', 's16le', tmpSlin]);
    const slin = fs.readFileSync(tmpSlin);
    if (!slin.length || slin.length % 2) throw new Error('пустой slin');
    return slin;
  } finally {
    try { fs.unlinkSync(tmpWav); } catch (_) {}
    try { fs.unlinkSync(tmpSlin); } catch (_) {}
  }
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const useSilero = process.argv.includes('--silero');
  const manifest = readManifest();
  const mismatches = [];
  for (const [id, text] of Object.entries(PHRASES)) {
    if (!manifest[id] || manifest[id].text !== text || !fs.existsSync(path.join(OUT, `${id}.slin`))) mismatches.push({ id, expected: text, actual: manifest[id] && manifest[id].text });
  }
  if (checkOnly) {
    for (const m of mismatches) console.error('MISMATCH', m.id, '\n  нужно:', m.expected, '\n  сейчас:', m.actual || '(нет файла)');
    console.log(mismatches.length ? `Расхождений: ${mismatches.length}.` : 'Локальные фразы синхронизированы.');
    process.exitCode = mismatches.length ? 1 : 0;
    return;
  }
  fs.mkdirSync(OUT, { recursive: true });
  const next = { ...manifest };
  let failed = 0;
  for (const [id, text] of Object.entries(PHRASES)) {
    if (manifest[id] && manifest[id].text === text && fs.existsSync(path.join(OUT, `${id}.slin`))) continue;
    try {
      let slin;
      if (useSilero || !process.env.OLESYA_YANDEX_TTS_KEY) {
        slin = sileroSlin(text);
        console.log('ok', id, slin.length, 'байт (Silero)');
      } else {
        const r = await lib.synthSlin(text, { voice: process.env.OLESYA_YANDEX_VOICE || 'denis', role: 'casual', speed: 1.15 });
        slin = r.slin;
        console.log('ok', id, slin.length, 'байт', r.cached ? '(кэш)' : '');
      }
      const f = path.join(OUT, `${id}.slin`);
      fs.writeFileSync(f, slin);
      next[id] = { text, file: `${id}.slin`, bytes: slin.length };
    } catch (e) {
      failed++;
      console.error('fail', id, e.message);
    }
  }
  // При ошибке синтеза не трогаем manifest.json: иначе файлы и манифест разойдутся.
  if (failed) {
    console.error(`Не пересобрано фраз: ${failed}. manifest.json не изменён.`);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(next, null, 2));
  console.log('manifest.json обновлён');
}

if (require.main === module) main();
module.exports = { PHRASES };
