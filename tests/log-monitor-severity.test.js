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
  [lines.recording, 'normal', 'RecordingFetcher — фон (в сводке)'],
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
  if (a.counts.urgent === 0 && a.counts.medium === 0 && a.counts.normal === 90) {
    ok('типичный шумной фон: 0 urgent / 0 medium (пуша не будет)');
  } else {
    bad('типичный шумной фон: 0 urgent / 0 medium (пуша не будет)', JSON.stringify(a.counts));
  }
})();

// ── Регрессии по L3-верификатору 19.12.2026 ─────────────────────────────────
(function verifierRegressions() {
  const cases = [
    ['Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"res":{"statusCode":500},"req":{"method":"GET","url":"/assets/img/a.jpg"},"msg":"request completed"}', 'normal', '5xx на .jpg — статика, обычный'],
    ['Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"res":{"statusCode":500},"req":{"method":"GET","url":"/api/health"},"msg":"request completed"}', 'urgent', '5xx на /api/health — срочный'],
    ['Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"res":{"statusCode":503},"req":{"method":"GET","url":"/manifest.json"},"msg":"request completed"}', 'normal', '5xx на manifest — обычный'],
    // 5. SIGKILL и UnhandledRejection без слова Promise
    ['Dec 18 22:10:21 host systemd[1]: asgard-crm.service: Main process exited, code=killed, signal=SIGKILL', 'urgent', 'systemd signal=SIGKILL — срочный'],
    ['Dec 18 22:10:21 host node[1]: SIGKILL received', 'urgent', 'текстовый SIGKILL — срочный'],
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"msg":"UnhandledRejection: boom"}', 'urgent', 'UnhandledRejection без Promise — срочный'],
    // 3. реальные ошибки IMAP аутентификации → medium (сеть отсеяна шумом)
    ['Dec 19 10:00:00 host node[1]: [IMAP] Authentication failed for account #112. Check IMAP_USER/IMAP_PASS or email_accounts credentials.', 'medium', 'IMAP Authentication failed — средний'],
    ['Dec 19 10:00:00 host node[1]: [IMAP] Async client error account=112 (handled): Authentication failed', 'medium', 'IMAP Async client Authentication failed — средний'],
    ['Dec 19 10:00:00 host node[1]: [IMAP] Async client error account=112 (handled): ECONNRESET', 'ignore', 'IMAP Async client сетевой ECONNRESET — шум'],
    // 6. medium-категории не должны перехватываться фоновыми сетевыми формулировками
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"err":"Connection terminated due to connection timeout","msg":"Data API GET [users]:"}', 'medium', 'Data API + Connection terminated — средний, не normal'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"err":"ECONNRESET","msg":"[shared-drive/render] FAIL ObshayaAsgard/x.xls"}', 'medium', 'рендер общей папки + ECONNRESET — средний'],
    // 2. RecordingFetcher — фон (normal, в сводке), а не ignore; fatal → срочный через URGENT_TEXT_RE
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"msg":"[RecordingFetcher] Fatal fetch error"}', 'urgent', 'RecordingFetcher fatal — срочный'],
    // info-строки сервисов не должны попадать в medium/urgent только из-за префикса
    ['Dec 19 10:00:00 host node[1]: [IMAP] Sync account #112: 0 new, 0 updated, 0 attachments', 'ignore', 'IMAP Sync account (info) — ignore'],
    ['Dec 19 10:00:00 host node[1]: [Telephony] Call event: state=Connected location=abonent', 'ignore', 'Telephony Call event (info) — ignore'],
    ['Dec 19 10:00:00 host node[1]: [Telephony] shoulder insert: inconsistent types deduced for parameter $6', 'medium', 'Telephony реальная ошибка — medium'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"msg":"[MimirLive] контекст доставлен"}', 'normal', 'MimirLive info — normal'],
    ['Dec 19 10:00:00 host node[1]: asgard-crm.service: Killing process 866960 (python3) with signal SIGKILL.', 'normal', 'systemd Killing child python3 — normal'],
    ['Dec 19 10:00:00 host node[1]: [IMAP] Async client Already logged out account=112 (handled)', 'ignore', 'IMAP Already logged out (info) — ignore'],
    // 2-й раунд верификатора: новые регрессии
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"msg":"[academy] PM notification failed (non-fatal):"}', 'normal', 'warn non-fatal — не срочный'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"msg":"[field-checkin] Academy check failed (non-fatal):"}', 'normal', 'warn non-fatal field-checkin — не срочный'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"msg":"[MimirLive] отказ шлюза"}', 'medium', 'MimirLive отказ шлюза — medium'],
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"msg":"[MimirLive] сбой сокета шлюза"}', 'medium', 'MimirLive сбой сокета — medium'],
    ['Dec 19 10:00:00 host node[1]: [IMAP] Connection failed for account #112. Check IMAP_HOST and network access.', 'ignore', 'IMAP Connection failed — сетевой шум (D-588)'],
    ['Dec 19 10:00:00 host node[1]: [Data API] GET [users]: boom', 'medium', 'Data API console.error — medium'],
    // 3-й раунд верификатора
    ['Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"res":{"statusCode":500},"req":{"method":"GET","url":"/api/files/download/uuid.png"},"msg":"request completed"}', 'urgent', '5xx /api/files/*.png — API, срочный'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"reqId":"r1","req":{"url":"/api/field/checkin"},"msg":"[field-checkin] Academy check failed (non-fatal):"}', 'normal', 'non-fatal L40 с req — normal'],
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"url":"/api/field/checkin","msg":"[academy] PM notification failed (non-fatal):"}', 'medium', 'non-fatal L50 с URL — medium, не urgent'],
    ['Dec 19 10:00:00 host node[1]: {"level":30,"time":1,"msg":"[MimirLive] контекст доставлен"}', 'normal', 'MimirLive info L30 — normal (в сводке)'],
    ['Dec 19 10:00:00 host node[1]: [FolderSorter] CRM folder structure initialized', 'normal', 'FolderSorter init — normal (в сводке)'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"err":"x","msg":"[client-error] ingest failed"}', 'ignore', 'client-error ingest failed warn — не urgent'],
    // 4-й раунд верификатора
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"reqId":"r1","msg":"[MimirLive] мозг упал"}', 'medium', 'MimirLive L50 с reqId — medium, не urgent'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"reqId":"r1","req":{"url":"/api/x"},"msg":"[estimates] pdf report error: ENOENT"}', 'medium', 'warn L40 [tag] error с URL — medium, не urgent'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"reqId":"r1","msg":"[MimirLive] сеанс открыт"}', 'normal', 'MimirLive операционный warn — normal'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"msg":"[MimirLive] barge-in"}', 'normal', 'MimirLive barge-in — normal'],
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"reqId":"r1","req":{"url":"/api/mimir-live/session"},"msg":"[MimirLive] ошибка шлюза"}', 'medium', 'MimirLive ошибка шлюза L50 с req — medium'],
    ['Dec 19 10:00:00 host node[1]: {"level":40,"time":1,"msg":"[FolderSorter] Error:"}', 'ignore', 'pino пустой FolderSorter Error: — ignore (D-442)'],
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"reqId":"r1","msg":"[estimates] pdf report error: ENOENT"}', 'medium', 'L50 [tag] error с req — medium, не urgent'],
    // 5-й раунд: MimirLive L50 с err TypeError и estimates L50 с URL
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"reqId":"r1","err":{"type":"TypeError","message":"Cannot read properties of undefined (reading \'answer\')","stack":"TypeError: Cannot read properties of undefined (reading \'answer\')\\n at brainTurn (src/routes/mimir_live.js:345:12)"},"msg":"[MimirLive] мозг упал"}', 'medium', 'MimirLive L50 err TypeError — medium, не urgent'],
    ['Dec 19 10:00:00 host node[1]: {"level":50,"time":1,"req":{"url":"/api/estimates/5/pdf"},"msg":"[estimates] pdf report error: ENOENT"}', 'medium', 'estimates L50 с req.url — medium, не urgent'],
  ];
  const wrong = [];
  for (const [line, want, label] of cases) {
    const got = mod.classifySeverity(line);
    if (got !== want) wrong.push(`${label}: ждали ${want}, получили ${got}`);
  }
  if (wrong.length) bad('регрессии верификатора (классификатор)', wrong.join('; '));
  else ok('регрессии верификатора (классификатор)', `${cases.length} кейсов`);
  // legacy classify() (D-312) не изменился: RecordingFetcher остаётся ignore
  const legacy = mod.classify('{"level":40,"time":1,"msg":"[RecordingFetcher] Total matched: 0"}');
  if (legacy === 'ignore') ok('legacy classify: RecordingFetcher по-прежнему ignore (D-312)');
  else bad('legacy classify: RecordingFetcher по-прежнему ignore (D-312)', legacy);
  // и SIGKILL не добавлен в ERROR_RE (верификатор 2-й раунд)
  const legacyKill = mod.classify('Dec 19 host systemd[1]: asgard-crm.service: Killing process 866960 (python3) with signal SIGKILL.');
  if (legacyKill === 'ignore') ok('legacy classify: SIGKILL-строка не изменила контракт D-312');
  else bad('legacy classify: SIGKILL-строка не изменила контракт D-312', legacyKill);
})();

console.log(`\nитог: ${pass}/${pass + fail}`);
if (fail) {
  console.log('FAIL:\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
console.log('LOG_MONITOR_SEVERITY_OK');
