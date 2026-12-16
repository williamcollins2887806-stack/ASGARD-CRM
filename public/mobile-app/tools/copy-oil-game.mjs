/**
 * Кладёт ASGARD OIL внутрь мобильного приложения перед сборкой.
 *
 * Почему копированием, а не «просто положим рядом». Vite собирает приложение
 * в dist/ и при каждом `npm run build` очищает каталог. Если положить игру
 * в dist/ руками, следующая сборка её сотрёт. Штатный путь — public/:
 * всё его содержимое Vite копирует в dist как есть.
 *
 * Игра при этом остаётся ОДНИМ источником в public/game/oil-asgard/ и не
 * дублируется в git: копия появляется только в артефакте сборки.
 *
 *   node tools/copy-oil-game.mjs          перед vite build
 *   node tools/copy-oil-game.mjs --clean  убрать копию
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(APP_ROOT, '..', '..');

const SRC = path.join(REPO_ROOT, 'public', 'game', 'oil-asgard');
// внутри приложения игра живёт по тому же относительному адресу,
// что и на сервере: /m/game/oil-asgard/
const DEST = path.join(APP_ROOT, 'public', 'game', 'oil-asgard');

const CLEAN = process.argv.includes('--clean');

/** Не везём на телефон то, что нужно только разработке. */
const SKIP_DIRS = new Set(['demo', 'art', '_pump-kinematics.mjs']);
const SKIP_FILES = new Set([
  'pump-demo.html', '_pump-kinematics.mjs', '_pump-sweep.mjs',
  '_pump-vertical.mjs', '_smoke.mjs', 'sw.js',
]);

function rmrf(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

if (CLEAN) {
  rmrf(DEST);
  // подчищаем пустые каталоги, чтобы не оставлять следов
  for (const p of [path.join(APP_ROOT, 'public', 'game')]) {
    try { fs.rmdirSync(p); } catch { /* не пусто или уже нет */ }
  }
  console.log('[oil] копия игры удалена');
  process.exit(0);
}

if (!fs.existsSync(SRC)) {
  console.error(`[oil] НЕТ исходника игры: ${SRC}`);
  process.exit(1);
}

rmrf(DEST);
fs.mkdirSync(DEST, { recursive: true });

let files = 0;
let bytes = 0;

function copyDir(from, to, top = false) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory() && SKIP_DIRS.has(entry.name)) continue;
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyDir(a, b);
    } else if (entry.isFile()) {
      if (SKIP_FILES.has(entry.name)) continue;
      fs.copyFileSync(a, b);
      const st = fs.statSync(b);
      bytes += st.size;
      files += 1;
    }
  }
}

copyDir(SRC, DEST);

// Манифест игры должен жить по адресу приложения, а scope — /m/game/oil-asgard/
const manifestPath = path.join(DEST, 'manifest.json');
if (fs.existsSync(manifestPath)) {
  const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  m.start_url = '/m/game/oil-asgard/index.html';
  m.scope = '/m/game/oil-asgard/';
  m.id = '/m/game/oil-asgard/';
  fs.writeFileSync(manifestPath, `${JSON.stringify(m, null, 2)}\n`, 'utf8');
}

// В index.html игры пути к manifest и sw относительные — они работают
// и в /game/, и в /m/game/, поэтому переписывать ничего не нужно.
console.log(`[oil] игра скопирована: ${files} файлов, ${(bytes / 1024 / 1024).toFixed(1)} МБ → public/game/oil-asgard`);
