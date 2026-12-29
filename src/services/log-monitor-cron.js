'use strict';

/**
 * LogMonitor — авто-уведомления администраторам о реальных ошибках в логах.
 *
 * D-312 (20.10.2026): монитор был СЛЕП. Он читал
 *   journalctl -u asgard-crm --since "3 hours ago" -p warning
 * а pino пишет ВСЕ свои строки в journal с PRIORITY=6 (info), включая
 * `"level":50`. Замер на проде: за 3 часа `-p warning` отдал «No entries»,
 * за 7 дней — 4 строки (все systemd про SIGKILL). 1 362 ошибки приложения
 * за неделю монитор не видел вообще.
 *
 * Теперь читаем без `-p` и фильтруем по `"level":40|50|60` в теле pino-строки.
 * Плюс отдельно берём systemd-строки (они идут без JSON и без level).
 *
 * D-579 (19.12.2026, заказчик): «переделай пуши от Мимира по логам на обычные,
 * средние, срочные; чтобы шум не шёл, а только то, что реально нужно видеть».
 *
 *   urgent — мешает пользователям работать: HTTP 5xx на /api/**, падение
 *            процесса (SIGKILL/OOM/Failed with result), двойной ответ,
 *            ReferenceError/TypeError/UnhandledRejection, ошибка БД в запросе
 *            пользователя. Пуш СРАЗУ, urgency high, не исчезает сам.
 *   medium — заметно пользователю/деградирует опыт: ошибка API данных, чат
 *            Мимира, отметка табеля, рендер файла общей папки, реальная
 *            ошибка почты, неизвестный level 50. Пуш не чаще раза в 12 часов,
 *            без звука/вибрации (silent), чтобы не дёргать.
 *   normal — фоновая кухня, пользователю не видна: ScanOCR, RecordingFetcher,
 *            JobQueue retry, MimirLive, cron-обслуживание, сетевые таймауты,
 *            битый JSON от клиента. ТОЛЬКО сводка в панели сервера, БЕЗ пуша
 *            и БЕЗ записи в колокольчик.
 *   ignore — известный шум (NOISE_RE) и обычные info/warn без признаков.
 */

const cron = require('node-cron');
const { exec } = require('child_process');
const { promisify } = require('util');
const execAsync = promisify(exec);

let _task = null;

/** Тестовый инжект строк журнала (рантайм-тест без journalctl). */
let _testLines = null;
function _setTestLines(lines) { _testLines = Array.isArray(lines) ? lines : null; }

/**
 * D-322: отпечаток видов ошибок прошлого уведомления. Живёт в памяти процесса:
 * после рестарта пуш придёт один раз, дальше — только при НОВОМ виде ошибки.
 * Оставлен для обратной совместимости; основной state теперь в settings.
 */
let lastFingerprint = '';

const STATE_KEY = 'log_monitor_state';
const DIGEST_KEY = 'log_monitor_digest';
const LEGACY_FP_KEY = 'log_monitor_fingerprint';
const MEDIUM_COOLDOWN_MS = 12 * 60 * 60 * 1000;

/** Уровни pino, которые считаются дефектом: 40=warn, 50=error, 60=fatal. */
const LEVEL_RE = /"level":(40|50|60)\b/;

/**
 * Текстовые признаки ошибки для строк БЕЗ pino-уровня: systemd, а также
 * `console.error(...)` из сервисов (IMAP, Telephony) — такие строки идут
 * без `"level"` и раньше были невидимы (37 за 3 часа, нашёл верификатор).
 */
const ERROR_RE = /\b(?<!non[- ])(fatal|crash|uncaught|unhandled rejection|ECONNREFUSED|ETIMEDOUT|Cannot find module|module not found|SIGTERM|out of memory|OOM|Failed with result|status=9\/KILL)\b|\[[A-Za-z][\w-]*\]\s*(?:[A-Za-z ]{0,20})?error\b|:\s*Unexpected close\b|Reply was already sent|ERR_HTTP_HEADERS_SENT/i;

/**
 * Признаки срочной строки (проверяются ДО отсева «строк без pino-уровня»):
 * падение процесса, двойной ответ, runtime-баг, UnhandledRejection.
 * ВАЖНО: `non-fatal` в warn-логах (field-academy, field-checkin) — НЕ срочная
 * ошибка: `(?<!non[- ])` не даёт слову fatal сматчиться внутри non-fatal.
 */
const URGENT_TEXT_RE = /\b(?<!non[- ])(fatal|uncaught|out of memory|OOM|Failed with result|status=9\/KILL|SIGKILL received)\b|signal=SIGKILL|code=killed|Reply was already sent|ERR_HTTP_HEADERS_SENT|is not defined|is not a function|Cannot read propert|Cannot access .* before initialization|Unhandled\s*(?:Promise\s*)?Rejection/i;

