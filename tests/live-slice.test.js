'use strict';
/**
 * Проверка живого среза на РЕАЛЬНОЙ записи.
 * Главное: обрезанный файл читается ffprobe и даёт корректную длительность,
 * иначе весь live-режим бессмысленен.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const live = require('/var/www/asgard-crm/src/services/live-call-transcribe');

(async () => {
  const src = '/var/spool/asterisk/recordings/2026/11/1795098636.352.wav';
  if (!fs.existsSync(src)) { console.log('нет исходного файла', src); process.exit(1); }

  const fullDur = await live.probeDuration(src);
  console.log('полный файл:', fullDur, 'с');

  // Имитируем «запись идёт»: обрезаем файл, НЕ трогая заголовок RIFF.
  const sz = fs.statSync(src).size;
  const part = Math.floor(sz * 0.6);
  const cut = path.join(os.tmpdir(), 'qm_live_cut.wav');
  const buf = fs.readFileSync(src);
  fs.writeFileSync(cut, buf.subarray(0, part));
  console.log('обрезано до', part, 'байт из', sz);

  const cutDur = await live.probeDuration(cut);
  console.log('ffprobe на обрезанном:', cutDur, 'с');

  // Ключевая проверка: срез через ffmpeg читается.
  const clean = await live.sliceGrowingWav(cut);
  if (!clean) { console.log('FAIL: срез не собрался'); process.exit(1); }
  const cleanDur = await live.probeDuration(clean);
  console.log('после пересчёта заголовка:', cleanDur, 'с');

  const fails = [];
  if (!cutDur || cutDur < 5) fails.push('обрезанный файл не читается');
  if (!cleanDur || Math.abs(cleanDur - cutDur) > 0.5) fails.push('длительность после ffmpeg разошлась');
  if (cleanDur >= fullDur) fails.push('срез не короче полного файла');

  try { fs.unlinkSync(cut); } catch (_) {}
  try { fs.unlinkSync(clean); } catch (_) {}

  console.log('');
  console.log(fails.length ? 'FAIL: ' + fails.join('; ') : 'PASS: живой срез работает');
  process.exit(fails.length ? 1 : 0);
})();
