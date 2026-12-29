#!/usr/bin/env node
'use strict';
/**
 * Преген типовых реплик Никиты в кэш slin 8k (Yandex LiveTTS denis).
 * Запуск: node tools/olesya-pregen.js [--voice denis] [--force]
 */
const fs = require('fs');
const path = require('path');
const lib = require('./olesya-lib');
const P = require('./olesya-phrases');

const args = process.argv.slice(2);
const voiceIdx = args.indexOf('--voice');
const voice = voiceIdx >= 0 ? args[voiceIdx + 1] : lib.YANDEX_VOICE;
const force = args.includes('--force');

(async () => {
  lib.ensureDir(path.join(lib.CACHE_DIR, 'tts'));
  let ok = 0, cached = 0, fail = 0;
  for (const text of P.ALL_PHRASES) {
    const t0 = Date.now();
    try {
      if (force) {
        const f = path.join(lib.CACHE_DIR, 'tts', lib.sha1(`yandex|livetts|${voice}|${lib.YANDEX_ROLE}|${lib.YANDEX_SPEED}|${text}`) + '.slin');
        try { fs.unlinkSync(f); } catch (_) {}
      }
      const r = await lib.synthSlin(text, { voice });
      if (r.cached) cached++; else ok++;
      console.log((r.cached ? 'cached ' : 'synth  ') + (Date.now() - t0) + 'ms ' + (r.slin.length / 16000).toFixed(1) + 's  ' + JSON.stringify(text).slice(0, 80));
    } catch (e) {
      fail++;
      console.log('FAIL ' + e.message + '  ' + JSON.stringify(text).slice(0, 80));
    }
  }
  console.log(JSON.stringify({ voice, ok, cached, fail, cacheDir: path.join(lib.CACHE_DIR, 'tts') }));
  process.exit(fail ? 1 : 0);
})();
