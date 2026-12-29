'use strict';

/**
 * Аудио-утилиты: нарезка на чанки, извлечение каналов, энергия каналов.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const C = require('./config');

function ffmpeg(args) {
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', timeout: 30 * 60 * 1000 });
  if (r.status !== 0) throw new Error('ffmpeg: ' + String(r.stderr || '').slice(-300));
}

function duration(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', file], { encoding: 'utf8' });
  const d = parseFloat(String(r.stdout || '').trim());
  return Number.isFinite(d) ? d : 0;
}

/** Нарезать mp3 на чанки с перекрытием. Возвращает [{file, offsetSec, durSec}] */
function splitChunks(src, outDir, chunkSec = C.CHUNK_SEC, overlap = C.CHUNK_OVERLAP_SEC) {
  fs.mkdirSync(outDir, { recursive: true });
  const total = duration(src);
  if (total <= chunkSec) {
    return [{ file: src, offsetSec: 0, durSec: total }];
  }
  const chunks = [];
  let idx = 0;
  for (let start = 0; start < total; start += chunkSec - overlap) {
    const end = Math.min(total, start + chunkSec);
    const file = path.join(outDir, `chunk_${String(idx).padStart(3, '0')}.mp3`);
    ffmpeg(['-y', '-ss', String(start), '-t', String(end - start), '-i', src,
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k', file]);
    chunks.push({ file, offsetSec: +start.toFixed(2), durSec: +(end - start).toFixed(2) });
    idx++;
    if (end >= total) break;
  }
  return chunks;
}

/** Извлечь канал (0=L, 1=R) в 16кГц mono wav. */
function extractChannel(src, channel, dst) {
  ffmpeg(['-y', '-i', src, '-vn', '-filter_complex', `pan=mono|c0=c${channel}`,
    '-ar', '16000', '-ac', '1', dst]);
  return dst;
}

/** Прочитать WAV 16-bit PCM и вернуть массив Int16. */
function readWavPcm(file) {
  const buf = fs.readFileSync(file);
  // ищем data chunk
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (id === 'data') {
      const pcm = new Int16Array(Math.floor(size / 2));
      for (let i = 0; i < pcm.length; i++) pcm[i] = buf.readInt16LE(off + 8 + i * 2);
      return pcm;
    }
    off += 8 + size + (size % 2);
  }
  return new Int16Array(0);
}

/** RMS по окну [startSec, endSec) из Int16 PCM 16кГц. */
function rmsRange(pcm, startSec, endSec) {
  const a = Math.max(0, Math.floor(startSec * 16000));
  const b = Math.min(pcm.length, Math.ceil(endSec * 16000));
  if (b <= a) return 0;
  let sum = 0;
  for (let i = a; i < b; i++) sum += pcm[i] * pcm[i];
  return Math.sqrt(sum / (b - a));
}

module.exports = { ffmpeg, duration, splitChunks, extractChannel, readWavPcm, rmsRange };
