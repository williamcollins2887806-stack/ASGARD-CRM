/**
 * D-579: гейт трёх уровней важности пушей LogMonitor (19.12.2026).
 *
 * Заказчик: «переделай пуши от Мимира по логам на обычные, средние, срочные;
 * срочные — мешают пользователям работать, средние — слегка заметны, обычные —
 * не срочные и не пользовательские; чтобы шум не шёл».
 *
 * Проверяем:
 *   1) срочные: HTTP 500 /api/**, падение UI [client-error], runtime-баги,
 *      UnhandledRejection, падение процесса (SIGKILL/Failed with result);
 *   2) средние: рендер общей папки, реальная ошибка IMAP, Data API, MimirLive,
 *      attendance_mark_failed, неизвестная L50-ошибка;
 *   3) обычные (без пуша): ScanOCR, RecordingFetcher, JobQueue, MimirLive-шум
 *      не сюда — MimirLive в средних; сетевые таймауты, битый JSON;
 *   4) ignore: известный шум (request completed 200, client-error-раньше был
 *      шумом — теперь срочный, см. п.1), RecordingFetcher и т.п.
 *   5) analyzeLines группирует и считает по уровням; 5xx с reqId находит URL;
 *   6) negative control: обычная info-строка не попадает никуда.
 *
 * Запуск: node tests/log-monitor-severity.test.js
 */
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const mod = require(path.join(ROOT, 'src', 'services', 'log-monitor-cron.js'));

let pass = 0, fail = 0;
const failures = [];
function ok(name, extra) { pass++; console.log(`PASS  ${name}${extra ? '  — ' + extra : ''}`); }
function bad(name, extra) { fail++; failures.push(name + (extra ? ' — ' + extra : '')); console.log(`FAIL  ${name}${extra ? '  — ' + extra : ''}`); }

const lines = {
  http500: 'Dec 18 13:29:50 host node[1]: {"level":30,"time":1,"reqId":"req-2u4","res":{"statusCode":500},"msg":"request completed"}',
  http500in: 'Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"reqId":"req-2u4","req":{"method":"GET","url":"/api/payment-invoices/665"},"msg":"incoming request"}',
  clientUi: 'Dec 18 19:17:21 host node[1]: {"level":50,"time":1,"source":"m","kind":"boundary","message":"Cannot access \'K\' before initialization.","msg":"[client-error]"}',
  refErr: 'Dec 17 13:29:05 host node[1]: {"level":50,"time":1,"err":{"type":"ReferenceError","message":"flowForHistory is not defined"},"msg":"Unhandled Promise Rejection"}',
  sigkill: 'Oct 20 10:55:43 host systemd[1]: asgard-crm.service: Failed with result \'timeout\'.',
  doubleResp: 'Oct 20 12:00:00 host node[1]: Reply was already sent, did you forget to "return reply" in the "/api/telephony/missed" route?',
  render: 'Dec 18 13:00:00 host node[1]: {"level":40,"time":1,"err":"soffice failed","msg":"[shared-drive/render] FAIL ObshayaAsgard/x.xls"}',
  imapAuth: 'Oct 22 12:00:00 host node[1]: [IMAP] Sync error account #112: Authentication failed',
  dataApi: 'Dec 16 19:04:04 host node[1]: {"level":50,"time":1,"err":"boom","msg":"Data API GET [reminders]:"}',
  mimirLive: 'Dec 19 13:42:08 host node[1]: {"level":40,"time":1,"code":"insufficient_funds","msg":"[MimirLive] ошибка шлюза"}',
  attendance: 'Dec 17 15:03:10 host node[1]: {"level":50,"time":1,"err":{"type":"DatabaseError","message":"numeric field overflow"},"msg":"attendance_mark_failed"}',
  unknownL50: 'Dec 16 12:00:00 host node[1]: {"level":50,"time":1,"msg":"something unexpected"}',
  scanOcr: 'Dec 18 20:42:26 host node[1]: {"level":40,"time":1,"err":"dup","msg":"[ScanOCR] ошибка файла"}',
  recording: 'Dec 18 23:36:33 host node[1]: {"level":40,"time":1,"msg":"[RecordingFetcher] Basic stats poll error: Mango returned an unreadable response"}',
  jobQueue: 'Dec 18 12:00:00 host node[1]: {"level":50,"time":1,"msg":"[JobQueue] Worker error: Connection terminated due to connection timeout"}',
  dbTimeout: 'Dec 17 18:37:22 host node[1]: {"level":50,"time":1,"err":"Connection terminated due to connection timeout","msg":"Connection terminated due to connection timeout"}',
  badJson: 'Dec 19 13:13:54 host node[1]: {"level":40,"time":1,"err":"Expected property name or \'}\' in JSON at position 1","url":"/api/auth/login","msg":"Expected property name or \'}\' in JSON at position 1"}',
  imapNet: 'Oct 22 12:00:00 host node[1]: [IMAP] Sync error account #112: read ECONNRESET',
  access: '{"level":30,"time":1,"reqId":"req-1","msg":"request completed"}',
  info: '{"level":30,"time":1,"msg":"[JobQueue] Worker started"}',
  rateLimit: 'Dec 16 18:58:51 host node[1]: {"level":40,"time":1,"err":"Rate limit exceeded, retry in 1 minute","url":"/api/auth/login","msg":"Rate limit exceeded, retry in 1 minute"}',
};