/**
 * Признак реальной ошибки в строке БЕЗ pino-уровня (console.error из сервисов):
 * слово error/failed/failure/exception либо характерные SQL/лог-маркеры.
 * Нужен, чтобы info-строки `[Telephony] Call event…` и `[IMAP] Sync account…`
 * не попадали в medium только из-за префикса сервиса.
 */
const CONSOLE_ERROR_RE = /\b(?:error|failed|failure|exception|inconsistent types|violates|SQLSTATE|ENOENT|EACCES)\b/i;

/**
 * Известный шум. Каждая запись — обоснование, а не «чтобы не мешало»:
 *  - RecordingFetcher: webhook — основной путь записей, фетчер страховка;
 *  - *Cron / ReportScheduler / ShiftAutocomplete: фоновые задачи, пишут warn при
 *    штатных «нет данных»;
 *  - request completed: access-лог Fastify (НО: 5xx ловим ДО этого фильтра —
 *    см. classifySeverity, иначе HTTP 500 оставался невидимым);
 *  - [client-error]: ошибки БРАУЗЕРА, не сервера. Их разбирают по source/dev-хосту,
 *    админу в 3 часа ночи они не нужны;
 *  - Reply was already sent / ERR_HTTP_HEADERS_SENT: до D-307 это был массовый
 *    шум (1 100 событий/неделю), после фикса должен исчезнуть — но если вернётся,
 *    его поймает деплой-гейт, а не ночное уведомление;
 *  - [LogMonitor]: сам себя не уведомляем.
 */
const NOISE_BASE_PATTERNS = [
  'TournamentCron', 'MimirCron', 'AcademyCron', 'PerDiem',
  'ShiftAutocomplete', 'ReportScheduler',
  'request completed',
  // D-442: access-лог иногда приходит с level 40 («incoming request») —
  // это не дефект приложения, будить админа незачем (пуш 21.11).
  'incoming request',
  // D-442: телеметрия Thing/TV (client-log) — вторичный контур, как client-error.
  '\\[TING-DIAG\\]',
  '\\[IMAP-AI\\] Diagnostic:',
  'failed_ai=',
  '\\[client-error\\]',
  '\\[LogMonitor\\]',
  // D-322: СЕТЕВЫЕ обрывы IMAP к Яндекс.Почте — шум, а не наш баг. За 3 дня
  // 92 обрыва (`Command failed`, `Unexpected close`, `Connection not available`,
  // `read ECONNRESET`), при этом 4 059 УСПЕШНЫХ синков и письма приходят:
  // клиент сам переподключается. Именно они занимали 2-3 слота из 3-5
  // в каждом уведомлении. Глушим ТОЛЬКО эти формулировки по отдельности,
  // а не весь IMAP: любая другая ошибка почты (исключение в парсере, падение
  // поллера, ошибка авторизации) по-прежнему приходит в уведомлении.
  '\\[IMAP\\] Sync error[^\\n]*: (?:read )?(?:ECONNRESET|ETIMEDOUT|EPIPE|Unexpected close|Connection not available|Command failed|NoConnection|ECONNREFUSED|Failed to establish connection)',
  '\\[IMAP\\] Sync error[^\\n]*\\(code=(?:ECONNREFUSED|CONNECT_TIMEOUT|ETIMEDOUT|ECONNRESET|EPIPE)\\)',
  '\\[IMAP\\] Sync error[^\\n]*:\\s*$',
  '\\[IMAP\\] Peer dropped connection',
  // Сетевой DNS-глюк Яндекс.Почты (EAI_AGAIN) — тот же класс, что ECONNRESET.
  '\\[IMAP\\] Sync error[^\\n]*\\(code=EAI_AGAIN\\)',
  'getaddrinfo EAI_AGAIN',
  // ImapFlow: гонка logout/reauth → Unhandled Rejection «Already logged out».
  // Синк после этого обычно проходит; будить админа незачем.
  '"message":"Already logged out"[^\\n]*"msg":"Unhandled Promise Rejection"',
  // Тот же класс: сетевой таймаут IMAP на инициализации сортировщика папок.
  // Яндекс.Почта на 77.88.21.125:993 то отвечает, то нет; сортировщик
  // ретраит сам. Это не наш код и не влияет на приём писем.
  // 06.11.2026: «Connection not available» / Unexpected close тоже шум сети,
  // но раньше фильтр их не ловил → пуш в 18:00 с 7 папками CRM/*.
  '\\[FolderSorter\\][^\\n]*(?:ETIMEDOUT|ENETUNREACH|ECONNRESET|ECONNREFUSED|Connection not available|Unexpected close|Already logged out|NoConnection|ClosedAfterConnectTLS|Command failed|CONNECT_TIMEOUT|Failed to establish connection)',
  // D-442: пустой хвост `[FolderSorter] Error:` (ImapFlow без message) —
  // fingerprint LogMonitor 22.11. AI classification error НЕ глушим.
  '\\[FolderSorter\\]\\s*Error:\\s*(?:"|$)',
  // D-578/D-588: shared-drive — права кэша и краткий обрыв SMB-моста не будят админа.
  '\\[shared-drive/render\\][^\\n]*(?:EACCES|нет прав на кэш|CACHE_EACCES)',
  '\\[shared-drive/list\\] SMB-мост не ответил',
  // D-588 (25.12.2026): краткие сетевые отказы Яндекса — клиент сам
  // переподключается (синк идёт через минуту, last_sync_error пуст), в
  // medium-пуш это не должно попадать.
  '\\[IMAP\\] Connection failed for account',
  // systemd-предупреждение при остановке (control group) — не ошибка приложения.
  'Failed to kill control group',
  // IMAP Already logged out уже глушим выше; дубль без JSON-обёртки:
  'IMAP Already logged out \\(handled\\)',
  // ВАЖНО: `Reply was already sent` и `ERR_HTTP_HEADERS_SENT` НЕ глушим.
  // Это серверные ошибки (двойной ответ), и гейт tests/fastify-onsend-guard.test.js
  // реально ловит их причину — значит ночное уведомление не будет вечным шумом,
  // а станет страховкой. Раньше здесь стоял только Reply-фильтр с обоснованием
  // «поймает деплой-гейт», хотя гейт этого класса не видел (нашёл верификатор).
];

