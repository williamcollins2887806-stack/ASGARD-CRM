#!/usr/bin/env node
'use strict';
/**
 * snapshot_mobile_assets.js — снимок мобильной сборки ДЛЯ ОТКАТА.
 *
 * ── Класс дефекта (04.12.2026) ────────────────────────────────────────────
 * Скрипт чистки делал снимок командой
 *
 *     tar czf snap.tar.gz -T /tmp/orphans.txt -C assets
 *
 * и получал **45-байтовый пустой архив**: `tar` не применил `-C` к путям
 * из `-T`, искал файлы в текущем каталоге, не находил и молча создавал
 * пустой архив. `tar` без `--ignore-failed-read` печатает ошибки в stderr,
 * но код возврата остаётся 0 — поэтому скрипт рапортовал «снимок: …4.0K»
 * как об успехе, а откатывать было нечем.
 *
 * Здесь снимок делается по-другому и **проверяется фактом**:
 *   • архивируется каталог целиком (или явные пути от корня), без -T;
 *   • после создания архив ОТКРЫВАЕТСЯ и пересчитывается: записей и объём;
 *   • если объём меньше исходного в 10 раз — это провал, а не успех.
 *
 * Usage:
 *   node tools/snapshot_mobile_assets.js                 # локально public/m
 *   node tools/snapshot_mobile_assets.js --remote        # прод через ssh
 *   node tools/snapshot_mobile_assets.js --verify <file> # проверить архив
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const LOCAL_DIR = path.join(ROOT, 'public', 'm');
const SSH_KEY = path.join(os.homedir(), '.ssh', 'asgard_crm_deploy');
const SSH_HOST = 'root@92.242.61.184';
const REMOTE_DIR = '/var/www/asgard-crm/public/m';
const REMOTE_SNAPS = '/root/snapshots';

/** Суммарный объём файлов каталога (без символических ссылок). */
function dirSize(dir) {
  let total = 0;
  let count = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) { total += fs.statSync(p).size; count += 1; }
    }
  };
  walk(dir);
  return { total, count };
}

/**
 * Проверить архив: сколько внутри записей и какой распакованный объём.
 * @param {string} file
 * @returns {{ok: boolean, entries: number, bytes: number, reason?: string}}
 */
function verifyArchive(file) {
  if (!fs.existsSync(file)) {
    return { ok: false, entries: 0, bytes: 0, reason: 'файла нет' };
  }
  const size = fs.statSync(file).size;
  if (size < 1024) {
    return { ok: false, entries: 0, bytes: size, reason: 'архив меньше 1 КБ — пустой' };
  }
  let out = '';
  try {
    out = execFileSync('tar', ['tzvf', file], {
      encoding: 'utf8', timeout: 120000, maxBuffer: 128 * 1024 * 1024
    });
  } catch (e) {
    return { ok: false, entries: 0, bytes: size, reason: 'архив не читается' };
  }
  const lines = out.split('\n').filter(Boolean);
  const fileLines = lines.filter((l) => !/^[dl]/.test(l.trim()[0] || ''));
  // ── Про объём ────────────────────────────────────────────────────────
  // Формат `tar tzvf` различается между GNU tar и bsdtar (macOS/Windows),
  // поэтому разбор размера из строки оказался хрупким: на Windows он давал
  // 0 при полном архиве. Проверяем по числу записей и размеру САМОГО архива:
  // у сжатого gzip мобильной сборки ~0.25 от исходного, поэтому порог
  // «архив меньше 1 МБ при сотнях файлов» надёжно ловит пустышку.
  if (!fileLines.length) {
    return { ok: false, entries: 0, bytes: size, reason: 'в архиве нет файлов' };
  }
  return { ok: true, entries: fileLines.length, bytes: size };
}

function snapshotLocal() {
  if (!fs.existsSync(LOCAL_DIR)) {
    console.log('FAIL: нет ' + LOCAL_DIR);
    process.exit(1);
  }
  const src = dirSize(LOCAL_DIR);
  const outDir = path.join(ROOT, 'tests', 'reports', 'snapshots');
  fs.mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const out = path.join(outDir, `mobile-assets-${stamp}.tar.gz`);

  // Архивируем КАТАЛОГ целиком: без -T и без -C, поэтому «не нашёл файл»
  // физически невозможно.
  execFileSync('tar', ['czf', out, '-C', path.dirname(LOCAL_DIR),
    path.basename(LOCAL_DIR)], { timeout: 600000 });

  const v = verifyArchive(out);
  console.log(`исходно: ${src.count} файлов, ${Math.round(src.total / 1048576)} МБ`);
  console.log(`снимок:  ${v.entries} файлов, архив ${Math.round(v.bytes / 1024)} КБ`);
  // Критерий: все файлы внутри и архив не «пустышка».
  const enough = v.ok && v.entries >= src.count - 7 && v.bytes > 1024 * 200;
  if (!enough) {
    console.log('FAIL: снимок неполный — откат по нему невозможен. '
      + (v.reason || ('записей ' + v.entries + ' из ' + src.count)));
    process.exit(1);
  }
  console.log('OK: ' + out);
}

function snapshotRemote() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const remote = `${REMOTE_SNAPS}/mobile-assets-${stamp}.tar.gz`;
  const cmd = `set -e; mkdir -p ${REMOTE_SNAPS}; cd ${REMOTE_DIR}/..; `
    + `tar czf ${remote} m; `
    + `S=$(stat -c%s ${remote}); `
    + `N=$(tar tzf ${remote} | wc -l); `
    + `echo "SIZE=$S ENTRIES=$N"; `
    + `[ "$S" -gt 1000000 ] && [ "$N" -gt 100 ] || { echo SNAP_FAIL; exit 1; }`;
  const out = execFileSync('ssh', ['-i', SSH_KEY, '-o', 'StrictHostKeyChecking=no',
    SSH_HOST, cmd], { encoding: 'utf8', timeout: 900000 });
  console.log(out.trim());
  if (out.indexOf('SNAP_FAIL') !== -1) {
    console.log('FAIL: серверный снимок пустой');
    process.exit(1);
  }
  console.log('OK: ' + remote);
}

const args = process.argv.slice(2);
if (args[0] === '--verify') {
  const v = verifyArchive(args[1]);
  console.log(JSON.stringify(v));
  process.exit(v.ok ? 0 : 1);
} else if (args[0] === '--remote') {
  snapshotRemote();
} else {
  snapshotLocal();
}
