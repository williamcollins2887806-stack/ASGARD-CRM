#!/usr/bin/env node
'use strict';
/**
 * D-587 — два дефекта из разбора логов 23.12.2026.
 *
 * 1) [Telephony] shoulder insert (src/routes/telephony.js):
 *    один параметр $6 стоял и в started_at (timestamptz), и в timestamp
 *    (timestamp без зоны) → Postgres 42P08 «inconsistent types deduced for
 *    parameter $6», плечо GSM молча не писалось в журнал (65 раз за неделю).
 *    Ловим «голый» $6 (без явного каста) в INSERT-плеча.
 *
 * 2) [staff-docs] avatar: spawn /opt/asgard-face/.venv/bin/python EACCES
 *    (src/services/employee-avatar.js): EACCES на python венва не должен
 *    ронять портрет — уходим на системный Pillow, а не отдаём avatar_failed.
 *    Ловим, что все три catch-гарда перечисляют EACCES.
 *
 * Запуск: node tests/d587-shoulder-insert-avatar.test.js
 */
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
}

const ROOT = path.resolve(__dirname, '..');

/* ─── 1. shoulder insert $6 ───────────────────────────────────────────────── */
const telSrc = fs.readFileSync(path.join(ROOT, 'src/routes/telephony.js'), 'utf8');
const m = telSrc.match(/INSERT INTO call_history \([\s\S]*?updated_at = NOW\(\)/);
check('shoulder INSERT найден', !!m, true);
const sql = m ? m[0] : '';

// Голый $6 — токен, за которым НЕ идёт '::'. Именно он давал 42P08.
const bare6 = /\$6(?!\s*::)/.test(sql);
check('нет голого $6 (без каста)', bare6, false);
check('$6 приведён к timestamptz для started_at',
  sql.includes('$6::timestamptz'), true);
check('timestamp получает московское wall-clock',
  sql.includes('$6::timestamptz::timestamp'), true);
check('$7 (ended_at) тоже с кастом', sql.includes('$7::timestamptz'), true);

// Негативный контроль: старый SQL с голым $6 детектор обязан ловить.
const oldSql = sql.replace('$6::timestamptz::timestamp', '$6');
check('негативный контроль: старый SQL с голым $6 ловится',
  /\$6(?!\s*::)/.test(oldSql), true);

/* ─── 2. EACCES на python venv не валит портрет ───────────────────────────── */
const avSrc = fs.readFileSync(path.join(ROOT, 'src/services/employee-avatar.js'), 'utf8');
const catchGuards = avSrc.match(/if \(!\/[^\n]*ENOENT[^\n]*\)/g) || [];
check('в employee-avatar есть catch-гарды', catchGuards.length >= 3, true);
check('все catch-гарды терпят EACCES',
  catchGuards.every((g) => /EACCES/.test(g)), true);

// Негативный контроль: старый гард без EACCES детектор обязан считать дефектом.
const oldGuard = 'if (!/ENOENT|not recognized|No module named|ImportError/i.test(String(e.message || \'\')))';
check('негативный контроль: старый гард без EACCES ловится',
  catchGuards.every((g) => /EACCES/.test(g)) && !/EACCES/.test(oldGuard), true);

/* ─── 3. install.sh закрепляет ACL для ubuntu ─────────────────────────────── */
const installSrc = fs.readFileSync(path.join(ROOT, 'face-id/deploy/install.sh'), 'utf8');
check('install.sh выдаёт ACL ubuntu на /opt/asgard-face',
  /setfacl\s+-m\s+u:ubuntu:r-x\s+"?\$APP"?/.test(installSrc), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