/**
 * D-322 legacy-контракт classify(): плюс RecordingFetcher и общий
 * `Async client error account=` — оба проверяются тестом log-monitor-sight.
 * Для уровней важности (classifySeverity) они НЕ шум: RecordingFetcher —
 * фоновая кухня (normal, видна в сводке), а auth-ошибки IMAP — medium.
 */
const NOISE_RE = new RegExp(NOISE_BASE_PATTERNS.concat([
  'RecordingFetcher',
  'Async client error account=',
]).join('|'), 'i');

/** Шум для классификатора уровней: без RecordingFetcher и общего Async-фильтра. */
const SEVERITY_NOISE_RE = new RegExp(NOISE_BASE_PATTERNS.concat([
  'Async client error account=[^\\n]*(?:ECONNRESET|NoConnection|Already logged out|ETIMEOUT|ETIMEDOUT)',
  'Async client Already logged out account=',
  'Already logged out account=',
]).join('|'), 'i');

/**
 * Фоновая кухня (normal): пользователь этих строк не видит. Сюда НЕ попадают
 * реальные ошибки пользовательских API — они ниже.
 */
const BACKGROUND_RE = new RegExp([
  '\\[ScanOCR\\]',
  '\\[JobQueue\\]',
  '\\[RecordingFetcher\\]',
  '\\[shared-drive/distributor\\]',
  '\\[OverdueCron\\]',
  '\\[PromisedInbound\\]',
  '\\[personal-kanban-reminders-cron\\]',
  '\\[EscalationChecker\\]',
  '\\[thing-pipeline\\]',
  '\\[Mimir Suggestions\\]',
  '\\[TenderOCR\\]',
  '\\[SSE\\] Dispatcher cleanup error',
  '\\[IMAP-AI\\][^\\n]*(?:Connection terminated|timeout exceeded|ECONNRESET|ETIMEDOUT)',
  '\\[mimir-chat\\] (?:помечено interrupted|заполнено пустых|sweepStaleRuns|заголовок чата)',
  'pbx operator maintenance',
  // Клиент прислал битый JSON / rate limit / сетевой таймаут — не наш дефект.
  'Expected property name or .* in JSON',
  'Unexpected token .* in JSON',
  'Rate limit exceeded',
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'timeout exceeded when trying to connect',
  '\\bECONNRESET\\b', '\\bETIMEDOUT\\b', '\\bEPIPE\\b',
  'Client has encountered a connection error',
  'terminating connection',
].join('|'), 'i');

/**
 * Заметные пользователю (medium): не блокируют работу целиком, но человек
 * видит отказ/деградацию. Сюда — рендер файла общей папки, реальные ошибки
 * почты (сеть уже отсеяна NOISE_RE), ошибки Data API, отметки табеля, голос
 * Мимира и телеметрия звонков.
 */
const MEDIUM_RE = new RegExp([
  '\\[shared-drive/render\\]',
  '\\[IMAP\\][^\\n]*(?:Authentication failed|auth failed|credentials|Sync error)',
  '\\[FolderSorter\\][^\\n]*(?:error|failed|Error:)',
  // MimirLive: в medium только реальные сбои чата; операционные warn
  // («сеанс открыт», «мозг ответил», «barge-in», «старт») — normal (в сводке).
  '\\[MimirLive\\][^\\n]*(?:ошибка шлюза|отказ шлюза|сбой сокета|поставщик отклонил|rejected|мозг упал|беседа не создана|close failed|session\\.closed не пришёл|журнал сеанса не создан|аппенд отклонён)',
  '\\[Telephony\\][^\\n]*(?:shoulder insert|error|failed)',
  // [estimates] pdf report error и т.п. — заметно (medium), не срочно даже при L50.
  '\\[estimates\\][^\\n]*(?:error|failed|ошибк)',
  'Data API GET \\[',
  '\\[Data API\\][^\\n]*(?:GET|error|failed)',
  'Get conversations error',
  'attendance_mark_failed',
].join('|'), 'i');

