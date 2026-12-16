#!/usr/bin/env node
/**
 * lint-all.js — единый прогон линта по всем областям проекта.
 *
 * ── Зачем (D-567, 13.12.2026) ────────────────────────────────────────────────
 * В `package.json` стояло:
 *     eslint src/ … && eslint public/assets/js/ …
 * Оператор `&&` останавливает цепочку на первом ненулевом коде выхода. ESLint
 * возвращает 1, когда нашёл ошибки, — значит, пока бэкенд красный, фронтенд
 * НЕ ЛИНТОВАЛСЯ ВООБЩЕ, и его ошибки не существовали для того, кто смотрит
 * на итог. Именно так 13.12.2026 «8 ошибок» скрывали ещё 5: после починки
 * бэкенда всплыли `no-useless-catch` и `no-unreachable` во фронтенде.
 *
 * Здесь прогоны НЕЗАВИСИМЫ: каждый выполняется всегда, итог общий, код
 * выхода 1 — если хоть где-то есть ошибка. Код 2 — ошибка конфигурации
 * (это не «находки», это сломанный линт: его нельзя путать с обычным 1).
 *
 * Использование:
 *     node tools/lint-all.js            # проверка
 *     node tools/lint-all.js --fix      # проверка + автоисправление
 */

'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ESLINT_BIN = path.join(ROOT, 'node_modules', 'eslint', 'bin', 'eslint.js');

const FIX = process.argv.includes('--fix');

/**
 * Области линта. Состав ровно тот же, что был в `scripts.lint`, — задача
 * этого файла починить оболочку, а не расширить охват. Конфиги объявлены
 * `root: true`, вложенных `.eslintrc` в каталогах нет, поэтому поведение
 * совпадает с прежними вызовами один в один.
 */
const AREAS = [
  { name: 'backend', target: 'src/', config: '.eslintrc.json', ext: '.js', noEslintrc: false },
  { name: 'frontend', target: 'public/assets/js/', config: '.eslintrc.frontend.json', ext: '.js', noEslintrc: true },
];

/** Один прогон. Возвращает {errors, warnings, files, findings[], configError}. */
function runArea(area) {
  const args = [
    area.target,
    '--ext', area.ext,
  ];
  // Ровно как было в scripts.lint: фронтенд линтуется без каскада eslintrc,
  // бэкенд — с каскадом (вложенных .eslintrc нет, поведение то же).
  if (area.noEslintrc) args.push('--no-eslintrc');
  args.push('-c', area.config, '-f', 'json');
  if (FIX) args.push('--fix');

  const r = spawnSync(process.execPath, [ESLINT_BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });

  // 0 — чисто, 1 — есть находки, 2 — сломан конфиг/парсер (это дефект линта).
  if (r.status !== 0 && r.status !== 1) {
    return {
      configError: true,
      stderr: String(r.stderr || r.stdout || '').trim().slice(0, 2000),
      errors: 0, warnings: 0, files: 0, findings: [],
    };
  }

  let report;
  try {
    report = JSON.parse(r.stdout || '[]');
  } catch (e) {
    return {
      configError: true,
      stderr: 'не разобран JSON-отчёт: ' + e.message,
      errors: 0, warnings: 0, files: 0, findings: [],
    };
  }

  const findings = [];
  let errors = 0;
  let warnings = 0;
  for (const file of report) {
    errors += file.errorCount || 0;
    warnings += file.warningCount || 0;
    for (const m of file.messages || []) {
      if (m.severity !== 2) continue;            // 2 = error, 1 = warning
      findings.push({
        file: path.relative(ROOT, file.filePath),
        line: m.line || 0,
        col: m.column || 0,
        rule: m.ruleId || '(parser)',
        message: m.message,
      });
    }
  }

  return { configError: false, errors, warnings, files: report.length, findings };
}

function main() {
  if (!require('fs').existsSync(ESLINT_BIN)) {
    console.error('ESLint не найден: ' + ESLINT_BIN);
    console.error('Выполните `npm install`.');
    process.exit(2);
  }

  let totalErrors = 0;
  let totalWarnings = 0;
  let totalFiles = 0;
  let broken = false;

  for (const area of AREAS) {
    const res = runArea(area);

    if (res.configError) {
      broken = true;
      console.log(`\n[${area.name}] ОШИБКА КОНФИГУРАЦИИ (${area.target}):`);
      console.log(res.stderr);
      continue;
    }

    totalErrors += res.errors;
    totalWarnings += res.warnings;
    totalFiles += res.files;

    console.log(`[${area.name}] ${area.target} — ${res.files} файлов, `
      + `${res.errors} ошибок, ${res.warnings} предупреждений`);

    // Ошибки печатаем сразу под своей областью: так видно, ГДЕ проблема.
    // Предупреждения не печатаем — их тысячи, они не гейт.
    for (const f of res.findings) {
      console.log(`    ${f.file}:${f.line}:${f.col}  ${f.rule}  ${f.message}`);
    }
  }

  console.log('');
  console.log(`ИТОГ: ${totalFiles} файлов, ${totalErrors} ошибок, ${totalWarnings} предупреждений`);

  if (broken) {
    console.log('ЛИНТ СЛОМАН — исправьте конфигурацию.');
    process.exit(2);
  }
  if (totalErrors > 0) {
    console.log(`ПРОВАЛ — ${totalErrors} ошибок.`);
    process.exit(1);
  }
  console.log('OK — ошибок нет.');
}

// Экспорт для теста-стража: проверяем, что сломанный конфиг даёт код 2,
// а не «просто находки» (иначе гейт молча позеленеет).
if (require.main === module) main();

module.exports = { AREAS, runArea };
