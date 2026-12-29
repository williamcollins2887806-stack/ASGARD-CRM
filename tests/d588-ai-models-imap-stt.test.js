#!/usr/bin/env node
'use strict';
/**
 * D-588 (25.12.2026) — правки по разбору логов 48ч:
 *
 *  1) deepseek 1017 → 1214 (RouterAI) и живой канал PlusVibe без :mint
 *     (модель :mint снята провайдером, HTTP 503);
 *  2) IMAP `Connection failed for account` — сетевой шум (ignore), а реальные
 *     ошибки авторизации IMAP по-прежнему medium;
 *  3) уведомления о пустой казне: `_recipients` не обращается к несуществующим
 *     колонкам `full_name`/`fio` (иначе 0 получателей, как было 24.12);
 *  4) STT: основной провайдер RouterAI, мёртвый ключ SpeechKit не должен
 *     валить расшифровку (backup-шлюз не блокирует RouterAI STT).
 *
 * Запуск: node tests/d588-ai-models-imap-stt.test.js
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
const models = require(path.join(ROOT, 'src/services/ai-models'));
const logMon = require(path.join(ROOT, 'src/services/log-monitor-cron'));

/* ─── 1. Модели ───────────────────────────────────────────────────────────── */
check('MODEL_DEFAULT = 1214', models.MODEL_DEFAULT, 'deepseek/deepseek-v4.1-flash-1214');
check('normalize 1017 → 1214',
  models.normalizeModelId('deepseek/deepseek-v4.1-flash-1017'),
  'deepseek/deepseek-v4.1-flash-1214');
check('normalize bare 1017 → 1214',
  models.normalizeModelId('deepseek-v4.1-flash-1017'),
  'deepseek/deepseek-v4.1-flash-1214');
check('PlusVibe default = живой 1214',
  models.toPlusVibeModelId(models.MODEL_DEFAULT), 'deepseek-v4.1-flash-1214');
check('PlusVibe 1017 → 1214 (без :mint)',
  models.toPlusVibeModelId('deepseek/deepseek-v4.1-flash-1017'), 'deepseek-v4.1-flash-1214');
check('PlusVibe :mint → 1214 (мёртвый канал снят)',
  models.toPlusVibeModelId('deepseek-v4.1-flash-1017:mint'), 'deepseek-v4.1-flash-1214');
check('в PLUSVIBE_MODEL_MAP нет :mint',
  Object.values(models.PLUSVIBE_MODEL_MAP).some((v) => /:mint/.test(v)), false);
check('FAST/LONG маппинг не сломан',
  [models.toPlusVibeModelId(models.MODEL_FAST), models.toPlusVibeModelId(models.MODEL_LONG)],
  ['google/gemini-3.8-flash', 'grok-4.7']);
check('FALLBACK_CHAIN начинается с 1214', models.FALLBACK_CHAIN[0], 'deepseek/deepseek-v4.1-flash-1214');

/* ─── 2. IMAP-шум ─────────────────────────────────────────────────────────── */
check('IMAP Connection failed → ignore (шум сети)',
  logMon.classifySeverity('[IMAP] Connection failed for account #112. Check IMAP_HOST and network access.'),
  'ignore');
check('IMAP auth failed остаётся medium',
  logMon.classifySeverity('Oct 22 12:00:00 host node[1]: [IMAP] Sync error account #112: Authentication failed'),
  'medium');
check('IMAP Sync error ECONNREFUSED по-прежнему ignore',
  logMon.classifySeverity('Oct 22 12:00:00 host node[1]: [IMAP] Sync error account #112:  (code=ECONNREFUSED)'),
  'ignore');

/* ─── 3. Уведомления о казне ──────────────────────────────────────────────── */
const watchSrc = fs.readFileSync(path.join(ROOT, 'src/services/llm-balance-watch-cron.js'), 'utf8');
const recipBlock = (watchSrc.match(/async function _recipients[\s\S]*?\n}/) || [''])[0];
check('_recipients не читает несуществующие колонки',
  /full_name|\bfio\b/.test(recipBlock), false);
check('_recipients читает name/login', /COALESCE\(name,\s*login/.test(recipBlock), true);
check('баланс-вотчер по умолчанию знает 1214',
  /deepseek\/deepseek-v4\.1-flash-1214/.test(watchSrc), true);

/* ─── 4. STT ──────────────────────────────────────────────────────────────── */
const sttSrc = fs.readFileSync(path.join(ROOT, 'src/services/transcribe-routerai.js'), 'utf8');
check('STT не падает на backup-шлюзе (нет активного throw backup_no_stt)',
  /throw .*backup_no_stt|err\.code\s*=\s*'backup_no_stt'/.test(sttSrc), false);
check('STT берёт первичный ключ RouterAI при sticky backup',
  /usePrimary\s*=\s*!ep\s*\|\|\s*ep\.gateway\s*===\s*'backup'/.test(sttSrc), true);

const skSrc = fs.readFileSync(path.join(ROOT, 'src/services/speechkit.js'), 'utf8');
check('SpeechKit по умолчанию только routerai (без мёртвых yandex/whisper)',
  /process\.env\.STT_PROVIDER \|\| 'routerai'\)/.test(skSrc), true);

const telSrc = fs.readFileSync(path.join(ROOT, 'src/routes/telephony.js'), 'utf8');
check('telephony transcribe принимает RouterAI STT',
  /transcribe-routerai'\)\.isConfiguredAsync\(\)/.test(telSrc), true);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