/** Префикс ошибки, которую присылает браузер пользователя (реальное падение UI). */
const CLIENT_ERROR_RE = /\[client-error\]/i;

/** Разбор pino-строки (журнал journald добавляет префикс до `{`). */
function parsePino(line) {
  if (!line) return null;
  const i = line.indexOf('{');
  if (i < 0) return null;
  try { return JSON.parse(line.slice(i)); } catch (_) { return null; }
}

/** Карта reqId → url по строкам `incoming request` (для 5xx без url). */
function buildReqUrlMap(lines) {
  const map = new Map();
  for (const line of lines) {
    if (!line || !line.includes('"reqId"')) continue;
    const o = parsePino(line);
    if (!o || !o.reqId) continue;
    const url = (o.req && o.req.url) || o.url;
    if (url) map.set(String(o.reqId), String(url));
  }
  return map;
}

function reqUrlOf(line, obj, ctx) {
  if (obj) {
    if (obj.req && obj.req.url) return String(obj.req.url);
    if (obj.url) return String(obj.url);
    if (obj.reqId && ctx && ctx.reqUrlById) return ctx.reqUrlById.get(String(obj.reqId)) || '';
  }
  const m = /"url":"([^"]+)"/.exec(String(line || ''));
  return m ? m[1] : '';
}

/** Статика/служебные файлы: 5xx на них не мешает работе (manifest, картинки, sw). */
const STATIC_URL_RE = /\.(?:js|css|png|jpe?g|gif|webp|ico|svg|woff2?|ttf|otf|map)(?:\?|$)/i;
const STATIC_PATH_RE = /^\/(?:manifest\.json|sw\.js|favicon[^/]*|offline\.html)/i;

