/**
 * Проверка mojibake в файлах ASGARD OIL.
 *
 * Класс D-142b: файл может быть валидным UTF-8 и без U+FFFD, но русский текст
 * превращён в псевдографику. Такой дефект ломает не текст, а логику: подписи
 * ступеней и названия модулей перестают совпадать с тем, что видит игрок.
 *
 * Три модели порчи (детали — tools/lib/oil_mojibake.js):
 *   cp866  — «╨Ч╨░╨║╨░╨╖»
 *   cp1251 — «Р—Р°РєР°Р·»
 *   смешанная — часть файла побита, часть написана заново нормально
 *
 *   node tools/oil_mojibake_check.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { diagnose, mojibakeShare } = require('./lib/oil_mojibake');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  path.join(ROOT, 'public', 'game', 'oil-asgard'),
  path.join(ROOT, 'src', 'routes', 'oil-game.js'),
  path.join(ROOT, 'src', 'services', 'oil-econ.js'),
  path.join(ROOT, 'src', 'services', 'oil-push-cron.js'),
  path.join(ROOT, 'migrations', 'V532__oil_game.sql'),
  path.join(ROOT, 'migrations', 'V532__oil_game_down.sql'),
  path.join(ROOT, 'tests', 'game-oil'),
];

const OIL_TOOLS = [
  'oil_dev_server.js', 'oil_econ_parity.js', 'oil_gate.js', 'oil_migrate_check.js',
  'oil_shots_screens.js', 'oil_client_sync_check.js', 'oil_tune_tiergrow.js',
  'game_oil_gen_art.js',
];
// oil_mojibake_check.js и lib/oil_mojibake.js содержат сами шаблоны порчи
// в виде строк и регэкспов — сканировать их бессмысленно, они всегда
// «находят» порчу в себе.

const EXT = new Set(['.js', '.mjs', '.css', '.html', '.json', '.sql', '.md']);

function walk(dir, out) {
  if (!fs.existsSync(dir)) return out;
  const st = fs.statSync(dir);
  if (st.isFile()) { out.push(dir); return out; }
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === 'quarantine' || name === 'assets') continue;
    walk(path.join(dir, name), out);
  }
  return out;
}

const files = [];
for (const t of TARGETS) walk(t, files);
for (const n of OIL_TOOLS) files.push(path.join(ROOT, 'tools', n));

let fail = 0;
let checked = 0;

for (const file of files) {
  if (!fs.existsSync(file)) continue;
  if (!EXT.has(path.extname(file).toLowerCase())) continue;
  checked += 1;

  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    console.log(`FAIL  ${path.relative(ROOT, file)} — не читается как UTF-8 (${e.message})`);
    fail += 1;
    continue;
  }

  const d = diagnose(text);
  if (!d.broken) continue;

  const rel = path.relative(ROOT, file);
  const share = mojibakeShare(text);
  if (d.kind === 'ufffd') {
    console.log(`FAIL  ${rel} — есть U+FFFD (битая кодировка)`);
  } else {
    console.log(`FAIL  ${rel} — mojibake (${d.kind}, доля ${(share * 100).toFixed(1)}%)`);
  }
  fail += 1;
}

console.log(`проверено файлов: ${checked}, дефектов: ${fail}`);
console.log(fail === 0 ? 'MOJIBAKE OK' : `MOJIBAKE FAIL: ${fail}`);
process.exit(fail === 0 ? 0 : 1);
