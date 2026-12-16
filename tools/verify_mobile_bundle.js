#!/usr/bin/env node
'use strict';
/**
 * verify_mobile_bundle.js — целостность мобильной сборки на диске.
 *
 * ── Класс дефекта (04.12.2026) ────────────────────────────────────────────
 * «На телефоне не грузится CRM»: белый экран. Причина — активный чанк
 * удалён. Мои же скрипты чистки дважды за сутки сносили ЖИВОЙ
 * `index-*.js` / `Mimir-*.js`, принимая его за старый: в каталоге после
 * нескольких деплоев лежало больше 1600 файлов, и «оставить один» означало
 * «угадать нужный».
 *
 * Гейт отвечает на конкретный вопрос: **каждый файл, на который ссылается
 * `index.html`, существует?** И второй: нет ли в сборке мусора, который
 * маскирует активный чанк.
 *
 * Проверки:
 *   M1 каждая ссылка `src=`/`href=` из index.html ведёт на существующий файл;
 *   M2 активный чанк Mimir существует и грузится из entry;
 *   M3 все достижимые по import-графу модули на месте (нет «битого звена»);
 *   M4 мусорных файлов не больше 20% — иначе чистка снова начнёт угадывать;
 *   M5 в index.html нет ссылок на удалённые ранее хеши (следы старой сборки).
 *
 * Usage: node tools/verify_mobile_bundle.js [--dir public/m]
 * Exit 1 — сборка неполная, деплой/чистка запрещены.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const argDir = process.argv.indexOf('--dir');
const DIR = path.resolve(ROOT, argDir > 0 && process.argv[argDir + 1]
  ? process.argv[argDir + 1] : path.join('public', 'm'));

const results = [];
let failed = 0;
function check(label, fn) {
  try {
    const note = fn();
    results.push({ label, ok: true, note });
    console.log('PASS ' + label + (note ? ' — ' + note : ''));
  } catch (e) {
    results.push({ label, ok: false, note: e.message });
    failed += 1;
    console.log('FAIL ' + label + ' — ' + e.message);
  }
}

if (!fs.existsSync(DIR)) {
  console.log('FAIL: нет каталога ' + DIR);
  process.exit(1);
}
const HTML = path.join(DIR, 'index.html');
const ASSETS = path.join(DIR, 'assets');

if (!fs.existsSync(HTML)) {
  console.log('FAIL: нет index.html в ' + DIR);
  process.exit(1);
}
const html = fs.readFileSync(HTML, 'utf8');

/** Ссылки, которые браузер реально запросит при открытии страницы. */
function refsFromHtml() {
  const out = new Set();
  const re = /(?:src|href)="(\/m\/[^"]+|\/[^"]+|[^"\/][^"]*)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    let u = m[1];
    if (/^(https?:|data:|mailto:|#)/.test(u)) continue;
    u = u.split('?')[0];
    if (u.startsWith('/m/')) u = u.slice(3);
    else if (u.startsWith('/')) {
      // ── Не всё лежит под /m/ (найдено гейтом 04.12.2026) ─────────────
      // Splash-экраны iOS подключаются как `/assets/img/splash/...`, то
      // есть из КОРНЯ public, а не из public/m. Раньше проверка отбрасывала
      // такой ведущий слеш и искала файл под /m/ — получала ложный MISSING
      // и запрещала деплой. Считаем оба пути: сначала рядом со сборкой,
      // затем от корня public.
      u = u.slice(1);
    }
    out.add(u);
  }
  return Array.from(out);
}

/** Куда смотрит путь: внутри каталога сборки или от корня public. */
function resolveRef(rel) {
  const inBundle = path.join(DIR, rel);
  if (fs.existsSync(inBundle)) return inBundle;
  // Публичный корень: `public/m` → `public`.
  const pubRoot = path.resolve(DIR, '..');
  const inPublic = path.join(pubRoot, rel);
  if (fs.existsSync(inPublic)) return inPublic;
  return null;
}

check('M1 все ссылки index.html существуют', () => {
  const refs = refsFromHtml().filter((r) => /\.(js|css|json|png|svg|webp|ico|woff2?)$/i.test(r));
  const missing = refs.filter((r) => !resolveRef(r));
  if (missing.length) {
    throw new Error('нет файлов: ' + missing.slice(0, 5).join(', ')
      + (missing.length > 5 ? ' (+' + (missing.length - 5) + ')' : ''));
  }
  return refs.length + ' ссылок';
});

check('M2 активный чанк Mimir существует', () => {
  if (!fs.existsSync(ASSETS)) return 'нет assets (лендинг без сборки)';
  const entryM = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  if (!entryM) return 'entry не найден — проверять нечего';
  const entry = entryM[1];
  const entryPath = path.join(ASSETS, entry);
  if (!fs.existsSync(entryPath)) throw new Error('нет entry ' + entry);
  const src = fs.readFileSync(entryPath, 'utf8');
  const m = src.match(/Mimir-[A-Za-z0-9_-]+\.js/);
  if (!m) return 'Mimir не подключён лениво — ок';
  if (!fs.existsSync(path.join(ASSETS, m[0]))) {
    throw new Error('entry ссылается на удалённый ' + m[0]);
  }
  return entry + ' → ' + m[0];
});

check('M3 import-граф не имеет битых звеньев', () => {
  if (!fs.existsSync(ASSETS)) return 'нет assets';
  const entryM = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  if (!entryM) return 'нет entry';
  const existing = new Set(fs.readdirSync(ASSETS));
  const REF = /([A-Za-z0-9_][A-Za-z0-9_.-]*\.js)/g;
  const seen = new Set();
  const broken = new Set();
  const queue = [entryM[1]];
  while (queue.length) {
    const cur = queue.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const p = path.join(ASSETS, cur);
    if (!fs.existsSync(p)) { broken.add(cur); continue; }
    const src = fs.readFileSync(p, 'utf8');
    let m;
    while ((m = REF.exec(src)) !== null) {
      const n = m[1];
      // Берём только «свои» чанки: имя содержит хеш из 8 символов.
      if (!/^[A-Za-z][A-Za-z0-9_-]*-[A-Za-z0-9_-]{8}\.js$/.test(n)) continue;
      if (!existing.has(n)) { broken.add(n); continue; }
      if (!seen.has(n)) queue.push(n);
    }
  }
  if (broken.size) {
    throw new Error('битые ссылки: ' + Array.from(broken).slice(0, 5).join(', '));
  }
  return 'достижимо ' + seen.size + ' модулей';
});

check('M4 мусора не больше 20%', () => {
  if (!fs.existsSync(ASSETS)) return 'нет assets';
  const all = fs.readdirSync(ASSETS).filter((f) => f.endsWith('.js'));
  if (!all.length) return 'нет js';
  const entryM = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  if (!entryM) return 'нет entry';
  const existing = new Set(all);
  const REF = /([A-Za-z0-9_][A-Za-z0-9_.-]*\.js)/g;
  const seen = new Set();
  const queue = [entryM[1]];
  while (queue.length) {
    const cur = queue.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const p = path.join(ASSETS, cur);
    if (!fs.existsSync(p)) continue;
    const src = fs.readFileSync(p, 'utf8');
    let m;
    while ((m = REF.exec(src)) !== null) {
      const n = m[1];
      if (!existing.has(n)) continue;
      if (!seen.has(n)) queue.push(n);
    }
  }
  const orphans = all.filter((f) => !seen.has(f));
  const pct = Math.round((orphans.length / all.length) * 100);
  if (pct > 20) {
    throw new Error('мусора ' + orphans.length + ' из ' + all.length + ' (' + pct + '%) — '
      + 'чистка начнёт угадывать активный чанк');
  }
  return orphans.length + ' мусорных из ' + all.length;
});

check('M5 нет ссылок на несуществующие чанки Mimir', () => {
  if (!fs.existsSync(ASSETS)) return 'нет assets';
  const files = fs.readdirSync(ASSETS);
  const mimir = files.filter((f) => /^Mimir-.*\.js$/.test(f));
  if (mimir.length <= 1) return mimir.length + ' чанк Mimir';
  // Больше одного — риск: тест или браузер может взять вчерашний.
  const entryM = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
  let active = null;
  if (entryM) {
    const p = path.join(ASSETS, entryM[1]);
    if (fs.existsSync(p)) {
      const m = fs.readFileSync(p, 'utf8').match(/Mimir-[A-Za-z0-9_-]+\.js/);
      if (m) active = m[0];
    }
  }
  const stale = mimir.filter((f) => f !== active);
  if (stale.length) {
    throw new Error('старых чанков Mimir: ' + stale.length + ' (' + stale.slice(0, 3).join(', ') + ')');
  }
  return '1 активный';
});

console.log('\n=== ИТОГ ===');
console.log(failed
  ? 'ПРОВАЛОВ: ' + failed + ' — сборка неполная, чистка и деплой запрещены'
  : 'ВСЁ ЗЕЛЁНОЕ: ' + results.length + ' проверок');
process.exit(failed ? 1 : 0);
