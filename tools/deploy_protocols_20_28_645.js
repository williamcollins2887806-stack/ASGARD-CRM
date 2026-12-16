'use strict';

/**
 * Точечная выкатка протоколов на прод: файлы + миграции V495–V497.
 *
 * Почему отдельный скрипт, а не полный деплой public/:
 * в рабочем дереве лежат незавершённые чужие правки (face-id, ting-tv, tkp,
 * doc_preview). Полный public/ или src/ затащил бы их на прод и затёр работу
 * другой сессии. Здесь — явный список файлов партии.
 *
 * Порядок (важен):
 *   0. снапшот (уже сделан отдельно);
 *   1. миграции БД через psql в порядке V495 → V496 → V497;
 *   2. файлы (tar на сервер, распаковка);
 *   3. node --check каждого .js;
 *   4. рестарт + health-wait;
 *   5. отчёт.
 *
 * Запуск: node tools/deploy_protocols_20_28_645.js [--dry]
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const SSH_HOST = 'root@92.242.61.184';
const SSH_KEY = path.join(process.env.USERPROFILE || process.env.HOME || '', '.ssh', 'asgard_crm_deploy');
const REMOTE = '/var/www/asgard-crm';
const DRY = process.argv.includes('--dry');

const FILES = [
  /* новые модули — обязаны приехать ДО тех, кто их требует */
  'src/services/protocol-letterhead.js',
  'src/services/protocol-sanitize.js',
  'src/services/protocol-structure.js',
  'src/services/protocol-docx.js',
  'src/services/protocol-draft.js',
  'src/prompts/protocol-prompt.js',
  'src/routes/protocols.js',
  /* клиент */
  'public/assets/js/protocol_print.js',
  'public/assets/js/protocol_editor.js',
  'public/assets/js/protocols_page.js',
  'public/assets/js/meet_api.js',
  'public/assets/js/meeting_card.js',
  'public/assets/css/meet.css',
  /* картинка бланка */
  'public/assets/img/protocol_letterhead_logo.png'
];