function isStaticUrl(url) {
  const u = String(url || '').split('?')[0];
  // ВАЖНО (верификатор 19.12.2026): `/api/files/download/uuid.png` — это API,
  // а не статика. Проверяем префикс /api/ ДО расширения: 5xx на API всегда срочный.
  if (/^\/api\//.test(u)) return false;
  return STATIC_URL_RE.test(u) || STATIC_PATH_RE.test(u);
}

/** Фоновые info-строки сервисов, которые полезно видеть в сводке панели (normal). */
const NORMAL_INFO_RE = /\[MimirLive\]\s+(?:контекст доставлен|шлюз доступен)|\[FolderSorter\]\s+(?:CRM folder structure initialized|Moved UID|Processed)/i;

/**
 * Трёхуровневая классификация строки журнала.
 * Возвращает 'urgent' | 'medium' | 'normal' | 'ignore'.
 */
function classifySeverity(line, ctx = {}) {
  if (!line) return 'ignore';
  const obj = parsePino(line);
  const statusCode = obj && obj.res ? Number(obj.res.statusCode) : null;
  const url = reqUrlOf(line, obj, ctx);
  const isApiUrl = /^\/api\//.test(url);

  // 1) HTTP 5xx — срочно, ДО NOISE_RE и ДО проверки level: access-лог
  //    Fastify пишет `request completed` с level 30, поэтому старый classify
  //    его игнорировал и 500-е не попадали в уведомления вообще.
  //    Любой /api/** (включая /api/health|version) и корень — срочный;
  //    неизвестный URL тоже срочный; статика (manifest, картинки, sw) — обычная.
  if (statusCode >= 500) {
    if (url && url !== '/' && isStaticUrl(url)) return 'normal';
    return 'urgent';
  }

  // 2) ошибка БРАУЗЕРА пользователя (падение UI): по новому правилу это ровно
  //    то, что мешает пользователю работать (белый экран, «Cannot access K
  //    before init»). Проверяем ДО NOISE_RE, т.к. legacy-фильтр шума его глушит.
  //    НО warn `[client-error] ingest failed` (сбой приёма телеметрии) — не
  //    падение UI, его не будим: только настоящий client-error (level>=50 или
  //    строка без pino-уровня).
  const lvlPre = (LEVEL_RE.exec(line) || [])[1];
  const lvlNumPre = lvlPre ? Number(lvlPre) : null;
  if (CLIENT_ERROR_RE.test(line) && !/ingest failed/i.test(line)
      && (lvlNumPre === null || lvlNumPre >= 50)) return 'urgent';
  // 3) известный шум (сеть IMAP, access-лог, FolderSorter-сеть и т.п.)
  if (SEVERITY_NOISE_RE.test(line)) return 'ignore';

  // 3a) фоновые info-строки сервисов — в сводку (normal), не в шум и не в пуш.
  //     Проверяем ДО отсева level<40: `req.log.info('[MimirLive] контекст доставлен')`
  //     имеет level 30, а console.log FolderSorter — без уровня.
  if (NORMAL_INFO_RE.test(line) && !/error|failed|failure/i.test(line)) return 'normal';

  // 3b) MimirLive (голосовой чат) НИКОГДА не срочный — даже L50 с reqId и
  //     `err` типа TypeError («Cannot read properties…»): это деградация чата,
  //     а не блокировка работы. Проверяем ДО URGENT_TEXT_RE, иначе err.message
  //     с runtime-багом уводил строку в urgent (найдено верификатором 19.12).
  const m = LEVEL_RE.exec(line);
  const lvl = m ? Number(m[1]) : null;
  if (/\[MimirLive\]/i.test(line)) {
    // Реальные сбои чата (MEDIUM_RE: ошибка/отказ шлюза, сбой сокета, мозг упал…)
    // — medium; операционные warn и info — normal. L50 всегда medium.
    if (MEDIUM_RE.test(line)) return 'medium';
    return lvl !== null && lvl >= 50 ? 'medium' : 'normal';
  }

  // 4) срочные признаки: падение процесса, двойной ответ, runtime-баг,
  //    UnhandledRejection — проверяем ДО отсева строк без pino-уровня,
  //    иначе systemd-строка `signal=SIGKILL` отсекалась как «не ошибка».
  //    Для pino-строк — только уровень 50/60: warn-строка с текстом
  //    «non-fatal» (field-academy/field-checkin) не должна быть срочной.
  if (obj && Number(obj.level) === 60) return 'urgent';
  if ((lvl === null || lvl >= 50) && !/non[- ]?fatal/i.test(line) && URGENT_TEXT_RE.test(line)) return 'urgent';
  // systemd: `Killing process … (python3) with signal SIGKILL` — плановое
  // убийство дочернего конвертера при остановке/таймауте, не падение сервиса.
  if (/Killing process .* with signal SIGKILL/i.test(line)) return 'normal';

  if (lvl !== null && lvl < 40) return 'ignore';
  // 5) заметно пользователю — ДО отсева строк без pino-уровня: console.error
  //    `[IMAP] Authentication failed...` или `[Data API] GET ...` не содержит
  //    слова error, а рендер общей папки с ECONNRESET не должен уходить в normal.
  //    MEDIUM_RE сужен до реальных ошибок (info-строки Call event/Sync account
  //    сюда не попадают — проверено тестами).
  //    Для pino-строк — только warn/error (level>=40): info будет отсеяна ниже.
  if ((lvl === null || lvl >= 40) && MEDIUM_RE.test(line)) return 'medium';
  if (lvl === null && !ERROR_RE.test(line) && !CONSOLE_ERROR_RE.test(line)) return 'ignore';

  // 6) фоновая кухня — только в панель
  if (BACKGROUND_RE.test(line)) return 'normal';

  // 7) запрос пользователя с ошибкой (level 50 / ERROR_RE без уровня) → срочно.
  //    Исключение: warn/error с пометкой `non-fatal` (field-academy/field-checkin)
  //    — не срочная, а заметная (medium). А для pino-warn (L40) с `[tag] error`
  //    в тексте (estimates pdf report error) не делаем urgent: идёт в ветку 8.
  //    MimirLive (голосовой чат) уже отсеян выше (3b) и сюда не попадает.
  const hasReq = !!(obj && (obj.reqId || obj.url || obj.req));
  if (lvl >= 50 || (lvl === null && ERROR_RE.test(line))) {
    if (hasReq && isApiUrl && !/non[- ]?fatal/i.test(line)) return 'urgent';
    if (lvl >= 50) return 'medium';
    return 'normal';
  }

  // 8) level 40 с URL пользовательского запроса → заметно (medium),
  //    например 40x/логическая ошибка в обработчике /api/**. Без URL и без
  //    признаков — обычное предупреждение (только панель). `non-fatal` — normal.
  if (lvl === 40 && hasReq && isApiUrl && !/non[- ]?fatal/i.test(line)) return 'medium';
  return 'normal';
}

/** Разбор одной строки журнала (legacy-контракт D-312). */
function classify(line) {
  if (!line) return 'ignore';
  if (NOISE_RE.test(line)) return 'ignore';
  const m = LEVEL_RE.exec(line);
  if (m) return Number(m[1]) >= 40 ? 'error' : 'ignore';
  // Строки без pino (systemd/ядро) — только явные сигналы падения.
  return ERROR_RE.test(line) ? 'error' : 'ignore';
}

/** Чистим строку для превью: убираем системный префикс journald и JSON-мусор. */
function prettify(line, ctx) {
  let s = line;
  const nodeIdx = s.indexOf(']: ');
  if (nodeIdx > -1) s = s.slice(nodeIdx + 3);
  // pino-строка → msg
  try {
    const i = s.indexOf('{');
    if (i > -1) {
      const o = JSON.parse(s.slice(i));
      if (o.res && Number(o.res.statusCode) >= 500 && o.msg === 'request completed') {
        let url = (o.req && o.req.url)
          || (o.reqId && ctx && ctx.reqUrlById && ctx.reqUrlById.get(String(o.reqId)))
          || '';
        // Нормализуем query: `?since=385` и `?since=390` — один вид ошибки,
        // иначе fingerprint раздувается на каждый счётчик.
        url = String(url).split('?')[0].replace(/\?token=[^&]*/g, '');
        if (url.length > 70) url = url.slice(0, 70) + '…';
        s = `[error] HTTP ${o.res.statusCode}${url ? ' ' + url : ''}`;
      } else if (CLIENT_ERROR_RE.test(String(o.msg || '')) && o.message) {
        // [client-error] без текста исключения бесполезен в пуше.
        const url = o.url ? String(o.url).replace(/^https?:\/\/[^/]+/, '') : '';
        s = `[error] UI: ${String(o.message).slice(0, 100)}${url ? ' @ ' + url.slice(0, 50) : ''}`;
      } else if (o.msg) {
        s = (o.level >= 50 ? '[error] ' : '[warn] ') + o.msg;
      }
    }
  } catch (_) { /* не JSON — оставляем как есть */ }
  return s.slice(0, 160);
}

/** Сгруппировать строки журнала по трём уровням важности. */
function analyzeLines(lines) {
  const list = Array.isArray(lines) ? lines : [];
  const ctx = { reqUrlById: buildReqUrlMap(list) };
  const buckets = { urgent: new Map(), medium: new Map(), normal: new Map() };
  const counts = { urgent: 0, medium: 0, normal: 0 };

  for (const line of list) {
    const sev = classifySeverity(line, ctx);
    if (sev === 'ignore') continue;
    const key = prettify(line, ctx);
    const map = buckets[sev];
    map.set(key, (map.get(key) || 0) + 1);
    counts[sev]++;
  }

  const out = { urgent: [], medium: [], normal: [], counts, kinds: {} };
  for (const sev of ['urgent', 'medium', 'normal']) {
    out[sev] = [...buckets[sev].entries()]
      .map(([text, n]) => ({ text, n }))
      .sort((a, b) => b.n - a.n);
    out.kinds[sev] = out[sev].length;
  }
  return out;
}

function previewOf(items, limit = 5) {
  return (items || []).slice(0, limit)
    .map(({ text, n }) => (n > 1 ? `${text} (×${n})` : text))
    .join('\n');
}

function digestOf(analysis, linesCount) {
  return {
    at: new Date().toISOString(),
    window: '3h',
    lines: linesCount,
    counts: analysis.counts,
    kinds: analysis.kinds,
    urgent: analysis.urgent.slice(0, 20),
    medium: analysis.medium.slice(0, 20),
    normal: analysis.normal.slice(0, 20),
  };
}

async function readSettingJson(db, key) {
  try {
    const { rows } = await db.query('SELECT value_json FROM settings WHERE key = $1 LIMIT 1', [key]);
    if (!rows[0]) return null;
    let raw = rows[0].value_json;
    try { raw = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (_) {}
    if (typeof raw === 'string') {
      try { return JSON.parse(raw); } catch (_) { return raw; }
    }
    return raw;
  } catch (_) { return null; }
}

async function writeSettingJson(db, key, value) {
  const str = JSON.stringify(value);
  try {
    // ON CONFLICT (key) не годится: PK таблицы settings — по `id`, а `key`
    // не уникален (проверено на проде 23.10). Делаем update-then-insert.
    const upd = await db.query(
      'UPDATE settings SET value_json = $1, updated_at = NOW() WHERE key = $2',
      [str, key]
    );
    if (upd.rowCount === 0) {
      await db.query('INSERT INTO settings (key, value_json) VALUES ($1, $2)', [key, str]);
    }
  } catch (_) { /* не критично: в худшем случае пришлём лишний пуш */ }
}

async function scanJournal() {
  // D-312: БЕЗ `-p warning` — pino пишет в journal с PRIORITY=6, и `-p`
  // отдавал за 3 часа «No entries» (за неделю 4 строки, все systemd).
  // Без `tail -n 20000`: за 3 часа журнал даёт ~25 500 строк, хвост обрезал
  // 9 577 из них, включая ~275 реальных ошибок. Читаем окно целиком,
  // ограничение — только по времени (--since) и по объёму maxBuffer.
  if (Array.isArray(_testLines)) return _testLines.slice();
  // journalctl — только Linux (dev/Windows/клон: журнала нет, не падаем).
  if (process.platform !== 'linux') return [];
  const { stdout } = await execAsync(
    'journalctl -u asgard-crm --since "3 hours ago" --no-pager -o short 2>/dev/null',
    { timeout: 45000, maxBuffer: 256 * 1024 * 1024 }
  );
  return stdout.split('\n').filter(Boolean);
}

async function checkAndNotify(db, log) {
  try {
    const lines = await scanJournal();

    // Само-диагностика: если строк много, а ошибок ноль — это подозрительно.
    if (lines.length === 0) {
      log.warn('[LogMonitor] журнал пуст за 3 часа — проверьте journalctl/права');
      return;
    }

    const analysis = analyzeLines(lines);
    const digest = digestOf(analysis, lines.length);
    await writeSettingJson(db, DIGEST_KEY, digest);

    const total = analysis.counts.urgent + analysis.counts.medium + analysis.counts.normal;
    if (total === 0) {
      log.info(`[LogMonitor] Check passed — 0 ошибок из ${lines.length} строк за 3ч`);
      const state = await readSettingJson(db, STATE_KEY);
      if (state && typeof state === 'object') {
        // если раньше что-то было — сбрасываем отпечатки, чтобы возврат ловился
        await writeSettingJson(db, STATE_KEY, {
          ...state, urgent: '', medium: '', normal: '',
          updated_at: new Date().toISOString(),
        });
      } else {
        /* D-579 (верификатор 19.12.2026): первый прогон после выкатки оказался
           чистым. Если legacy fingerprint есть, сразу создаём пустой state с
           legacy_migrated=true — тогда первая НОВАЯ ошибка в следующем окне
           не будет принята за «базу миграции» и не потеряется. */
        const legacy = await readSettingJson(db, LEGACY_FP_KEY);
        const hasLegacy = typeof legacy === 'string' && legacy.length > 0;
        if (hasLegacy) {
          await writeSettingJson(db, STATE_KEY, {
            urgent: '', medium: '', normal: '',
            last_medium_push_at: null,
            legacy_migrated: true,
            updated_at: new Date().toISOString(),
          });
        }
      }
      return;
    }

    const { rows: admins } = await db.query(
      "SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true"
    );
    if (admins.length === 0) return;

    const { createNotification } = require('./notify');

    const fp = (items) => (items || []).map((x) => x.text).sort().join('|').slice(0, 4000);
    const fpU = fp(analysis.urgent);
    const fpM = fp(analysis.medium);
    const fpN = fp(analysis.normal);

    let state = await readSettingJson(db, STATE_KEY);
    if (!state || typeof state !== 'object') {
      /* D-579 (верификатор 19.12.2026): миграция со старого fingerprint.
         Раньше state.urgent/medium = legacy целиком, но новые отпечатки по
         уровням с ним не совпадали → разовый шумный пуш после выкатки.
         Теперь: если старый отпечаток уже был, считаем текущий набор УЖЕ
         показанным (база = текущие fingerprint'и) и в этом прогоне не пушим —
         дальше срабатывают только НОВЫЕ виды ошибок. */
      const legacy = await readSettingJson(db, LEGACY_FP_KEY);
      const hasLegacy = typeof legacy === 'string' && legacy.length > 0;
      state = {
        urgent: hasLegacy ? fpU : '',
        medium: hasLegacy ? fpM : '',
        normal: hasLegacy ? fpN : '',
        last_medium_push_at: null,
        legacy_migrated: hasLegacy,
      };
      await writeSettingJson(db, STATE_KEY, state);
      if (hasLegacy) {
        log.info(`[LogMonitor] миграция legacy fingerprint — база взята из текущих видов, пуш в этот прогон не шлём (u=${analysis.counts.urgent}, m=${analysis.counts.medium}, n=${analysis.counts.normal})`);
        return;
      }
    }

    const now = Date.now();
    const lastMed = state.last_medium_push_at ? Date.parse(state.last_medium_push_at) : 0;
    const mediumCooldownOk = !lastMed || (now - lastMed) >= MEDIUM_COOLDOWN_MS;

    const urgentNew = !!fpU && fpU !== String(state.urgent || '');
    const mediumNew = !!fpM && fpM !== String(state.medium || '');

    let notifiedUrgent = false;
    let notifiedMedium = false;

    if (urgentNew) {
      const title = `🚨 Срочные ошибки в логах: ${analysis.counts.urgent} за 3ч (${analysis.kinds.urgent} вид.)`;
      const medNote = analysis.counts.medium > 0
        ? `\n\nЕсть ещё заметные ошибки: ${analysis.counts.medium} (${analysis.kinds.medium} вид.) — смотри в панели.`
        : '';
      const message = `Мешают пользователям работать — нужно реагировать.\n\n${previewOf(analysis.urgent)}${medNote}\n\nОткрой Панель сервера → Мимир.`;
      for (const admin of admins) {
        await createNotification(db, {
          user_id: admin.id,
          title,
          message,
          type: 'error',
          link: '/system-panel',
          priority: 'urgent',
        });
      }
      notifiedUrgent = true;
    } else if (mediumNew && mediumCooldownOk) {
      const title = `⚠️ Заметные ошибки в логах: ${analysis.counts.medium} за 3ч (${analysis.kinds.medium} вид.)`;
      const message = `Заметны пользователям, но не блокируют работу.\n\n${previewOf(analysis.medium)}\n\nОткрой Панель сервера → Мимир.`;
      for (const admin of admins) {
        await createNotification(db, {
          user_id: admin.id,
          title,
          message,
          type: 'warning',
          link: '/system-panel',
          priority: 'medium',
        });
      }
      notifiedMedium = true;
    }

    // Отпечатки: normal обновляем всегда (пуша нет). Medium обновляем только
    // когда реально отправили пуш; иначе он повторится после «остывания».
    state.urgent = fpU;
    state.normal = fpN;
    if (notifiedMedium) {
      state.medium = fpM;
      state.last_medium_push_at = new Date(now).toISOString();
    } else if (!mediumNew) {
      state.medium = fpM;
    }
    state.updated_at = new Date(now).toISOString();
    lastFingerprint = fpU;
    await writeSettingJson(db, STATE_KEY, state);

    if (notifiedUrgent || notifiedMedium) {
      log.warn(`[LogMonitor] notified ${admins.length} admin(s): urgent=${notifiedUrgent ? analysis.counts.urgent : 0}, medium=${notifiedMedium ? analysis.counts.medium : 0}, normal=${analysis.counts.normal} (только панель)`);
    } else {
      log.info(`[LogMonitor] ${total} событий — новых пушей нет (u=${analysis.counts.urgent}, m=${analysis.counts.medium}, n=${analysis.counts.normal})`);
    }
  } catch (e) {
    log.error('[LogMonitor] Check failed: ' + e.message);
  }
}

/**
 * Сводка ошибок по важности для панели сервера. По умолчанию отдаёт
 * последний digest из settings; `{ fresh: true }` пересобирает по журналу.
 */
async function getSummary(db, log, opts = {}) {
  const hasJournal = Array.isArray(_testLines) || process.platform === 'linux';
  if (!opts.fresh || !hasJournal) {
    const cached = await readSettingJson(db, DIGEST_KEY);
    if (cached && cached.at) return { ...cached, cached: true };
    // Нет журнала и нет кэша (dev/Windows): не затираем сохранённую сводку
    // нулями — просто отдаём пустую структуру, ничего не записывая.
    if (!hasJournal) {
      return {
        at: new Date().toISOString(), window: '3h', lines: 0,
        counts: { urgent: 0, medium: 0, normal: 0 },
        kinds: { urgent: 0, medium: 0, normal: 0 },
        urgent: [], medium: [], normal: [],
        note: 'журнал journalctl доступен только на Linux', cached: false,
      };
    }
  }
  try {
    const lines = await scanJournal();
    const analysis = analyzeLines(lines);
    const digest = digestOf(analysis, lines.length);
    await writeSettingJson(db, DIGEST_KEY, digest);
    return { ...digest, cached: false };
  } catch (e) {
    if (log) log.error('[LogMonitor] getSummary failed: ' + e.message);
    return {
      at: new Date().toISOString(), window: '3h', lines: 0,
      counts: { urgent: 0, medium: 0, normal: 0 },
      kinds: { urgent: 0, medium: 0, normal: 0 },
      urgent: [], medium: [], normal: [],
      error: e.message, cached: false,
    };
  }
}

function start(db, log) {
  // Каждые 3 часа: 00:00, 03:00, 06:00 ... (МСК)
  _task = cron.schedule('0 0,3,6,9,12,15,18,21 * * *', () => {
    checkAndNotify(db, log);
  }, { timezone: 'Europe/Moscow' });

  log.info('[LogMonitor] Cron started — checks every 3 hours (pino level 40/50/60; уровни: срочные/средние/обычные)');
}

function stop() {
  if (_task) { _task.stop(); _task = null; }
}

module.exports = {
  start, stop, checkAndNotify, getSummary,
  classify, classifySeverity, analyzeLines, prettify,
  LEVEL_RE, ERROR_RE, NOISE_RE, SEVERITY_NOISE_RE, BACKGROUND_RE, MEDIUM_RE, CLIENT_ERROR_RE, URGENT_TEXT_RE, CONSOLE_ERROR_RE, NORMAL_INFO_RE,
  STATE_KEY, DIGEST_KEY,
  _setTestLines,
};