const expect = [
  [lines.http500, 'urgent', 'HTTP 500 (access-лог)'],
  [lines.clientUi, 'urgent', 'падение UI [client-error]'],
  [lines.refErr, 'urgent', 'UnhandledRejection runtime'],
  [lines.sigkill, 'urgent', 'systemd Failed with result'],
  [lines.doubleResp, 'urgent', 'двойной ответ'],
  [lines.render, 'medium', 'рендер общей папки'],
  [lines.imapAuth, 'medium', 'реальная ошибка IMAP'],
  [lines.dataApi, 'medium', 'Data API GET'],
  [lines.mimirLive, 'medium', 'MimirLive шлюз'],
  [lines.attendance, 'medium', 'attendance_mark_failed'],
  [lines.unknownL50, 'medium', 'неизвестная L50'],
  [lines.scanOcr, 'normal', 'ScanOCR фон'],
  [lines.recording, 'ignore', 'RecordingFetcher — NOISE'],
  [lines.jobQueue, 'normal', 'JobQueue фон'],
  [lines.dbTimeout, 'normal', 'таймаут БД'],
  [lines.badJson, 'normal', 'битый JSON клиента'],
  [lines.rateLimit, 'normal', 'rate limit логина'],
];

for (const [line, want, label] of expect) {
  const got = mod.classifySeverity(line);
  if (got === want) ok(`${label}: ${want}`);
  else bad(`${label}: ждали ${want}, получили ${got}`, line.slice(0, 90));
}

// ignore: известный шум и обычные строки
const ignores = [
  [lines.access, 'access 200'],
  [lines.imapNet, 'сетевой обрыв IMAP (NOISE)'],
  [lines.info, 'обычная info-строка'],
  ['Oct 22 12:00:00 host node[1]: [IMAP] Sync error account #112: Unexpected close', 'IMAP Unexpected close'],
];
for (const [line, label] of ignores) {
  const got = mod.classifySeverity(line);
  if (got === 'ignore') ok(`ignore: ${label}`);
  else bad(`ignore: ${label} — получили ${got}`);
}

// 5xx с reqId: URL находится по карте incoming request → urgent, если /api/**
(function reqUrlMap() {
  const a = mod.analyzeLines([lines.http500in, lines.http500]);
  if (a.counts.urgent === 1 && /HTTP 500 \/api\/payment-invoices\/665/.test(a.urgent[0].text)) {
    ok('5xx находит URL по reqId и даёт urgent', a.urgent[0].text);
  } else {
    bad('5xx находит URL по reqId и даёт urgent', JSON.stringify(a.urgent));
  }
  const b = mod.analyzeLines([lines.http500]);
  if (b.counts.urgent === 1) ok('5xx без incoming-строки всё равно urgent', b.urgent[0].text);
  else bad('5xx без incoming-строки всё равно urgent', JSON.stringify(b));
})();

// Группировка и счётчики
(function grouping() {
  const arr = [lines.scanOcr, lines.scanOcr, lines.render, lines.http500, lines.access, lines.info, lines.imapNet];
  const a = mod.analyzeLines(arr);
  const okAll = a.counts.urgent === 1 && a.counts.medium === 1 && a.counts.normal === 2
    && a.normal.length === 1 && a.normal[0].n === 2;
  if (okAll) ok('analyzeLines группирует и считает по уровням', JSON.stringify(a.counts));
  else bad('analyzeLines группирует и считает по уровням', JSON.stringify(a));
})();

// Набор «шумового» типичного окна (как сегодня на проде) — пушить мешает только urgent/medium
(function noiseNotSpam() {
  const spam = [];
  for (let i = 0; i < 50; i++) spam.push(lines.scanOcr);
  for (let i = 0; i < 20; i++) spam.push(lines.recording);
  for (let i = 0; i < 10; i++) spam.push(lines.badJson);
  for (let i = 0; i < 10; i++) spam.push(lines.dbTimeout);
  const a = mod.analyzeLines(spam);
  if (a.counts.urgent === 0 && a.counts.medium === 0 && a.counts.normal === 70) {
    ok('типичный шумной фон: 0 urgent / 0 medium (пуша не будет)');
  } else {
    bad('типичный шумной фон: 0 urgent / 0 medium (пуша не будет)', JSON.stringify(a.counts));
  }
})();

console.log(`\nитог: ${pass}/${pass + fail}`);
if (fail) {
  console.log('FAIL:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
console.log('LOG_MONITOR_SEVERITY_OK');