const MIGRATIONS = [
  'migrations/V495__protocol_letterhead.sql',
  'migrations/V496__interview_ai_review.sql',
  'migrations/V497__protocol_resume.sql'
];

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(' ')} → ${r.status}\n${r.stderr || r.stdout || ''}`);
  }
  return r;
}

function ssh(script) {
  /* Перевод строк в LF обязателен: bash на проде падает на \r. */
  const lf = String(script).replace(/\r\n/g, '\n');
  return sh('ssh', ['-i', SSH_KEY, '-o', 'BatchMode=yes', SSH_HOST, 'bash -s'], { input: lf });
}

function scp(local, remote) {
  return sh('scp', ['-i', SSH_KEY, '-o', 'BatchMode=yes', local, `${SSH_HOST}:${remote}`]);
}

function main() {
  console.log('=== деплой протоколов ' + (DRY ? '(DRY RUN)' : '') + ' ===');

  /* Проверка, что все файлы существуют локально. */
  const missing = FILES.filter((f) => !fs.existsSync(path.join(ROOT, f)))
    .concat(MIGRATIONS.filter((f) => !fs.existsSync(path.join(ROOT, f))));
  if (missing.length) {
    console.error('НЕТ ФАЙЛОВ: ' + missing.join(', '));
    process.exit(1);
  }
  console.log('файлов: ' + FILES.length + ', миграций: ' + MIGRATIONS.length);

  /* Синтаксис локально — до отправки. */
  for (const f of FILES.filter((x) => x.endsWith('.js'))) {
    const r = spawnSync(process.execPath, ['--check', path.join(ROOT, f)], { encoding: 'utf8' });
    if (r.status !== 0) {
      console.error('СИНТАКСИС: ' + f + '\n' + r.stderr);
      process.exit(1);
    }
  }
  console.log('синтаксис локальный: OK');

  if (DRY) { console.log('DRY — выходим'); return; }

  /* 1. Миграции. */
  console.log('\n[1/4] миграции');
  for (const m of MIGRATIONS) {
    const name = path.basename(m).replace(/\.sql$/, '');
    /* Применяем, только если записи в журнале нет — иначе .docx сломается
       от повторного ALTER. */
    const check = ssh(`PGPASSWORD=123456789 psql -U asgard -d asgard_crm -tAc "SELECT 1 FROM migrations WHERE name = '${name}'"`);
    if (String(check.stdout).trim() === '1') {
      console.log('  ' + name + ': уже применена, пропуск');
      continue;
    }
    scp(path.join(ROOT, m), '/tmp/mig.sql');
    /* source='targeted' — допустимое значение по constraint
       migrations_source_check (runner|targeted|manual|backfill|seed).
       'deploy' constraint не пропускает — на этом первый прогон упал. */
    const run = ssh([
      'export PGPASSWORD=123456789',
      `psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -f /tmp/mig.sql`,
      `psql -U asgard -d asgard_crm -v ON_ERROR_STOP=1 -c "INSERT INTO migrations (name, source, note) VALUES ('${name}', 'targeted', 'Meet 3.0: официальный бланк, заключение ИИ, резюме') ON CONFLICT (name) DO NOTHING"`
    ].join('\n'));
    if (run.status !== 0) {
      console.error('  МИГРАЦИЯ УПАЛА: ' + name + '\n' + run.stderr + run.stdout);
      process.exit(1);
    }
    console.log('  ' + name + ': применена');
  }

  /* 2. Файлы: tar → scp → распаковка. Одиночный scp рвётся на множестве файлов. */
  console.log('\n[2/4] файлы');
  const tarLocal = path.join(ROOT, 'tmp', 'protocols-batch.tar.gz');
  const tarArgs = ['-czf', tarLocal, '-C', ROOT].concat(FILES);
  sh('tar', tarArgs);
  console.log('  архив: ' + fs.statSync(tarLocal).size + ' байт');
  scp(tarLocal, '/tmp/protocols-batch.tar.gz');
  const untar = ssh([
    `cd ${REMOTE}`,
    'tar xzf /tmp/protocols-batch.tar.gz',
    'echo "распаковано"'
  ].join('\n'));
  console.log('  ' + String(untar.stdout).trim());

  /* 3. Проверка на сервере: файлы на месте и синтаксис. */
  console.log('\n[3/4] проверка на сервере');
  const verify = ssh([
    `cd ${REMOTE}`,
    ...FILES.filter((f) => f.endsWith('.js')).map((f) => `node --check ${f} || echo "FAIL ${f}"`),
    'echo "--- наличие ---"',
    'ls -la src/services/protocol-letterhead.js src/services/protocol-sanitize.js src/services/protocol-docx.js | awk \'{print $5, $9}\'',
    'echo "--- md5 ---"',
    'md5sum src/services/protocol-docx.js src/services/protocol-structure.js src/services/protocol-sanitize.js'
  ].join('\n'));
  console.log(String(verify.stdout));
  if (String(verify.stdout).includes('FAIL ')) {
    console.error('СИНТАКСИС НА СЕРВЕРЕ УПАЛ');
    process.exit(1);
  }

  /* 4. Рестарт и health. */
  console.log('\n[4/4] рестарт');
  const restart = ssh([
    'systemctl restart asgard-crm',
    'sleep 6',
    'systemctl is-active asgard-crm',
    'curl -s -o /dev/null -w "health=%{http_code}\\n" http://127.0.0.1:3000/api/health'
  ].join('\n'));
  console.log(String(restart.stdout));

  fs.unlinkSync(tarLocal);
  console.log('\nГОТОВО');
}

try { main(); } catch (e) {
  console.error('ОШИБКА: ' + (e && e.message ? e.message : e));
  process.exit(1);
}
