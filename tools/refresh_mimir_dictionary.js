'use strict';
/**
 * refresh_mimir_dictionary.js — пополнение словаря T9 из новых переписок.
 *
 * ── Задача ────────────────────────────────────────────────────────────────
 * Словарь должен расти вместе с языком РП: появился новый объект, новая
 * терминология — подсказки должны её знать. Скрипт делает полный цикл:
 *
 *   1. снимает реплики РП из `mimir_messages` (dump_mimir_messages.js);
 *   2. пересобирает `ruWords.js` из общего словаря + переписки
 *      (build_ru_words.py);
 *   3. если словарь реально изменился — пересобирает мобильный бандл и
 *      перекладывает его в `public/m`;
 *   4. пишет отчёт, сколько слов прибавилось.
 *
 * ── Как часто ─────────────────────────────────────────────────────────────
 * Раз в сутки ночью: чаще смысла нет (переписка прирастает медленно), а
 * каждая пересборка — это 10–20 секунд vite. Cron на сервере:
 *
 *     30 3 * * *  cd /var/www/asgard-crm && node tools/refresh_mimir_dictionary.js
 *
 * ── Почему не трогаем бандл при отсутствии изменений ──────────────────────
 * Пересборка меняет хеш чанка, браузеры РП качают его заново. Если словарь
 * не изменился — незачем.
 *
 * Usage:
 *   node tools/refresh_mimir_dictionary.js            # полный цикл
 *   node tools/refresh_mimir_dictionary.js --dry      # только проверить
 *   node tools/refresh_mimir_dictionary.js --no-build # без пересборки бандла
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DICT = path.join(ROOT, 'public', 'mobile-app', 'src', 'lib', 'ruWords.js');
const STATE = path.join(ROOT, 'tests', 'reports', '.dict-refresh.json');

const dry = process.argv.includes('--dry');
const noBuild = process.argv.includes('--no-build');

function run(cmd, args, opts) {
  return execFileSync(cmd, args, Object.assign({
    cwd: ROOT, encoding: 'utf8', timeout: 600000, maxBuffer: 32 * 1024 * 1024
  }, opts || {}));
}

function fileHash(p) {
  if (!fs.existsSync(p)) return '';
  return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
}

function log(msg) {
  console.log('[dict] ' + msg);
}

(async () => {
  const before = fileHash(DICT);
  log('словарь до: ' + (before ? before.slice(0, 10) : 'нет'));

  // 1. Свежая выгрузка переписки. Не критична: если ssh недоступен,
  //    пересобираем из того, что уже лежит.
  try {
    const out = run(process.execPath, [path.join(__dirname, 'dump_mimir_messages.js')]);
    log(out.trim().split('\n').pop());
  } catch (e) {
    log('выгрузка переписки не удалась, беру прошлую: '
      + String(e.message).split('\n')[0].slice(0, 120));
  }

  // 2. Пересборка словаря.
  try {
    const isWin = process.platform === 'win32';
    const py = isWin ? 'python' : 'python3';
    const args = isWin ? ['-X', 'utf8', path.join(__dirname, 'build_ru_words.py')]
      : [path.join(__dirname, 'build_ru_words.py')];
    const out = run(py, args);
    log(out.trim().split('\n').slice(-2).join(' | '));
  } catch (e) {
    log('сборка словаря упала: ' + String(e.message).split('\n')[0].slice(0, 160));
    process.exit(1);
  }

  const after = fileHash(DICT);
  log('словарь после: ' + (after ? after.slice(0, 10) : 'нет'));

  if (before === after) {
    log('изменений нет — пересборка бандла не нужна');
    if (!dry) {
      fs.mkdirSync(path.dirname(STATE), { recursive: true });
      fs.writeFileSync(STATE, JSON.stringify({
        checked_at: new Date().toISOString(), changed: false, hash: after
      }, null, 2));
    }
    console.log('DICT_UNCHANGED');
    return;
  }

  if (dry) {
    log('DRY: словарь изменился, бандл не пересобираю');
    console.log('DICT_CHANGED');
    return;
  }

  if (noBuild) {
    log('--no-build: словарь обновлён, бандл не тронут');
    console.log('DICT_CHANGED_NO_BUILD');
    return;
  }

  // 3. Пересборка мобильного бандла и зеркало в public/m.
  try {
    const out = run('npm', ['--prefix', 'public/mobile-app', 'run', 'build'],
      { shell: process.platform === 'win32' });
    const line = out.split('\n').filter((l) => /Mimir-|built in/.test(l)).join(' ');
    log('сборка: ' + line.slice(0, 160));
  } catch (e) {
    log('сборка мобильного упала: ' + String(e.message).split('\n')[0].slice(0, 200));
    process.exit(1);
  }
  try {
    run(process.execPath, [path.join(__dirname, 'sync-mobile-dist.js')]);
    log('бандл зеркалирован в public/m');
  } catch (e) {
    log('sync-mobile-dist упал: ' + String(e.message).split('\n')[0].slice(0, 160));
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify({
    checked_at: new Date().toISOString(), changed: true, hash: after
  }, null, 2));
  console.log('DICT_UPDATED');
})();
