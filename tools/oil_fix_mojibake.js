/**
 * Лечение mojibake в файлах ASGARD OIL.
 *
 *   node tools/oil_fix_mojibake.js --dry    показать, что будет исправлено
 *   node tools/oil_fix_mojibake.js          исправить
 *
 * Идемпотентно: корректный текст не трогается, повторный запуск — no-op.
 * Запись только явным utf8 без BOM, с контрольным чтением после записи
 * (правило protect-prod-shell.mdc п.2: никаких правок UTF-8 «кодировкой
 * по умолчанию» — именно так файл и был испорчен).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { diagnose } = require('./lib/oil_mojibake');

const ROOT = path.resolve(__dirname, '..');
const DRY = process.argv.includes('--dry');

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
  'oil_mojibake_check.js', 'oil_fix_mojibake.js', 'oil_shots_screens.js',
  'oil_client_sync_check.js', 'oil_tune_tiergrow.js', 'game_oil_gen_art.js',
];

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

const all = [];
for (const t of TARGETS) walk(t, all);
for (const n of OIL_TOOLS) all.push(path.join(ROOT, 'tools', n));

let checked = 0;
let fixedCount = 0;
let unresolved = 0;

for (const file of all) {
  if (!fs.existsSync(file)) continue;
  if (!EXT.has(path.extname(file).toLowerCase())) continue;
  checked += 1;

  const text = fs.readFileSync(file, 'utf8');
  const d = diagnose(text);
  if (!d.broken) continue;

  const rel = path.relative(ROOT, file);

  if (!d.fixed) {
    unresolved += 1;
    console.log(`UNRESOLVED  ${rel} — ${d.kind}: обратная перекодировка не сходится, нужен ручной разбор`);
    continue;
  }

  console.log(`${DRY ? 'WOULD FIX' : 'FIXED'}  ${rel} — ${d.kind} (${d.encoding})`);

  if (!DRY) {
    fs.writeFileSync(file, d.fixed, 'utf8');
    const after = fs.readFileSync(file, 'utf8');
    if (diagnose(after).broken) {
      console.log(`  !! после записи файл всё ещё битый: ${rel}`);
      unresolved += 1;
      continue;
    }
  }
  fixedCount += 1;
}

console.log(`\nпроверено: ${checked}, ${DRY ? 'к исправлению' : 'исправлено'}: ${fixedCount}, нерешённых: ${unresolved}`);
process.exit(unresolved === 0 ? 0 : 1);
