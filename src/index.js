/**
 * ASGARD CRM - Main Server Entry Point
 * ═══════════════════════════════════════════════════════════════════════════
 */

require('dotenv').config();

// D-210 / задача «mail-killswitch» (шаг 0.5): единый предохранитель почты.
// Ставится ДО require любых сервисов/роутов: патчит nodemailer.createTransport,
// поэтому даже модули, делающие `const { createTransport } = require('nodemailer')`,
// получают уже заглушённую версию. В non-prod реальная SMTP-отправка невозможна,
// кроме адресов из MAIL_ALLOW_TO (для тестов — только Андросов).
require('./lib/mail-killswitch').install();

const fastify = require('fastify')({
  logger: {
    level: process.env.NODE_ENV === 'production' ? 'info' : 'debug',
    // D-544b: НЕ писать секреты из URL в журнал.
    //
    // Найдено 12.12.2026: pino пишет `req.url` целиком, а часть эндпоинтов несёт
    // токен В СТРОКЕ ЗАПРОСА. В журнале лежал полный JWT пользователя:
    //   GET /api/sse/stream?token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9....
    // Токен живёт 7 суток, а журнал читают не только админы: выгрузки логов
    // уходят во внешние контуры (Мимир-анализ). Любой читатель получал
    // действующий доступ от чужого имени.
    //
    // Маскируем значения параметров, чьи ИМЕНА выглядят как секрет. Само имя
    // оставляем — видно, что параметр был, но не его значение.
    serializers: {
      req(req) {
        const SECRET_PARAM = /(^|_|[A-Z])(token|pass|password|secret|key|auth|jwt|pin|session|signature|hash)$/i;
        let url = (req && req.url) || '';
        url = url.replace(/([?&])([^=&#]+)=([^&#]*)/g, (whole, sep, name) =>
          SECRET_PARAM.test(decodeURIComponent(name)) ? `${sep}${name}=***` : whole
        );
        return {
          method: req && req.method,
          url,
          hostname: req && req.hostname,
          remoteAddress: req && req.remoteAddress,
          remotePort: req && req.remotePort,
        };
      },
    },
  },
  // Только loopback: nginx → node. Не доверяем произвольным X-Forwarded-For снаружи.
  trustProxy: process.env.TRUST_PROXY === '0' ? false : '127.0.0.1',
  bodyLimit: 209715200, // 200 MB — для загрузки файлов в pre-tenders, cash и др.
  // ⚠️ `requireHostHeader: false` — Node иначе отвечает на запрос БЕЗ заголовка
  // Host голым «400 Bad Request» с ПУСТЫМ телом (пользователь видит только код,
  // без объяснения). С этой опцией запрос доходит до приложения и получает наш
  // обычный JSON с message/hint (найдено верификатором 16.10.2026).
  http: { requireHostHeader: false },
  // D-311: при остановке сервиса Fastify обязан рвать keep-alive и «висящие»
  // соединения. Без этого nginx держал сокеты до SIGKILL: 20.10.2026 в 10:55
  // сервис не успел закрыться за TimeoutStopSec=30s, systemd убил его
  // (status=9/KILL, Failed with result 'timeout'), а в окне рестарта ушло
  // 55 ответов 502. За неделю 65 рестартов и 1 518 ответов 502, из них 97% —
  // в первые 120 с после старта.
  forceCloseConnections: true,
  // ⚠️ ПРАВИЛО ПРОДУКТА (16.10.2026): пользователь должен видеть ЧТО случилось
  // и ЧТО делать, а не сырой английский JSON. Часть ошибок Fastify возникает
  // ДО маршрутизации и НЕ проходит через setErrorHandler/onSend (битый URL,
  // неверный Content-Type, пустое тело, OPTIONS-preflight) — их перехватывает
  // только frameworkErrors. Без него клиент получал:
  //   {"error":"Bad Request","message":"'/api/%' is not a valid url component"}
  //   {"message":"Unsupported Media Type: undefined"}
  frameworkErrors: function (err, req, reply) {
    const { humanError } = require('./lib/human-error');
    const h = humanError(err);
    reply.code(h.statusCode).send({
      error: h.error,
      message: h.message,
      hint: h.hint,
      statusCode: h.statusCode,
    });
  },
  // ⚠️ Собственная фабрика сервера нужна ради HTTP/0.9: Fastify сам проверяет
  // версию и на неподдерживаемой пишет в сокет захардкоженный английский JSON
  // `{"error":"HTTP Version Not Supported"…}`, МИНУЯ allё хуки и setErrorHandler
  // (node_modules/fastify/lib/route.js). При кастомной фабрике Fastify пропускает
  // эту проверку (`bypass`), и запрос доходит до нашего роутинга — клиент получает
  // обычный человеческий JSON. Заодно здесь ставится requireHostHeader:false
  // (дублирует options.http — Fastify использует фабрику вместо своих опций).
  serverFactory: (handler) => require('http').createServer({ requireHostHeader: false }, handler),
  // ⚠️ Ошибки HTTP-ПАРСЕРА (до Fastify): битый метод/заголовок → «Client Error»,
  // слишком большие заголовки → 431 «Exceeded maximum allowed HTTP header size».
  // Дефолтный обработчик пишет английский JSON ПРЯМО В СОКЕТ, минуя хуки и
  // setErrorHandler (найдено верификатором 16.10.2026). Отдаём человеческий
  // ответ тем же низкоуровневым способом.
  clientErrorHandler: function (err, socket) {
    if (!socket) return;
    if (err && err.code === 'ECONNRESET') return;
    let statusCode = 400;
    if (err && err.code === 'HPE_HEADER_OVERFLOW') statusCode = 431;
    let bodyObj;
    try {
      const { humanError } = require('./lib/human-error');
      // Битый запрос парсера: явно маркируем как ошибку формата, иначе словарь
      // не узнает случай и отдаст общее «Не удалось выполнить действие».
      const h = humanError({ code: err && err.code, statusCode, message: 'Client Error' });
      bodyObj = { error: h.error, message: h.message, hint: h.hint, statusCode: h.statusCode };
    } catch (_) {
      bodyObj = {
        error: statusCode === 431 ? 'headers_too_large' : 'bad_request',
        message: statusCode === 431
          ? 'Слишком большой размер заголовков запроса.'
          : 'Запрос передан в неверном формате.',
        hint: 'Обновите страницу (F5) и повторите действие. Если повторяется — сообщите администратору.',
        statusCode,
      };
    }
    const body = JSON.stringify(bodyObj);
    try {
      if (!socket.destroyed && socket.writable) {
        socket.write(`HTTP/1.1 ${statusCode} ${statusCode === 431 ? 'Request Header Fields Too Large' : 'Bad Request'}\r\n` +
          `Content-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
      }
      socket.destroy();
    } catch (_) { socket.destroy(); }
  },
});

// Allow empty body with Content-Type: application/json (returns {} instead of 400)
fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  if (!body || body.length === 0) return done(null, {});
  try { done(null, JSON.parse(body)); }
  catch (e) { e.statusCode = 400; done(e); }
});

/* D-427: сырые байты — для замера скорости отдачи.
   Клиент шлёт синтетический шум на /api/thing/public/:code/client-log, чтобы
   измерить реальную исходящую полосу. Без этого парсера Fastify отвечал 415 и
   замер отдачи всегда показывал 0 Мбит/с.
   Потолок bodyLimit глобальный (200 МБ) — здесь режем отдельно: 1 МБ хватает,
   а открывать канал для заливки мусора нельзя. */
fastify.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 1048576 }, (req, body, done) => {
  done(null, body);
});

const path = require('path');
const fs = require('fs');

// ─────────────────────────────────────────────────────────────────────────────
// Server-side UA detection: mobile/desktop get different script bundles
// Кэшируем 2 версии index.html при старте (как Сбер/Яндекс)
// ─────────────────────────────────────────────────────────────────────────────
const indexHtmlPath = path.join(__dirname, '../public/index.html');
const reactMobileHtmlPath = path.join(__dirname, '../public/m/index.html');
let indexDesktop = '';
let indexMobile = '';
let reactMobileHtml = '';

function buildIndexVersions() {
  const raw = fs.readFileSync(indexHtmlPath, 'utf8');
  // Десктопная: убираем мобильные скрипты
  indexDesktop = raw
    .replace(/<!-- ASGARD_MOBILE_START -->[\s\S]*?<!-- ASGARD_MOBILE_END -->/g, '<!-- mobile scripts excluded by server -->');
  // Мобильная: убираем десктопные скрипты
  indexMobile = raw
    .replace(/<!-- ASGARD_DESKTOP_START -->[\s\S]*?<!-- ASGARD_DESKTOP_END -->/g, '<!-- desktop scripts excluded by server -->');
  // React mobile app (если собран)
  reactMobileHtml = ''; // Force clear before reading
  try {
    const content = fs.readFileSync(reactMobileHtmlPath, 'utf8');
    const matchBefore = 'empty';
    const matchAfter = content.match(/index-([\w-]+)\.js/);
    console.log(`[buildIndexVersions] File content hash: ${matchAfter ? matchAfter[1] : 'unknown'}`);
    reactMobileHtml = Buffer.from(content); // Store as Buffer to prevent mutation
    reactMobileHtml = reactMobileHtml.toString(); // Convert back
    const matchVerify = reactMobileHtml.match(/index-([\w-]+)\.js/);
    console.log(`[buildIndexVersions] Stored in memory: ${matchVerify ? matchVerify[1] : 'ERROR'}`);
  } catch (e) {
    console.error(`[buildIndexVersions] Failed to read ${reactMobileHtmlPath}:`, e.message);
    reactMobileHtml = '';
  }
}

buildIndexVersions();

// Перезагрузка index.html при изменении (в т.ч. production — иначе /api/version и HTML расходятся)
fs.watchFile(indexHtmlPath, { interval: process.env.NODE_ENV === 'production' ? 5000 : 2000 }, () => {
  try { buildIndexVersions(); console.log('[Server] index.html reloaded'); }
  catch (e) { console.error('[Server] Failed to reload index.html:', e.message); }
});

/**
 * Мобильная оболочка /m/index.html — watcher ОБЯЗАТЕЛЕН и в production.
 *
 * Дефект F-C (21.10.2026): watcher висел под `if (NODE_ENV !== 'production')`,
 * поэтому после выкатки новой мобильной сборки сервис продолжал держать в памяти
 * СТАРЫЙ хэш бандла. Файла с этим хэшем на диске уже не было → все вложенные
 * маршруты /m/* (SPA-fallback отдаётся из памяти) получали 404 → белый экран
 * у живых пользователей (14 записей 404 в nginx error.log, 3 IP).
 * Тот же интервал, что и у desktop-оболочки: в проде 5 с.
 */
fs.watchFile(reactMobileHtmlPath, { interval: process.env.NODE_ENV === 'production' ? 5000 : 2000 }, () => {
  try { buildIndexVersions(); console.log('[Server] /m/index.html reloaded'); }
  catch (e) { console.error('[Server] Failed to reload /m/index.html:', e.message); }
});

function isMobileUA(userAgent) {
  if (!userAgent) return false;
  return /Mobile|Android|iPhone|iPad|iPod|Opera Mini|IEMobile|WPDesktop/i.test(userAgent);
}

function sendIndexHtml(request, reply) {
  reply.type('text/html').header('Cache-Control', 'no-cache').send(indexDesktop);
}

// ─────────────────────────────────────────────────────────────────────────────
// Configuration
// SECURITY: JWT_SECRET обязателен (CRIT-4)
// ─────────────────────────────────────────────────────────────────────────────
const config = {
  port: parseInt(process.env.PORT || '3000', 10),
  host: process.env.HOST || '0.0.0.0',
  jwtSecret: process.env.JWT_SECRET, // SECURITY: Без fallback (CRIT-4)
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  // SECURITY: В production нельзя использовать * (CRIT-6)
  corsOrigin: process.env.CORS_ORIGIN || (process.env.NODE_ENV === 'production' ? 'https://asgard-crm.ru' : '*'),
  uploadDir: process.env.UPLOAD_DIR || './uploads'
};

// ─────────────────────────────────────────────────────────────────────────────
// Plugins
// ─────────────────────────────────────────────────────────────────────────────

// Security headers (SECURITY: helmet)
fastify.register(require('@fastify/helmet'), {
  contentSecurityPolicy: false,         // CSP отключён — инлайн-скрипты/стили в SPA
  crossOriginEmbedderPolicy: false,     // не ломать загрузку внешних ресурсов
  crossOriginResourcePolicy: { policy: 'same-site' }
});

// ⚠️ ПРАВИЛО ПРОДУКТА (16.10.2026): любой ответ ≥400 должен быть понятным
// JSON (message + hint). CORS-preflight без заголовков обрабатывается
// @fastify/cors и отдавал text/plain «Invalid Preflight Request» — технический
// текст без объяснения. Перехватываем ТОЛЬКО «неправильный» OPTIONS (без
// Access-Control-Request-Method): корректный preflight браузера не трогаем.
// Хук регистрируем ДО @fastify/cors — иначе плагин отвечает первым.
fastify.addHook('onRequest', async (request, reply) => {
  if (request.method !== 'OPTIONS') return;
  const hasAcrm = !!request.headers['access-control-request-method'];
  const hasOrigin = !!request.headers.origin;
  // Настоящий preflight: и метод, и Origin. Всё остальное — некорректный
  // запрос: @fastify/cors на ACRM без Origin отдаёт text/plain
  // «Invalid Preflight Request» (найдено верификатором 16.10.2026).
  if (hasAcrm && hasOrigin) return;
  // D-307: `return` обязателен — без него onRequest продолжает цепочку после
  // отправки ответа и Fastify пишет «Reply was already sent» (7× OPTIONS /).
  return reply.code(400).send({
    error: 'bad_preflight',
    message: 'Некорректный предварительный запрос (preflight).',
    hint: 'Обновите страницу (F5) и повторите действие. Если ошибка повторяется — сообщите администратору.',
    statusCode: 400,
  });
});

// CORS
fastify.register(require('@fastify/cors'), {
  origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(','),
  credentials: true
});

// JWT
fastify.register(require('@fastify/jwt'), {
  secret: config.jwtSecret,
  sign: { expiresIn: config.jwtExpiresIn }
});

// Cookies
fastify.register(require('@fastify/cookie'));

// WebSocket v7 (для Fastify v4) — PTY-терминал в панели сервера
fastify.register(require('@fastify/websocket'));

// Multipart (file uploads). Default 200MB — синхронизировано с nginx client_max_body_size.
// Override через env: MAX_FILE_SIZE=104857600 для 100MB.
fastify.register(require('@fastify/multipart'), {
  limits: {
    fileSize: parseInt(process.env.MAX_FILE_SIZE || '209715200', 10) // 200 MB
  }
});

// SECURITY: Block path traversal and sensitive paths for static files
fastify.addHook('onRequest', async (request, reply) => {
  // API routes have their own auth and input validation — skip
  if (request.url.startsWith('/api/')) return;

  const rawUrl = request.raw.url || request.url;
  let url;
  try { url = decodeURIComponent(rawUrl).replace(/\\/g, '/'); }
  catch { return reply.code(400).send('Bad Request'); }

  // Allow known static asset paths
  if (/^\/(assets|css|js|img|images|fonts|icons|manifest)\//i.test(url) ||
      url === '/favicon.ico' || url === '/sw.js' || url === '/manifest.json') {
    return;
  }

  // Allow React mobile app paths (/m/ and its assets)
  if (url === '/m' || url === '/m/' || url.startsWith('/m/')) {
    return;
  }

  // V2: field/sw.js removed — redirect stub handles cleanup via index.html

  // Allow Field PWA paths (/field/ — now serves redirect to /m/)
  if (url === '/field' || url === '/field/' || url.startsWith('/field/')) {
    return;
  }

  // Block /mobile-app/ source directory from web access
  if (url === '/mobile-app' || url.startsWith('/mobile-app/')) {
    reply.code(403).send({ error: 'Forbidden', message: 'Доступ запрещён' });
    return;
  }

  // Block path traversal and sensitive paths
  if (url.includes('..') ||
      /\/\.env/i.test(url) ||
      /\/node_modules/i.test(url) ||
      /\/package[\w.-]*\.json/i.test(url) ||
      /\/etc\/(passwd|shadow|hosts)/i.test(url) ||
      /\/proc\//i.test(url) ||
      /\/var\/log/i.test(url) ||
      /^\/(server|app|index)\.(js|ts)$/i.test(url) ||
      /\/docker-compose/i.test(url) ||
      /\/Dockerfile/i.test(url) ||
      /\/(db|config|migrations|tests|scripts|src)\/?$/i.test(url) ||
      /\/(db|config|migrations|tests|scripts|src)\//i.test(url)) {
    // D-307: `return` обязателен — без него onRequest не прерывает цепочку,
    // маршрут выполняется дальше и Fastify пишет ответ второй раз.
    return reply.code(403).send({ error: 'Forbidden', message: 'Доступ запрещён' });
  }
});

// Gzip/Brotli compression — DISABLED (nginx handles gzip at proxy level)
// @fastify/compress v7 produces empty response bodies for some routes.
// nginx gzip on + gzip_types already covers compression for all responses.
// fastify.register(require('@fastify/compress'), {
//   global: true,
//   encodings: ['gzip', 'deflate'],
//   threshold: 1024
// });

// Field PWA: read index.html at startup (like React mobile)
const fieldIndexPath = path.join(__dirname, '../public/field/index.html');
let fieldHtml = '';
try { fieldHtml = fs.readFileSync(fieldIndexPath, 'utf8'); } catch (_) {}

// Тинг guest SPA
const tingIndexPath = path.join(__dirname, '../public/ting/index.html');
let tingHtml = '';
try { tingHtml = fs.readFileSync(tingIndexPath, 'utf8'); } catch (_) {}

// Тинг Android TV / Переговорка SPA
const tingTvIndexPath = path.join(__dirname, '../public/ting-tv/index.html');
let tingTvHtml = '';
try { tingTvHtml = fs.readFileSync(tingTvIndexPath, 'utf8'); } catch (_) {}

// Чертог командования (Director TV)
const commandCenterTvIndexPath = path.join(__dirname, '../public/command-center-tv/index.html');
let commandCenterTvHtml = '';
try { commandCenterTvHtml = fs.readFileSync(commandCenterTvIndexPath, 'utf8'); } catch (_) {}

// Huginn standalone messenger SPA (/h)
const huginnIndexPath = path.join(__dirname, '../public/h/index.html');
let huginnHtml = '';
try { huginnHtml = fs.readFileSync(huginnIndexPath, 'utf8'); } catch (_) {}

// Перехватываем / и /index.html ДО @fastify/static
// + React mobile app SPA routing для /m/*
// + Field PWA SPA routing для /field/*
fastify.addHook('onRequest', (request, reply, done) => {
  const url = request.url.split('?')[0];

  // DEBUG: Log all requests to /m/*
  if (url.startsWith('/m/')) {
    console.log(`[onRequest] ${url}`);
  }

  /* Фаза 1: privacy отдаётся ДО SPA-перехвата /ting/* — иначе ссылка ведёт на встречу. */
  if (url === '/ting/privacy') {
    const privacyPath = path.join(__dirname, '../public/ting/privacy.html');
    try {
      reply.type('text/html; charset=UTF-8')
        .header('Cache-Control', 'public, max-age=3600')
        .send(fs.readFileSync(privacyPath, 'utf8'));
      return;
    } catch (_) { /* fallthrough to /ting/ */ }
  }

  // Тинг guest: /ting и /ting/{slug}
  if (url === '/ting') {
    reply.redirect(301, '/ting/');
    return;
  }
  if (url === '/ting/' || (url.startsWith('/ting/') && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|webmanifest)$/i))) {
    if (tingHtml) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .send(tingHtml);
      return;
    }
  }

  // Тинг: политика отдана выше, до SPA-перехвата (см. блок перед /ting).

  // Тинг TV Переговорка: /ting-tv (Android TV APK / fullscreen)
  if (url === '/ting-tv') {
    reply.redirect(301, '/ting-tv/');
    return;
  }
  if (url === '/ting-tv/' || (url.startsWith('/ting-tv/') && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map)$/i))) {
    let html = tingTvHtml;
    try { html = fs.readFileSync(tingTvIndexPath, 'utf8'); tingTvHtml = html; } catch (_) {}
    if (html) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .send(html);
      return;
    }
  }

  // Чертог командования TV: /command-center-tv
  if (url === '/command-center-tv') {
    reply.redirect(301, '/command-center-tv/');
    return;
  }
  // pair.html и прочие ассеты — через static; SPA только для / и путей без расширения
  if (url === '/command-center-tv/' || (url.startsWith('/command-center-tv/') && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|wav|ogg|html)$/i))) {
    let html = commandCenterTvHtml;
    try { html = fs.readFileSync(commandCenterTvIndexPath, 'utf8'); commandCenterTvHtml = html; } catch (_) {}
    if (html) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .send(html);
      return;
    }
  }

  // Huginn standalone: /h и deep-links (invite etc.)
  if (url === '/h') {
    reply.redirect(301, '/h/');
    return;
  }
  if (url === '/h/' || (url.startsWith('/h/') && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|webmanifest)$/i))) {
    // Read from disk each request — boot-time cache stale after UI rewrite (ROUND-5)
    let html = huginnHtml;
    try { html = fs.readFileSync(huginnIndexPath, 'utf8'); huginnHtml = html; } catch (_) {}
    if (html) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .send(html);
      return;
    }
  }

  // React mobile app: /m → /m/ redirect
  if (url === '/m') {
    reply.redirect(301, '/m/');
    return;
  }

  // React mobile app: SPA fallback для всех /m/* путей
  // Включаем glb/gltf — иначе 3D-аватары получают HTML вместо модели
  // ИСКЛЮЧЕНИЕ: /m/game/** — статика игр (ASGARD OIL). Без этого SPA-фолбэк
  // отдавал React CRM, и игра «вылетала» на /welcome вместо запуска.
  if (url === '/m/' || (url.startsWith('/m/') && !url.startsWith('/m/game/') && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|glb|gltf|bin|wasm)$/i))) {
    if (reactMobileHtml) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .header('Pragma', 'no-cache')
        .header('Expires', '0')
        .send(reactMobileHtml);
      return;
    }
  }

  // Explicitly serve /m/index.html (prevent @fastify/static from serving stale cached version)
  if (url === '/m/index.html') {
    const match = reactMobileHtml.match(/index-([\w-]+)\.js/);
    console.log(`[/m/index.html request] Serving stored reactMobileHtml with hash: ${match ? match[1] : 'ERROR'}`);
    if (reactMobileHtml) {
      reply.type('text/html')
        .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
        .header('Pragma', 'no-cache')
        .header('Expires', '0')
        .send(reactMobileHtml);
      return;
    }
  }

  // Field PWA: /field → /field/ redirect
  if (url === '/field') {
    reply.redirect(301, '/field/');
    return;
  }

  // Field PWA: SPA fallback for all /field/* paths (except static assets and help.html)
  if (url === '/field/' || (url.startsWith('/field/') && !url.match(/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|json|map|html)$/i) && url !== '/field/help')) {
    if (fieldHtml) {
      reply.type('text/html').header('Cache-Control', 'no-cache').send(fieldHtml);
      return;
    }
  }

  // Root: мобильный UA → redirect на React app
  if (url === '/' || url === '/index.html') {
    const ua = request.headers['user-agent'] || '';
    if (isMobileUA(ua) && reactMobileHtml) {
      reply.redirect(302, '/m/');
      return;
    }
    sendIndexHtml(request, reply);
    return;
  }

  // /download → /download.html (отдельный лендинг для скачивания APK).
  // Без этого SPA-роутер ловил бы /download как unknown route и отдавал главный
  // index.html (пользователь видит главную CRM вместо лендинга скачивания).
  if (url === '/download') {
    const dl = path.join(__dirname, '../public/download.html');
    try {
      const html = fs.readFileSync(dl, 'utf8');
      reply.type('text/html').header('Cache-Control', 'no-cache').send(html);
      return;
    } catch (_) { /* файла нет → пропускаем дальше */ }
  }

  done();
});

// Intercept /m/index.html with preHandler (runs BEFORE @fastify/static)
fastify.addHook('preHandler', async (request, reply) => {
  const url = request.url.split('?')[0];
  if (url === '/m/index.html' && reactMobileHtml) {
    const match = reactMobileHtml.match(/index-([\w-]+)\.js/);
    console.log(`[preHandler] Intercepted /m/index.html, serving fresh from memory (hash: ${match ? match[1] : '?'})`);
    reply.type('text/html')
      .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
      .header('Pragma', 'no-cache')
      .header('Expires', '0')
      .send(reactMobileHtml);
  }
});

// Static files (frontend) with cache-busting headers
fastify.register(require('@fastify/static'), {
  root: path.join(__dirname, '../public'),
  prefix: '/',
  setHeaders(res, filePath) {
    // Дашборд разработки (/dev-roadmap/*): правится мной и должен доезжать сразу, без 30-дневного immutable.
    // Проверяем ДО html-ветки, иначе index.html вернётся раньше и не получит X-Robots-Tag.
    if (filePath.includes(`${path.sep}dev-roadmap${path.sep}`) || filePath.includes('/dev-roadmap/')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      return;
    }
    // HTML files: always revalidate (browser checks freshness each time)
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
      return;
    }
    // SW: must not be cached aggressively
    if (filePath.endsWith('sw.js')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      return;
    }
    // Field PWA JS/CSS: immutable (?v=SHELL_VERSION гарантирует свежесть при bump)
    if (filePath.includes('/field/') && /\.(js|css)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
      return;
    }
    // ASGARD OIL (/game/oil-asgard/**): НЕ immutable. У модулей игры нет
    // ?v= в URL, поэтому 30-дневный immutable-кэш держал старые game.js и
    // state.js — фиксы не доезжали, игрок видел прежнее поведение.
    // Игра должна обновляться вместе с SHELL_VERSION, поэтому revalidate.
    if (/[\\/]game[\\/]oil-asgard[\\/]/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      return;
    }
    // JS, CSS, images, fonts, 3D models: cache 30 days (?v= in URL guarantees freshness)
    if (/\.(js|css|png|jpg|jpeg|gif|svg|ico|woff2?|ttf|eot|webp|glb|gltf)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
      return;
    }
    // manifest.json
    if (filePath.endsWith('.json')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
});

// Intercept /m/index.html AFTER @fastify/static but BEFORE send (onSend hook)
// This ensures we always serve the fresh SPA HTML from memory, not disk cache
// D-307: хук ОБЯЗАН быть done-style, а не `async`. В паре со вторым onSend-хуком
// (`human-friendly errors`, ниже) async-форма давала двойной ответ: обработчик,
// вызвавший `reply.send()` без `return`, получал «Reply was already sent» +
// `Unhandled Promise Rejection / ERR_HTTP_HEADERS_SENT` со стеком
// safeWriteHead → onSendEnd → wrapOnSendEnd → next → handleResolve.
// 1 097 таких событий за 14–20.10.2026 (99% из них — /api/telephony/*).
fastify.addHook('onSend', (request, reply, payload, done) => {
  const url = request.url.split('?')[0];
  if (url === '/m/index.html' && reactMobileHtml) {
    const match = reactMobileHtml.match(/index-([\w-]+)\.js/);
    console.log(`[onSend hook] Intercepted /m/index.html, serving fresh from memory (hash: ${match ? match[1] : '?'})`);
    reply.type('text/html')
      .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
      .header('Pragma', 'no-cache')
      .header('Expires', '0');
    return done(null, reactMobileHtml);
  }
  return done(null, payload);
});

// Uploads directory — served separately (uploads/ is outside public/)
// D-220 (VERIFY-C, 20.09; расширено независимым верификатором): в uploads/ лежат файлы,
// загруженные пользователями. Статика @fastify/static выставляет Content-Type ПО РАСШИРЕНИЮ,
// поэтому сохранённый `.html`/`.svg` отдавался как text/html и ИСПОЛНЯЛСЯ в домене CRM
// (stored XSS от залогиненного сотрудника). `nosniff` это НЕ лечит — сервер сам объявляет тип.
// Барьер ставим ГЛОБАЛЬНО на всю раздачу uploads/ (а не по одному загрузчику — урок D-203/D-206):
//   1) белый список расширений на входе (src/lib/upload-ext.js) в каждом загрузчике;
//   2) здесь — принудительный безопасный Content-Type по расширению сохранённого файла;
//   3) nosniff как дополнительный слой.
// Барьер: /uploads/private/** НЕ раздаётся статикой — только через ACL-роуты.
// Хук на КОРНЕВОМ инстансе: дочерний плагин не покрыл бы маршруты статики.
fastify.addHook('onRequest', (req, reply, next) => {
  // Нормализуем URL до проверки: раньше проверка шла по `req.raw.url` с одним слэшем,
  // и обходилась `//`, `./`, `%2e`, `%252e` (верификатор 18.12.2026: на проде
  // /uploads//private/... и /uploads/%2e/private/... отдавались с кодом 200).
  // Декодируем до стабилизации, схлопываем `//` и `..`, проверяем по нормализованному.
  const rawUrl = String(req.raw.url || '');
  const pathOnly = rawUrl.split('?')[0];
  let decoded = pathOnly;
  for (let i = 0; i < 5; i += 1) {
    let next = decoded;
    try { next = decodeURIComponent(decoded); } catch (_) { break; }
    if (next === decoded) break;
    decoded = next;
  }
  const normalized = path.posix.normalize(decoded.replace(/\\/g, '/'));
  const isForbidden = (p) => /^\/uploads\/(private(\/|$)|doc-hub\/obs-letters(\/|$))/i.test(p);
  if (isForbidden(normalized) || isForbidden(decoded) || isForbidden(pathOnly)) {
    return reply.code(404).send({ error: 'Не найдено' });
  }
  next();
});

fastify.register(require('@fastify/static'), {
  root: path.join(__dirname, '../uploads'),
  prefix: '/uploads/',
  decorateReply: false,
  // P0 (верификатор 17.10.2026): приватные подкаталоги (private/) НЕ раздаются
  // статикой вовсе — файлы актов сверки доступны только через ACL-роут.
  // Барьер на уровне сервера, а не по одному файлу: класс дефекта «утечка через
  // предсказуемый URL» закрывается целиком.
  setHeaders: (res, filePath) => {
    const { isDangerousExt, safeContentType } = require('./lib/upload-ext');
    const ext = path.extname(filePath || '').toLowerCase();
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (isDangerousExt(ext)) {
      // HTML/SVG/XML: блокируем ИСПОЛНЕНИЕ (CSP sandbox без allow-scripts — скрипт не
      // запустится даже в том же origin), но оставляем рендер статичных документов
      // (серверные экспорты смет: html с 0 <script>, проверено на проде).
      // charset ОБЯЗАТЕЛЕН: @fastify/static добавлял его автоматически, а мы перезаписываем
      // Content-Type — без charset кириллица в серверных HTML-экспортах превращалась в кракозябры.
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:");
      res.setHeader('Content-Type', ext === '.svg' ? 'image/svg+xml' : 'text/html; charset=utf-8');
      return;
    }
    if (safeContentType(ext, null) === 'application/octet-stream' && !['.bin'].includes(ext)) {
      // Неизвестное расширение — отдаём как поток байт, браузер не исполнит.
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment');
      return;
    }
    // Тип берём ИЗ ПОЛИТИКИ (safeContentType), а не из локальной таблицы: значение безопасно
    // по построению, и это видно гейту класса, а не только человеку.
    res.setHeader('Content-Type', safeContentType(ext, null) + (ext === '.txt' || ext === '.csv' ? '; charset=utf-8' : ''));
  },
});

// Rate limiting
// SECURITY B8: Per-user rate limit (not just per-IP)
// Анонимы (сканеры / без Bearer) — жёстче; с Authorization — лимит офисной SPA.
const RATE_LIMIT_AUTH_MAX = parseInt(process.env.RATE_LIMIT_MAX || '10000', 10);
const RATE_LIMIT_ANON_MAX = parseInt(process.env.RATE_LIMIT_ANON_MAX || '180', 10);
fastify.register(require('@fastify/rate-limit'), {
  hook: 'preHandler',  // Run after authenticate so request.user is available for keyGenerator
  max: (request) => (request.headers.authorization ? RATE_LIMIT_AUTH_MAX : RATE_LIMIT_ANON_MAX),
  timeWindow: parseInt(process.env.RATE_LIMIT_WINDOW || '60000', 10),
  keyGenerator: (request) => request.user?.id ? `user_${request.user.id}` : request.ip,
  allowList: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
  addHeadersOnExceeding: { 'x-ratelimit-limit': true, 'x-ratelimit-remaining': true, 'x-ratelimit-reset': true },
  addHeaders: { 'x-ratelimit-limit': true, 'x-ratelimit-remaining': true, 'x-ratelimit-reset': true }
});

// ─────────────────────────────────────────────────────────────────────────────
// Database Connection
// ─────────────────────────────────────────────────────────────────────────────
const db = require('./services/db');

fastify.decorate('db', db);

// ─────────────────────────────────────────────────────────────────────────────
// Authentication Decorator
// SECURITY: Проверка pinVerified и mustChangePassword (HIGH-7, MED-4)
// ─────────────────────────────────────────────────────────────────────────────
fastify.decorate('authenticate', async function(request, reply) {
  try {
    // Токен можно передать в query (?token=). Это нужно для обычных ссылок:
    // <img src>, <a href>, скачивание файла — браузер сам их запрашивает и
    // заголовок Authorization не отправляет. Без этого фото и скачивание
    // документов отвечали 401 при живом файле (случай 01.12.2026).
    // Ослабления нет: тот же JWT, та же подпись и срок, другой способ передачи.
    if (!request.headers.authorization && request.query && request.query.token) {
      request.headers.authorization = 'Bearer ' + request.query.token;
    }
    await request.jwtVerify();

    // SECURITY: Проверка PIN-верификации (HIGH-7)
    if (request.user.pinVerified === false) {
      const allowedPaths = ['/api/auth/verify-pin', '/api/auth/setup-credentials', '/api/auth/me'];
      if (!allowedPaths.some(p => request.url.startsWith(p))) {
        return reply.code(403).send({ error: 'Forbidden', message: 'Требуется подтверждение PIN' });
      }
    }

    // SECURITY: Проверка обязательной смены пароля (MED-4)
    if (request.user.mustChangePassword) {
      const allowedPaths = ['/api/auth/setup-credentials', '/api/auth/change-password', '/api/auth/me'];
      if (!allowedPaths.some(p => request.url.startsWith(p))) {
        return reply.code(403).send({ error: 'Forbidden', message: 'Требуется смена пароля' });
      }
    }

    // Huginn guest: messenger-only surface (not CRM modules)
    const huginnAcl = require('./services/huginn-acl');
    if (!request.user.is_huginn_guest && request.user.role !== 'huginn_guest') {
      // lazy DB flag if JWT from older login
      try {
        const { rows } = await db.query(
          'SELECT is_huginn_guest FROM users WHERE id = $1',
          [request.user.id]
        );
        if (rows[0] && rows[0].is_huginn_guest) request.user.is_huginn_guest = true;
      } catch (_) { /* column missing pre-migrate */ }
    }
    if (huginnAcl.assertGuestApiAccess(request, reply)) return;
  } catch (err) {
    // D-313: НЕ отдавать сюда английское `Unauthorized` — клиенты показывают
    // поле `error` как текст, и пользователь видел латиницу на экране PIN.
    // Код 401 в статусе, текст — русский.
    return reply.code(401).send({
      error: 'Требуется авторизация',
      message: 'Требуется авторизация',
      hint: 'Войдите в систему заново.',
      code: 'unauthorized',
    });
  }
});

// Role check decorator — поддержка групп ролей (M15)
fastify.decorate('requireRoles', function(roles) {
  return async function(request, reply) {
    await fastify.authenticate(request, reply);
    if (reply.sent) return; // authenticate уже отправил ошибку

    const userRole = request.user.role;
    if (userRole === 'ADMIN') return; // ADMIN всегда проходит
    if (roles.includes(userRole)) return;
    // HEAD_TO наследует доступы TO
    if (userRole === 'HEAD_TO' && roles.includes('TO')) return;
    // HEAD_PM наследует доступы PM
    if (userRole === 'HEAD_PM' && roles.includes('PM')) return;
    // HR_MANAGER наследует доступы HR
    if (userRole === 'HR_MANAGER' && roles.includes('HR')) return;
    // CHIEF_ENGINEER наследует доступы WAREHOUSE
    if (userRole === 'CHIEF_ENGINEER' && roles.includes('WAREHOUSE')) return;

    reply.code(403).send({ error: 'Forbidden', message: 'Недостаточно прав' });
  };
});

// Permission check decorator (модульные роли M1)
// Использование: preHandler: [fastify.requirePermission('tenders', 'read')]
// ADMIN всегда проходит. Для остальных проверяет user_permissions.
fastify.decorate('requirePermission', function(moduleKey, operation = 'read') {
  return async function(request, reply) {
    await fastify.authenticate(request, reply);
    if (reply.sent) return; // authenticate уже отправил 401

    // ADMIN bypass
    if (request.user.role === 'ADMIN') return;

    // Check user_permissions first, fallback to role_presets
    let { rows } = await db.query(
      `SELECT can_read, can_write, can_delete FROM user_permissions
       WHERE user_id = $1 AND module_key = $2`,
      [request.user.id, moduleKey]
    );

    if (rows.length === 0) {
      // Role inheritance map (child inherits parent permissions)
      const ROLE_INHERIT = {
        'HEAD_PM': 'PM', 'HEAD_TO': 'TO',
        'HR_MANAGER': 'HR', 'CHIEF_ENGINEER': 'WAREHOUSE'
      };
      const rolesToCheck = [request.user.role];
      if (ROLE_INHERIT[request.user.role]) rolesToCheck.push(ROLE_INHERIT[request.user.role]);

      // Fallback to role_presets for the user's role (with inheritance)
      const preset = await db.query(
        `SELECT can_read, can_write, can_delete FROM role_presets
         WHERE role = ANY($1) AND module_key = $2
         ORDER BY can_write DESC, can_read DESC LIMIT 1`,
        [rolesToCheck, moduleKey]
      );
      rows = preset.rows;
    }

    if (rows.length === 0) {
      return reply.code(403).send({ error: 'Forbidden', message: 'Нет доступа к модулю' });
    }

    const perm = rows[0];
    const allowed =
      (operation === 'read' && perm.can_read) ||
      (operation === 'write' && perm.can_write) ||
      (operation === 'delete' && perm.can_delete);

    if (!allowed) {
      return reply.code(403).send({ error: 'Forbidden', message: `Нет права "${operation}" на модуль "${moduleKey}"` });
    }
  };
});

// ─────────────────────────────────────────────────────────────────────────────
// Field Authentication Decorator (separate from CRM JWT)
// ─────────────────────────────────────────────────────────────────────────────
const fieldJwt = require('jsonwebtoken');
const fieldCrypto = require('crypto');
// ВАЖНО: fallback должен совпадать с подписью токена в routes/field-auth.js
// (там JWT_SECRET + '_field'). Иначе при отсутствии FIELD_JWT_SECRET в .env
// секреты подписи и проверки расходятся → все field-токены дают 401.
const FIELD_JWT_SECRET = process.env.FIELD_JWT_SECRET || (process.env.JWT_SECRET + '_field');

fastify.decorate('fieldAuthenticate', async function(request, reply) {
  try {
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return reply.code(401).send({ error: 'Требуется авторизация Field' });
    }

    const token = authHeader.replace('Bearer ', '');
    let payload;
    try {
      payload = fieldJwt.verify(token, FIELD_JWT_SECRET);
    } catch (jwtErr) {
      return reply.code(401).send({ error: 'Токен недействителен или истёк' });
    }

    if (payload.type !== 'field') {
      return reply.code(401).send({ error: 'Неверный тип токена' });
    }

    // Check session exists
    const tokenHash = fieldCrypto.createHash('sha256').update(token).digest('hex');
    const { rows: sessions } = await db.query(
      `SELECT id FROM field_sessions WHERE token_hash = $1 AND expires_at > NOW()`,
      [tokenHash]
    );

    if (sessions.length === 0) {
      return reply.code(401).send({ error: 'Сессия не найдена или истекла' });
    }

    // Load employee
    const { rows: employees } = await db.query(
      `SELECT id, fio, phone, city, position, role_tag, is_active, is_self_employed,
              naks, naks_expiry, imt_number, imt_expires, permits, clothing_size, shoe_size, headwear_size,
              phone_verified, field_last_login, day_rate
       FROM employees WHERE id = $1`,
      [payload.employee_id]
    );

    if (employees.length === 0 || !employees[0].is_active) {
      return reply.code(403).send({ error: 'Сотрудник не активен' });
    }

    request.fieldEmployee = employees[0];

    // PIN обязателен для всего Field API, кроме шагов настройки/проверки PIN
    const pathOnly = String(request.raw?.url || request.url || '').split('?')[0];
    const pinExempt =
      pathOnly === '/api/field/auth/setup-pin' ||
      pathOnly === '/api/field/auth/verify-pin' ||
      pathOnly === '/api/field/auth/reset-pin' ||
      pathOnly === '/api/field/auth/logout' ||
      pathOnly === '/api/field/auth/me' ||
      pathOnly === '/api/field/auth/push-subscribe';

    if (!pinExempt) {
      const { rows: pinRows } = await db.query(
        `SELECT u.pin_hash
         FROM employees e
         LEFT JOIN users u ON u.id = e.user_id
         WHERE e.id = $1`,
        [payload.employee_id]
      );
      if (!pinRows[0]?.pin_hash) {
        return reply.code(403).send({
          error: 'Сначала создайте PIN',
          code: 'NEED_PIN_SETUP',
        });
      }
    }

    // Update last_active_at (fire-and-forget)
    db.query(`UPDATE field_sessions SET last_active_at = NOW() WHERE id = $1`, [sessions[0].id])
      .catch(() => {});
  } catch (err) {
    return reply.code(401).send({ error: 'Ошибка авторизации Field' });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Field API error log — все 4xx/5xx /api/field → journalctl [field-api]
// Не дублирует тело ответа, не пишет токены. 401 оставляем как warn (частота сессий).
// ─────────────────────────────────────────────────────────────────────────────
fastify.addHook('onResponse', (request, reply, done) => {
  try {
    const rawUrl = request.raw?.url || request.url || '';
    const pathOnly = rawUrl.split('?')[0];
    if (pathOnly.startsWith('/api/field')) {
      const status = reply.statusCode || 0;
      if (status >= 400) {
        const meta = {
          method: request.method,
          url: pathOnly,
          statusCode: status,
          req_id: request.id,
          responseTime: reply.elapsedTime,
        };
        if (request.fieldEmployee?.id) meta.field_employee_id = request.fieldEmployee.id;

        // D-319: 401 на /api/field/* — ШТАТНОЕ поведение, а не ошибка.
        // Приложение при старте проверяет, жива ли сессия: нет токена → 401 →
        // показывается экран входа. За сутки таких 188 строк (по 47 на четыре
        // ручки) — это засоряло журнал и мешало искать настоящие сбои.
        //
        // D-323 (будильник 23.10): 404 на /api/field/auth/check-phone —
        // рабочий опечатался в номере, сервер честно ответил «не найден»,
        // через 5 секунд он вошёл с правильным номером. Это НЕ ошибка сервера,
        // но 404 шёл уровнем warn и попал в пуш.
        //
        // Правило: 5xx — error; 401 и 404 — debug (штатный ответ, клиент
        // показывает «неверный номер/нет сессии»); остальные 4xx (400/403/409) —
        // warn, потому что это чаще реальный дефект валидации или прав.
        const isRoutine = status === 401 || status === 404;
        if (status >= 500) {
          fastify.log.error(meta, '[field-api]');
        } else if (isRoutine) {
          fastify.log.debug(meta, '[field-api] штатный ответ клиенту');
        } else {
          fastify.log.warn(meta, '[field-api]');
        }
      }
    }
  } catch (_) { /* never break response */ }

  // Автоаудит мутаций desktop CRM (для дайджеста активности и разбора действий)
  try {
    const { recordApiMutation } = require('./lib/crm-audit');
    if (fastify.db) recordApiMutation(fastify.db, request, reply);
  } catch (_) { /* never break response */ }

  // Учёт времени в СРМ: отметка минуты активности на каждый API-запрос.
  // Делается здесь, а не в onRequest, потому что request.user появляется
  // только после preHandler[authenticate] — в onRequest его ещё нет.
  // Стоимость — инкремент в Map; в БД улетает раз в 30 сек пачкой
  // (src/services/crm-activity.js).
  try {
    const pathOnly = String(request.raw?.url || request.url || '').split('?')[0];
    const userId = request.user && request.user.id;
    if (userId && pathOnly.startsWith('/api/')) {
      const crmActivity = require('./services/crm-activity');
      crmActivity.tick(userId, pathOnly);
    }
  } catch (_) { /* never break response */ }

  done();
});

// ─────────────────────────────────────────────────────────────────────────────
// Routes
// ─────────────────────────────────────────────────────────────────────────────
fastify.register(require('./routes/field-auth'), { prefix: '/api/field/auth' });
fastify.register(require('./routes/field-worker'), { prefix: '/api/field/worker' });
fastify.register(require('./routes/field-checkin'), { prefix: '/api/field/checkin' });
fastify.register(require('./routes/field-reports'), { prefix: '/api/field/reports' });
fastify.register(require('./routes/field-photos'), { prefix: '/api/field/photos' });
fastify.register(require('./routes/field-manage'), { prefix: '/api/field/manage' });
fastify.register(require('./routes/field-logistics'), { prefix: '/api/field/logistics' });
fastify.register(require('./routes/field-funds'), { prefix: '/api/field/funds' });
fastify.register(require('./routes/field-packing'), { prefix: '/api/field/packing' });
fastify.register(require('./routes/field-assembly'), { prefix: '/api/field/assembly' }); // WMS: сбор паллет рабочими
fastify.register(require('./routes/field-stages'), { prefix: '/api/field/stages' });
fastify.register(require('./routes/field-achievements'), { prefix: '/api/field/achievements' });
fastify.register(require('./routes/field-gamification'), { prefix: '/api/field/gamification' });
fastify.register(require('./routes/field-trade'),        { prefix: '/api/field/gamification' });
fastify.register(require('./routes/field-hall'),         { prefix: '/api/field/hall' });
fastify.register(require('./routes/field-pipeline'),      { prefix: '/api/field/pipeline' });
fastify.register(require('./routes/field-chemlab'),       { prefix: '/api/field/chemlab' });
fastify.register(require('./routes/field-academy'),      { prefix: '/api/field/academy' });
fastify.register(require('./routes/field-seasonal'),     { prefix: '/api/field/seasonal' });
fastify.register(require('./routes/field-earnings'),     { prefix: '/api/field/earnings' });
fastify.register(require('./routes/field-nd'),           { prefix: '/api/field/nd' }); // электронные наряды-допуски (мастер/бригада)
fastify.register(require('./routes/field-readiness-alias'), { prefix: '/api/field/readiness' }); // bw-compat: старый mobile bundle → редирект на /api/field/worker/readiness
fastify.register(require('./routes/field-pm'),           { prefix: '/api/pm' });
fastify.register(require('./routes/academy-nmd'),        { prefix: '/api/pm/academy-nmd' });
fastify.register(require('./routes/app-updates'),        { prefix: '/api/app' });
fastify.register(require('./routes/client-errors'),      { prefix: '/api/client-errors' });
fastify.register(require('./routes/admin-system'),       { prefix: '/api/admin/system' });
fastify.register(require('./routes/gamification-admin'), { prefix: '/api/gamification/admin' });
fastify.register(require('./routes/gamification-crud'), { prefix: '/api/gamification/crud' });
fastify.register(require('./routes/auth'), { prefix: '/api/auth' });
fastify.register(require('./routes/users'), { prefix: '/api/users' });
// ASGARD OIL: прогресс, рейтинг, обменник. Без этой регистрации игра
// работала «локально», а /api/oil/* отвечал 404 — прогресс не подтягивался.
fastify.register(require('./routes/oil-game'), { prefix: '/api/oil' });
fastify.register(require('./routes/pre_tenders'), { prefix: '/api/pre-tenders' });
// Опросные листы (22.11.2026): 20 шаблонов по услугам, заполнение в заявке,
// автозаполнение по разговору, отправка клиенту.
fastify.register(require('./routes/questionnaires'), { prefix: '/api/questionnaires' });
fastify.register(require('./routes/tenders'), { prefix: '/api/tenders' });
fastify.register(require('./routes/tenders-registry'), { prefix: '/api/tenders' });
const pmDuty = require('./routes/pm-duty');
fastify.register(pmDuty, { prefix: '/api/pm-duty' });
fastify.register(pmDuty.reviewRoutes, { prefix: '/api/tenders' });
// Запрос документации заказчику с карточки анализа: форма + отправка письма.
fastify.register(require('./routes/tender-doc-request'), { prefix: '/api/tenders' });
fastify.register(require('./routes/tenders-hub'), { prefix: '/api/tenders-hub' }); // S-7: единый агрегатор feed
// D-586: «Все заявки и тендеры» — общая read-only лента для всех ролей.
fastify.register(require('./routes/unified-feed'), { prefix: '/api/unified-feed' });
// Дашборд разработки директора развития: доступ по секретной ссылке (ROADMAP_SECRET), не через логин CRM.
fastify.register(require('./routes/dev-roadmap'), { prefix: '/api/dev-roadmap' });
fastify.register(require('./routes/estimates'), { prefix: '/api/estimates' });
fastify.register(require('./routes/works'), { prefix: '/api/works' });
fastify.register(require('./routes/work-readiness'), { prefix: '/api/work-readiness' });
fastify.register(require('./routes/birthdays'), { prefix: '/api/birthdays' });  // C-14: виджет ДР на главной
fastify.register(require('./routes/birthday-gifts'), { prefix: '/api/birthday-gifts' });
fastify.register(require('./routes/customers'), { prefix: '/api/customers' });
fastify.register(require('./routes/contracts'), { prefix: '/api/contracts' }); // V475: карточка договора — счета, письма, акты, работы
fastify.register(require('./routes/expenses'), { prefix: '/api/expenses' });
fastify.register(require('./routes/kpi-money'), { prefix: '/api/kpi-money' }); // KPI v2: серверный агрегат /expenses-by-category для donut
fastify.register(require('./routes/incomes'), { prefix: '/api/incomes' });
fastify.register(require('./routes/calendar'), { prefix: '/api/calendar' });

// Public guest RSVP page (Outlook-like invite link without auth)
fastify.register(async function invitePublic(fastify) {
  fastify.get('/invite/:token', async (request, reply) => {
    // Reuse calendar invite handler via internal redirect to API HTML
    return reply.redirect(`/api/calendar/invite/${encodeURIComponent(request.params.token)}`);
  });
});
fastify.register(require('./routes/staff'), { prefix: '/api/staff' });
// V536: сканы документов сотрудника (паспорт/СНИЛС/ИНН) — загрузка, распознавание,
// архив в карточке. Тот же префикс, что у staff: пути не конфликтуют (/docs/extract,
// /documents/:id/file, /employees/:id/documents).
fastify.register(require('./routes/staff-documents'), { prefix: '/api/staff' });
fastify.register(require("./routes/employee_collections"), { prefix: "/api/employee-collections" });
fastify.register(require('./routes/notifications'), { prefix: '/api/notifications' });
fastify.register(require('./routes/files'), { prefix: '/api/files' });
// Печать файлов на офисный принтер (Canon MF750C) из мобильной CRM.
// Сервер видит офисную сеть через tun0, CUPS — на localhost:631.
fastify.register(require('./routes/print'), { prefix: '/api/print' });
// Общая папка офиса (\\192.168.22.10\WorkFolder) через FUSE-мост asgard-share.
// Путь — SHARED_DRIVE_ROOT, иначе роуты отвечают 503, а не 500.
fastify.register(require('./routes/shared-drive'), { prefix: '/api/shared-drive' });
// OCR-контур сканов (V570): tesseract → ИИ → переименование.
// Стартует сам, если enabled=1 в shared_drive_ocr_settings.
try {
  const { ScanOcrWorker } = require('./services/scan-ocr-worker');
  const scanOcrWorker = new ScanOcrWorker(fastify.db, fastify.log);
  fastify.addHook('onReady', async () => { scanOcrWorker.start(); fastify.log.info('[ScanOCR] Background worker started'); });
  fastify.addHook('onClose', async () => { scanOcrWorker.stop(); });
} catch (scanOcrErr) {
  fastify.log.warn('[ScanOCR] Init skipped: ' + scanOcrErr.message);
}
// Контур распределения сканов из СКАНЫ по связанным папкам (V573):
// скан лежит в СКАНЫ 72 часа, затем Мимир ищет подходящую папку по
// содержимому и перемещает файл (SMB2-rename).
try {
  const { SharedDriveDistributor } = require('./services/shared-drive-distributor');
  const scanDistributor = new SharedDriveDistributor(fastify.db, fastify.log);
  fastify.addHook('onReady', async () => { scanDistributor.start(); fastify.log.info('[ScanDist] Background worker started'); });
  fastify.addHook('onClose', async () => { scanDistributor.stop(); });
  fastify.decorate('scanDistributor', scanDistributor);
} catch (scanDistErr) {
  fastify.log.warn('[ScanDist] Init skipped: ' + scanDistErr.message);
}
fastify.register(require('./routes/settings'), { prefix: '/api/settings' });
fastify.register(require('./routes/reports'), { prefix: '/api/reports' });
fastify.register(require('./routes/mimir'), { prefix: '/api/mimir' });
fastify.register(require('./routes/mimir-conductor'), { prefix: '/api/mimir' });
fastify.register(require('./routes/mimir-letter'), { prefix: '/api/mimir' });
fastify.register(require('./routes/hints'), { prefix: '/api' });
fastify.register(require('./routes/page-view'), { prefix: '/api' });
// Настройки интерфейса за пользователем: свёрнутые периоды ДВ, колонки.
// Без сервера состояние живёт только во вкладке и теряется при перезагрузке.
fastify.register(require('./routes/ui-prefs'), { prefix: '/api/ui-prefs' });
fastify.register(require('./routes/geo'), { prefix: '/api/geo' });
fastify.register(require('./routes/email'), { prefix: '/api/email' });
fastify.register(require('./routes/acts-import'), { prefix: '/api/acts/import' }); // V557: пакетный импорт ЭДО/1С
fastify.register(require('./routes/acts'), { prefix: '/api/acts' });
fastify.register(require('./routes/invoices'), { prefix: '/api/invoices' });
fastify.register(require('./routes/billing-inflow'), { prefix: '/api/billing' }); // V555: график поступлений
fastify.register(require('./routes/correspondence'), { prefix: '/api/correspondence' });
fastify.register(require('./routes/letter'), { prefix: '/api/letter' });
fastify.register(require('./routes/proxies'), { prefix: '/api/proxies' });
fastify.register(require('./routes/equipment'), { prefix: '/api/equipment' });
fastify.register(require('./routes/icons'), { prefix: '/api/icons' }); // V254: реестр SVG-иконок каталога (manifest.json)
// 24.06.2026: /api/health уже есть в репо (другой route), не дублируем
fastify.register(require('./routes/data'), { prefix: '/api/data' });
fastify.register(require('./routes/permissions'), { prefix: '/api/permissions' });
fastify.register(require('./routes/cash'), { prefix: '/api/cash' });
fastify.register(require('./routes/cash-mail'), { prefix: '/cash-mail' });
fastify.register(require('./routes/payment-mail'), { prefix: '/payment-mail' });
fastify.register(require('./routes/tender-mail'), { prefix: '/tender-mail' });
fastify.register(require('./routes/tender-files'), { prefix: '/tender-files' });
fastify.register(require('./routes/payment-invoices'), { prefix: '/api/payment-invoices' });
// D-369 (23.10.2026): сводный эндпоинт для мобильной страницы «Мои заявки».
// Считает те же данные, что десктопные /payment-invoices/my и /procurement,
// чтобы мобильная и десктопная картина не расходились.
fastify.register(require('./routes/my-requests'), { prefix: '/api/my-requests' });
fastify.register(require('./routes/doc-registry'), { prefix: '/api/doc-registry' });
// V500: контур истребования закрывающих документов (модалка + переписка).
fastify.register(require('./routes/closing-requests'), { prefix: '/api/closing-requests' });
// Stage W: новые модули кассового редизайна.
fastify.register(require('./routes/handovers'),         { prefix: '/api/handovers' });
fastify.register(require('./routes/director-payments'), { prefix: '/api/director-payments' });
fastify.register(require('./routes/tasks'), { prefix: '/api/tasks' });
fastify.register(require('./routes/permits'), { prefix: '/api/permits' });
// Attendance 3.0 (V537): согласия на биометрию и фотобанк. Без этой регистрации
// карточка сотрудника не могла отметить бумажное согласие — роуты существуют,
// но снаружи недоступны (404 на /api/attendance-admin/*).
fastify.register(require('./routes/attendance-admin'), { prefix: '/api/attendance-admin' });
// D-576-fix (16.12.2026): внешняя синхронизация с GitHub откатила локальный
// index.js и убрала две регистрации, которые ЕСТЬ на проде (роуты attendance.js
// и attendance-review.js существуют). Без них /api/attendance и /api/pm/attendance
// — 404. Возвращаем, иначе заливка source-файла уронит их.
fastify.register(require('./routes/attendance'), { prefix: '/api/attendance' });
fastify.register(require('./routes/attendance-review'), { prefix: '/api/pm/attendance' });
fastify.register(require('./routes/nd'), { prefix: '/api/nd' }); // электронные наряды-допуски (РП / справочник)
fastify.register(require('./routes/chat_groups'), { prefix: '/api/chat-groups' });
// Единый справочник контактов (V504): офис / рабочие / контрагенты для вкладки дока Хугинн.
fastify.register(require('./routes/contacts'), { prefix: '/api/contacts' });
fastify.register(require('./routes/meetings'), { prefix: '/api/meetings' });
fastify.register(require('./routes/protocols'), { prefix: '/api/protocols' }); // V488: реестр протоколов
fastify.register(require('./routes/thing'), { prefix: '/api/thing' }); // Тинг ВКС (V361)
fastify.register(require('./routes/payroll'), { prefix: '/api/payroll' });
fastify.register(require('./routes/permit_applications'), { prefix: '/api/permit-applications' });
fastify.register(require('./routes/mailbox'), { prefix: '/api/mailbox' });
fastify.register(require("./routes/my-mail"), { prefix: "/api/my-mail" });
fastify.register(require('./routes/inbox_applications_ai'), { prefix: '/api/inbox-applications' });
try {
  fastify.register(require('./routes/personal-kanban'), { prefix: '/api/personal-kanban' });
} catch (e) {
  fastify.log.warn('[PersonalKanban route] Init skipped: ' + e.message);
}
fastify.register(require('./routes/integrations'), { prefix: '/api/integrations' });
fastify.register(require('./routes/sites'), { prefix: '/api/sites' });
fastify.register(require('./routes/command-map'), { prefix: '/api/command-map' });
fastify.register(require('./routes/director-summary'), { prefix: '/api/director-summary' });
fastify.register(require('./routes/director-analytics'), { prefix: '/api/director-analytics' });
fastify.register(require('./routes/command-center-tv'), { prefix: '/api/command-center' });
fastify.register(require('./routes/daily-presence'), { prefix: '/api/daily-presence' });
// Учёт часов офиса по СКУД (часы, нормы, зачёт, привязка ФИО)
fastify.register(require('./routes/office-attendance'), { prefix: '/api/office-attendance' });
fastify.register(require('./routes/vacations'),      { prefix: '/api/vacations' });
fastify.register(require('./routes/vacation-decision'), { prefix: '/vacation-decision' });
fastify.register(require('./routes/tkp'),       { prefix: '/api/tkp' });
  fastify.register(require('./routes/tkp_quick'), { prefix: '/api/tkp-quick' });
  // Чат с Мимиром по одному тендеру (требование РП 15.11.2026).
  // ВАЖНО: файл называется mimir_chat_api.js. Раньше здесь стоял
  // './routes/mimir-chat' — после удаления дубля (a269b9ca) require падал
  // с MODULE_NOT_FOUND и приложение не стартовало вообще. Прод спасло только
  // то, что там был правильный путь.
  fastify.register(require('./routes/mimir_chat_api'), { prefix: '/api/mimir-chat' });
  // D-580 (WP7): личная память Мимира между чатами (/api/mimir/memory).
  fastify.register(require('./routes/mimir_memory_api'), { prefix: '/api/mimir/memory' });
  // D-580 (WP10): задания глубокого интернет-ресёрча (/api/mimir/research).
  fastify.register(require('./routes/mimir_research_api'), { prefix: '/api/mimir/research' });
  // Мимир Live — голосовой разговор с Олавом (GPT-Live + мозг на DeepSeek).
  // Отдельный префикс, потому что протокол другой: WebSocket и своя история.
  fastify.register(require('./routes/mimir_live'), { prefix: '/api/mimir-live' });
  fastify.register(require('./routes/work-norms'), { prefix: '/api/work-norms' });
fastify.register(require('./routes/pass_requests'), { prefix: '/api/pass-requests' });
fastify.register(require('./routes/procurement'), { prefix: '/api/procurement' });
fastify.register(require('./routes/suppliers'), { prefix: '/api' }); // справочники закупок 2.0: /suppliers /products /product-categories /price-records
fastify.register(require('./routes/wa-webhook'), { prefix: '/api' }); // Green API/MAX webhook + бот закупок (личка РП → заявка)
fastify.register(require('./routes/assembly'), { prefix: '/api/assembly' });
fastify.register(require('./routes/warehouse-locations'), { prefix: '/api/warehouse' }); // WMS: адресное хранение (ячейки) /warehouse/locations
fastify.register(require('./routes/stock'), { prefix: '/api/stock' }); // WMS: количественный учёт расходников + движения + quick-каталог
fastify.register(require('./routes/catalog-import'), { prefix: '/api/catalog-import' }); // импорт УПД/счёт/Excel → каталог/оборудование
fastify.register(require('./routes/warehouse-cart'), { prefix: '/api/warehouse-cart' }); // маркетплейс-корзина склада → авто-разбивка резерв+закупка
// Warehouse market — файл может ещё не быть в деплое (грязь worktree / отдельный коммит).
// Жёсткий require валит весь процесс; как personal-kanban — мягкий skip.
try {
  fastify.register(require('./routes/warehouse-market'), { prefix: '/api/warehouse/market' });
} catch (e) {
  fastify.log.warn('[WarehouseMarket] Init skipped: ' + e.message);
}
fastify.register(require('./routes/warehouse-map'), { prefix: '/api/warehouse-map' }); // WMS 3D карта / объекты / sync locations
fastify.register(require('./routes/warehouse-ops'), { prefix: '/api/warehouse-ops' }); // WMS сессии putaway/pick/unpick/inventory
fastify.register(require('./routes/tmc_requests'), { prefix: '/api/tmc-requests' });
fastify.register(require('./routes/sse'), { prefix: '/api/sse' });
fastify.register(require('./routes/push'), { prefix: '/api/push' });
fastify.register(require('./routes/webauthn'), { prefix: '/api/webauthn' });
fastify.register(require("./routes/training_applications"), { prefix: "/api/training-applications" });
fastify.register(require('./routes/travel'), { prefix: '/api/travel' });
fastify.register(require("./routes/site_inspections"), { prefix: "/api/site-inspections" });
fastify.register(require("./routes/telephony"), { prefix: "/api/telephony" });
fastify.register(require("./routes/telephony-pbx"), { prefix: "/api/telephony/pbx" });
fastify.register(require("./routes/voice-realtime"), { prefix: "/api/voice-realtime" });
fastify.register(require("./routes/approval"), { prefix: "/api/approval" });
fastify.register(require('./routes/stories'), { prefix: '/api/stories' });
fastify.register(require('./routes/worker_profiles'), { prefix: '/api/worker-profiles' });
fastify.register(require('./routes/worker-payments'), { prefix: '/api/worker-payments' });
fastify.register(require('./routes/payouts'),         { prefix: '/api/payouts' });
fastify.register(require('./routes/payout-cart'),     { prefix: '/api/payout-cart' });
fastify.register(require('./routes/payout-plan'),     { prefix: '/api/payout-plan' });
fastify.register(require('./routes/call-reports'),     { prefix: '/api/call-reports' });
fastify.register(require('./routes/office-academy'),   { prefix: '/api/office-academy' });
fastify.register(require('./routes/max-webhook'),      { prefix: '/api/max' });

// ── HR Module v2 (Сессия 1) ──
fastify.register(require('./routes/worker-readiness'),  { prefix: '/api/staff/readiness' });
fastify.register(require('./routes/planned-engagements'), { prefix: '/api/staff/planned-engagements' });
fastify.register(require('./routes/brigade-cart'), { prefix: '/api/staff/brigade-cart' });
fastify.register(require('./routes/mlsp-stays'), { prefix: '/api/staff/mlsp-stays' });
fastify.register(require('./routes/mlsp-passes'), { prefix: '/api/mlsp-passes' });
fastify.register(require('./routes/staff-requests-v2'), { prefix: '/api/staff-requests' });
fastify.register(require('./routes/global-timesheet'),  { prefix: '/api/timesheet' });
fastify.register(require('./routes/timesheet-v2'),      { prefix: '/api/timesheet/v2' });
fastify.register(require('./routes/site-crew'),         { prefix: '/api/site-crew' });
fastify.register(require('./routes/payroll-dashboard'), { prefix: '/api/payroll-dashboard' });
fastify.register(require('./routes/training'),          { prefix: '/api/training' });
fastify.register(require('./routes/telegram'),          { prefix: '/api/telegram' });

// ── Telephony Job Queue & Escalation ──
try {
  const TelephonyJobQueue = require('./services/job-queue');
  const EscalationChecker = require('./services/escalation-checker');
  const CallPipeline = require('./services/call-pipeline');
  const { createNotification } = require('./services/notify');

  const jobQueue = new TelephonyJobQueue(db, fastify.log);
  const escalationChecker = new EscalationChecker(db, createNotification, fastify.log);

  // Initialize pipeline and register handlers with queue
  let pipeline;
  try {
    const aiProvider = require('./services/ai-provider');
    pipeline = new CallPipeline(db, aiProvider, createNotification);
  } catch (e) {
    pipeline = new CallPipeline(db, null, createNotification);
  }
  pipeline.registerHandlers(jobQueue);
  pipeline.setEscalationChecker(escalationChecker);

  // Recording Fetcher — забирает recording_id через Mango Stats API
  const RecordingFetcher = require('./services/recording-fetcher');
  const recordingFetcher = new RecordingFetcher(db, fastify.log);
  recordingFetcher.setJobQueue(jobQueue);

  const TelephonyAiSweep = require('./services/telephony-ai-sweep');
  const telephonyAiSweep = new TelephonyAiSweep(db, jobQueue, fastify.log);

  // ЖИВОЙ ОПРОСНЫЙ ЛИСТ (22.11.2026). Пока разговор идёт, снимаем транскрипт
  // кусками и определяем услугу — чтобы модалка открылась на 40-й секунде,
  // а не после отбоя. Ограничен по числу срезов: каждый срез стоит денег.
  let liveQmWatcher = null;
  try {
    const { LiveQuestionnaireWatcher } = require('./services/live-questionnaire-watcher');
    // speechkit экспортирует КЛАСС и геттер. Нужен инстанс: у класса нет
    // transcribeFile на самом модуле.
    const speechkitMod = require('./services/speechkit');
    const speechkit = typeof speechkitMod.getSpeechKitService === 'function'
      ? speechkitMod.getSpeechKitService()
      : new speechkitMod();
    const aiProvider = require('./services/ai-provider');
    liveQmWatcher = new LiveQuestionnaireWatcher({
      db,
      speechkit,
      aiProvider,
      log: fastify.log,
      onDetected: (callId, code, fillId) => {
        fastify.log.info(`[LiveQm] звонок #${callId}: лист #${fillId} по услуге ${code}`);
      },
    });
  } catch (e) {
    fastify.log.warn('[LiveQm] не инициализирован: ' + e.message);
  }

  // КОНТРОЛЬ ОБЕЩАНИЙ (22.11.2026). Клиент обещал прислать ТЗ/запрос — через
  // 24 часа проверяем, пришло ли. Если нет — напоминание тому, кто говорил.
  let promisedCron = null;
  try {
    const { PromisedInboundCron } = require('./services/promised-inbound-cron');
    promisedCron = new PromisedInboundCron(db, fastify.log);
  } catch (e) {
    fastify.log.warn('[PromisedInbound] не инициализирован: ' + e.message);
  }
  fastify.decorate('promisedCron', promisedCron);

  // Make queue and escalation available to routes (единый pipeline — D-253d)
  fastify.decorate('telephonyQueue', jobQueue);
  fastify.decorate('escalationChecker', escalationChecker);
  fastify.decorate('telephonyPipeline', pipeline);
  fastify.decorate('telephonyAiSweep', telephonyAiSweep);

  // D-253e: на клоне / non-prod не гоняем платные API и Mango recording fetcher
  const telephonyWorkersEnabled = process.env.TELEPHONY_WORKERS === '1'
    || (process.env.NODE_ENV === 'production' && process.env.TELEPHONY_WORKERS !== '0');

  // Start workers after server is ready
  fastify.addHook('onReady', async () => {
    if (!telephonyWorkersEnabled) {
      fastify.log.info('[Telephony] Workers DISABLED (set TELEPHONY_WORKERS=1 to enable on clone)');
      return;
    }
    jobQueue.start();
    escalationChecker.start();
    recordingFetcher.start();
    telephonyAiSweep.start();
    // Живой опросный лист: раз в 10 с смотрит идущие звонки.
    if (liveQmWatcher && process.env.QM_LIVE_WATCHER !== '0') {
      liveQmWatcher.start();
    }
    // Контроль обещаний: раз в час проверяет «обещали прислать».
    if (promisedCron && process.env.PROMISED_CRON !== '0') {
      promisedCron.start();
    }
    fastify.log.info('[Telephony] Job queue, escalation, recording fetcher and AI sweep started');
  });

  fastify.addHook('onClose', async () => {
    jobQueue.stop();
    escalationChecker.stop();
    recordingFetcher.stop();
    telephonyAiSweep.stop();
    if (liveQmWatcher) liveQmWatcher.stop();
    if (promisedCron) promisedCron.stop();
  });
} catch (telErr) {
  fastify.log.warn('[Telephony] Job queue/escalation init skipped: ' + telErr.message);
}

// ── Тинг protocol worker (PG queue) ──
try {
  const { createThingWorker } = require('./services/thing-pipeline');
  const thingWorker = createThingWorker(db, fastify.log);
  const thingWorkersEnabled = process.env.THING_WORKERS === '1'
    || (process.env.NODE_ENV === 'production' && process.env.THING_WORKERS !== '0');
  fastify.decorate('thingWorker', thingWorker);
  fastify.addHook('onReady', async () => {
    if (!thingWorkersEnabled) {
      fastify.log.info('[Thing] Workers DISABLED (set THING_WORKERS=1 to enable)');
      return;
    }
    thingWorker.start();
    fastify.log.info('[Thing] Protocol job worker started');
    try {
      const { ensureSipDialIn } = require('./services/thing-sip');
      const sip = await ensureSipDialIn();
      fastify.log.info('[Thing] SIP dial-in ensure: ' + JSON.stringify(sip));
    } catch (e) {
      fastify.log.warn('[Thing] SIP ensure skipped: ' + e.message);
    }
  });
  fastify.addHook('onClose', async () => { thingWorker.stop(); });

  /* Фаза 1: sweeper — закрывает комнаты, которые «живут» без участников.
     Q02: без него instant-комнаты висели вечно (room_finished приходил только для Huginn). */
  const sweepEnabled = process.env.THING_SWEEPER !== '0';
  fastify.addHook('onReady', async () => {
    if (!sweepEnabled) {
      fastify.log.info('[Thing] Sweeper DISABLED (THING_SWEEPER=0)');
      return;
    }
    const lifecycle = require('./services/thing-lifecycle');
    const run = async () => {
      try {
        const r = await lifecycle.sweepStaleRooms(db, { staleMinutes: 20, log: fastify.log });
        if (r && r.closed && r.closed.length) {
          fastify.log.info({ closed: r.closed }, '[Thing] sweeper closed stale rooms');
        }
      } catch (e) {
        fastify.log.warn('[Thing] sweeper failed: ' + e.message);
      }
      try {
        const retainDays = parseInt(process.env.THING_RECORDING_RETAIN_DAYS || '90', 10);
        const rr = await lifecycle.sweepExpiredRecordings(db, { retainDays, log: fastify.log });
        if (rr && rr.deleted && rr.deleted.length) {
          fastify.log.info({ deleted: rr.deleted }, '[Thing] retention deleted recordings');
        }
      } catch (e) {
        fastify.log.warn('[Thing] retention sweeper failed: ' + e.message);
      }
    };
    const timer = setInterval(run, 5 * 60 * 1000);
    if (timer.unref) timer.unref();
    setTimeout(run, 30 * 1000).unref?.();
    fastify.decorate('thingSweeper', () => clearInterval(timer));
    fastify.log.info('[Thing] Stale-room sweeper started (5 min)');
  });
  fastify.addHook('onClose', async () => {
    if (fastify.thingSweeper) fastify.thingSweeper();
  });
} catch (thingErr) {
  fastify.log.warn('[Thing] Worker init skipped: ' + thingErr.message);
}

// ── PBX NOTIFY → SSE bridge ──
try {
  const { attachNotifyBridge } = require('./pbx/notify-bridge');
  const { sendToUser, broadcast } = require('./routes/sse');
  const bridge = attachNotifyBridge(db.pool || db);
  bridge.emitter.on('pbx_call_event', (payload) => {
    try {
      const event = payload && payload.event ? payload.event : 'pbx:event';
      const userId = payload && payload.user_id;
      const data = payload && payload.data != null ? payload.data : payload;
      if (userId) sendToUser(userId, event, data);
      else broadcast(event, data);
      if (event === 'call:incoming' && userId) {
        const { sendIncomingCallPush } = require('./services/notify');
        const who = (data && (data.client_name || data.from_number || data.from)) || 'Ответьте в приложении';
        sendIncomingCallPush(db, userId, { title: 'Входящий звонок', body: who, from: who }).catch(() => {});
      }
    } catch (e) {
      fastify.log.warn('[PBX→SSE] ' + e.message);
    }
  });
  bridge.emitter.on('pbx_recording_ready', async (payload) => {
    try {
      const userId = payload && payload.user_id;
      if (userId) sendToUser(userId, 'call:recording_ready', payload);
      else broadcast('call:recording_ready', payload);

      // Запись готова → запускаем транскрипцию и AI-анализ.
      // Звонки из браузера (PBX/from-internal) НЕ приходят через вебхук Mango,
      // поэтому paйплайн раньше не получал по ним работы: в журнале стояло
      // «Нет расшифровки» и «Резюме —» (жалоба 09.10.2026).
      const pbxUid = payload && (payload.pbx_uid || (payload.call_id || '').replace(/^pbx_/, ''));
      if (!pbxUid) return;
      const pipeline = fastify.telephonyPipeline;
      if (!pipeline || typeof pipeline.processCall !== 'function') return;
      const { rows } = await db.query(
        'SELECT id FROM call_history WHERE pbx_uid = $1 ORDER BY id DESC LIMIT 1',
        [String(pbxUid)]
      );
      if (!rows.length) return;
      const callId = rows[0].id;
      // Небольшая задержка: файл записи закрывается на стороне Asterisk.
      setTimeout(() => {
        pipeline.processCall(callId).catch((e) => {
          fastify.log.warn('[PBX→pipeline] ' + (e && e.message));
        });
      }, 800);
    } catch (e) {
      fastify.log.warn('[PBX→SSE recording] ' + e.message);
    }
  });
  fastify.addHook('onClose', async () => {
    if (bridge.stop) await bridge.stop();
  });
  fastify.log.info('[PBX] NOTIFY→SSE bridge attached');
} catch (pbxBridgeErr) {
  fastify.log.warn('[PBX] NOTIFY→SSE bridge skipped: ' + pbxBridgeErr.message);
}

// ── Tender OCR Worker (распаковка архивов + кэш documents.ocr_text) ──
try {
  const TenderOcrWorker = require('./services/tender-ocr-worker');
  const tenderOcr = new TenderOcrWorker(db, fastify.log);
  fastify.decorate('tenderOcr', tenderOcr);
  fastify.addHook('onReady', async () => {
    tenderOcr.start();
    fastify.log.info('[TenderOCR] Background worker started');
  });
  fastify.addHook('onClose', async () => {
    tenderOcr.stop();
  });
} catch (ocrErr) {
  fastify.log.warn('[TenderOCR] Init skipped: ' + ocrErr.message);
}

// ── Mimir Cron: Daily Digests ──
try {
  const mimirCron = require('./services/mimir-cron');
  fastify.addHook('onReady', async () => {
    mimirCron.start();
    fastify.log.info('[MimirCron] Daily digest cron started');
  });
  fastify.addHook('onClose', async () => {
    mimirCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[MimirCron] Init skipped: ' + cronErr.message);
}

// ── Academy Cron: daily fact + weekly lesson generation ──
// Гард IS_PROD_DB: локальный/клон-сервер с asgard_crm_dev НЕ должен жечь
// RouterAI (инцидент 25.10.2026: прод + локальный :3000 рисовали параллельно
// одним ключом → ~1000 ₽/вс). Плюс явный выключатель ACADEMY_CRON_DISABLED=1.
if (process.env.ACADEMY_CRON_DISABLED === '1') {
  fastify.log.warn('[AcademyCron] Skipped — ACADEMY_CRON_DISABLED=1');
} else if ((process.env.DB_NAME || 'asgard_crm') !== 'asgard_crm' && process.env.NODE_ENV !== 'test') {
  fastify.log.warn(`[AcademyCron] Skipped — non-prod DB (${process.env.DB_NAME})`);
} else {
  try {
    const academyCron = require('./services/academy-cron');
    fastify.addHook('onReady', async () => {
      academyCron.init();
      fastify.log.info('[AcademyCron] Academy cron started (daily fact + weekly lesson)');
    });
  } catch (cronErr) {
    fastify.log.warn('[AcademyCron] Init skipped: ' + cronErr.message);
  }
}

// ── V500: контур истребования закрывающих — только напоминания ──────────
// Заказчик 17.11.2026: «стоп, автоматом ничего не отправляем». Планировщик
// помечает просроченные запросы и ставит задачи, но писем НЕ создаёт.
if (process.env.CLOSING_CRON !== '0' && process.env.NODE_ENV !== 'test') {
  try {
    const closingCron = require('./services/closing-cron');
    fastify.addHook('onReady', async () => {
      closingCron.start(db, { log: fastify.log });
    });
  } catch (cronErr) {
    fastify.log.warn('[ClosingCron] Init skipped: ' + cronErr.message);
  }
}

// ── V512: напоминание инициатору «у счёта не указан объект» ─────────────
// Заказчик 22.11.2026: «крон чтобы сообщения приходили всем, если работа не
// указана в течение 72х часов; по старым не отправляй — только по новым;
// смс инициатору и в копию оф-менеджера; именно на почту».
// Окно 72–96 ч: счёт, висевший без объекта до включения, в первый прогон
// не попадёт (иначе улетели бы письма по всем старым долгам).
if (process.env.NO_OBJECT_CRON !== '0' && process.env.NODE_ENV !== 'test') {
  try {
    const noObjectCron = require('./services/no-object-reminder-cron');
    fastify.addHook('onReady', async () => {
      noObjectCron.start(db, { log: fastify.log });
    });
  } catch (cronErr) {
    fastify.log.warn('[NoObjectCron] Init skipped: ' + cronErr.message);
  }
}

// ── Market AI cards cron (photos / descriptions / category_retry) ──
if (process.env.MARKET_AI_CRON_DISABLED === '1') {
  fastify.log.warn('[MarketAiCron] Skipped — MARKET_AI_CRON_DISABLED=1');
} else {
  try {
    const marketAiCron = require('./services/market-ai-cron');
    fastify.addHook('onReady', async () => {
      marketAiCron.init();
      fastify.log.info('[MarketAiCron] Market card AI cron started (~7 min)');
    });
    fastify.addHook('onClose', async () => {
      marketAiCron.stop();
    });
  } catch (cronErr) {
    fastify.log.warn('[MarketAiCron] Init skipped: ' + cronErr.message);
  }
}

// ── Client Card Queue Cron: очередь карточек клиентов (14.11.2026) ──
// Один прогон в час внутри 09:00–18:00 МСК, пн-пт. Считает ВСЕ звонки без
// карточек разом и шлёт одно сводное уведомление на человека в день.
// Карточку заполняет тот, кто последним говорил с клиентом: при переводе —
// получатель перевода, иначе ответивший.
try {
  const { ClientCardQueueCron } = require('./services/client-card-queue-cron');
  const clientCardCron = new ClientCardQueueCron({ db: fastify.db, log: fastify.log });
  fastify.addHook('onReady', async () => {
    clientCardCron.start();
  });
  fastify.addHook('onClose', async () => {
    clientCardCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[ClientCardCron] Init skipped: ' + cronErr.message);
}

// ── Per-Diem Cron: daily check unpaid per-diem ──
try {
  const perDiemCron = require('./services/per-diem-cron');
  fastify.addHook('onReady', async () => {
    perDiemCron.start(fastify.db, fastify.log);
    fastify.log.info('[PerDiemCron] Daily per-diem check started (09:30 MSK)');
  });
  fastify.addHook('onClose', async () => {
    perDiemCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[PerDiemCron] Init skipped: ' + cronErr.message);
}

// ── Payout Reminder Cron: напоминания о неподтверждённых выплатах ──
try {
  const payoutCron = require('./services/payout-confirmation-cron');
  fastify.addHook('onReady', async () => {
    payoutCron.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    payoutCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[PayoutReminderCron] Init skipped: ' + cronErr.message);
}

// ── Achievements Cron: daily check ──
try {
  const achievementsCron = require('./services/achievements-cron');
  achievementsCron.init(fastify);
} catch (cronErr) {
  fastify.log.warn('[AchievementsCron] Init skipped: ' + cronErr.message);
}

// ── Birthday Push Cron: daily 09:00 MSK — поздравляем именинников и всю команду ──
try {
  const birthdayCron = require('./services/birthday-push-cron');
  fastify.addHook('onReady', async () => { birthdayCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { birthdayCron.stop(); });
} catch (cronErr) {
  fastify.log.warn('[BirthdayCron] Init skipped: ' + cronErr.message);
}

// ── Cash Limit Cron: daily 10:00 MSK — алерт BUH/DIR если остаток PM > лимита ──
try {
  const cashLimitCron = require('./services/cash-limit-cron');
  fastify.addHook('onReady', async () => { cashLimitCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { cashLimitCron.stop(); });

  // D-560 (заказчик 01.12.2026): «когда срок оплаты прошёл, а счёт не оплачен —
  // бух и главбух на почту и пуш: мол такие-то счета просрочены». Один дайджест
  // в день (09:40 МСК), дедуп по `dedup_key`, письмо через служебный транспорт CRM.
  const overdueCron = require('./services/overdue-invoices-cron');
  fastify.addHook('onReady', async () => { overdueCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { overdueCron.stop(); });

  // D-575 (заказчик 16.12.2026): персональные напоминания ИНИЦИАТОРУ счёта о
  // сроке оплаты. «Срок 17.12, директор не согласовал → 17.12 в 17:00 письмо
  // Вите; согласовал, но бухгалтерия не оплатила к 17:00 → повторное письмо».
  // Включается лично галочкой на странице «Согласование счетов» / «Оплаты».
  const paymentDueReminder = require('./services/payment-due-reminder-cron');
  fastify.addHook('onReady', async () => { paymentDueReminder.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { paymentDueReminder.stop(); });
} catch (cronErr) {
  fastify.log.warn('[CashLimitCron] Init skipped: ' + cronErr.message);
}

// ── Reminder Cron: каждый час — напоминания по тендерам/работам/счетам (D-44) ──
// Гард IS_PROD_DB как у tasks-deadlines-cron: на тест-БД шлёт реальные уведомления юзерам клона.
if ((process.env.DB_NAME || 'asgard_crm') !== 'asgard_crm' && process.env.NODE_ENV !== 'test') {
  fastify.log.warn(`[ReminderCron] Skipped — non-prod DB (${process.env.DB_NAME})`);
} else {
  try {
    const reminderCron = require('./services/reminder-cron');
    fastify.addHook('onReady', async () => { reminderCron.start(fastify.db, fastify.log); });
    fastify.addHook('onClose', async () => { reminderCron.stop(); });
  } catch (cronErr) {
    fastify.log.warn('[ReminderCron] Init skipped: ' + cronErr.message);
  }
}

// ── D-317: Approval Escalation — каждые 15 мин, напоминания директору ──
// «сразу при отправке → 12ч → 24ч → каждые 24ч», тихое окно 07:00–22:00 МСК.
// Гард как у reminder-cron: на тест-БД не шлём реальные уведомления.
if ((process.env.DB_NAME || 'asgard_crm') !== 'asgard_crm' && process.env.NODE_ENV !== 'test') {
  fastify.log.warn(`[ApprovalEscalation] Skipped — non-prod DB (${process.env.DB_NAME})`);
} else {
  try {
    const approvalEscalation = require('./services/approval-escalation');
    fastify.addHook('onReady', async () => { approvalEscalation.start(fastify.db, fastify.log); });
    fastify.addHook('onClose', async () => { approvalEscalation.stop(); });
  } catch (cronErr) {
    fastify.log.warn('[ApprovalEscalation] Init skipped: ' + cronErr.message);
  }
}

// ── Personal Kanban Reminders Cron: every minute — пуш напоминаний по картам ──
try {
  const personalKanbanRemindersCron = require('./services/personal-kanban-reminders-cron');
  fastify.addHook('onReady', async () => { personalKanbanRemindersCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { personalKanbanRemindersCron.stop(); });
} catch (cronErr) {
  fastify.log.warn('[PersonalKanbanRemindersCron] Init skipped: ' + cronErr.message);
}

// ── Calendar / Meetings reminders — every minute ──
try {
  const calendarRemindersCron = require('./services/calendar-reminders-cron');
  fastify.addHook('onReady', async () => { calendarRemindersCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { calendarRemindersCron.stop(); });
} catch (cronErr) {
  fastify.log.warn('[CalendarRemindersCron] Init skipped: ' + cronErr.message);
}

// ── Tasks Deadlines Cron: каждые 10 мин — 1h/24h warnings + overdue marking ──
// ⚠️ НЕ запускается на тест-/staging (иначе шлёт реальные push/Telegram юзерам в клоне).
// Inline-проверка (не зависит от _IS_PROD_RUNTIME ниже по файлу — он определён позже):
if ((process.env.DB_NAME || 'asgard_crm') !== 'asgard_crm' || process.env.NODE_ENV !== 'production') {
  fastify.log.warn(`[TasksDeadlinesCron] Skipped — non-prod runtime (DB_NAME=${process.env.DB_NAME}, NODE_ENV=${process.env.NODE_ENV})`);
} else {
  try {
    const tasksDeadlinesCron = require('./services/tasks-deadlines-cron');
    fastify.addHook('onReady', async () => { tasksDeadlinesCron.start(fastify.db, fastify.log); });
    fastify.addHook('onClose', async () => { tasksDeadlinesCron.stop(); });
  } catch (cronErr) {
    fastify.log.warn('[TasksDeadlinesCron] Init skipped: ' + cronErr.message);
  }
}

// ── Мимир: свежесть схемы при старте (этап 0п, 23.11.2026) ──────────────
// Сверяет реестр инструментов со схемой и пишет в лог таблицы без
// инструмента. Раньше функция была написана, но её никто не звал —
// предупреждение не попадало в лог никогда.
try {
  const mimirRegistry = require('./services/mimir-tools-registry');
  const mimirSchema = require('./services/mimir-schema');
  fastify.addHook('onReady', async () => {
    try {
      const fresh = await mimirRegistry.checkFreshness(fastify.db, fastify.log);
      if (fresh && fresh.missingTables && fresh.missingTables.length) {
        fastify.log.warn('[mimir] таблиц без инструмента: ' + fresh.missingTables.length
          + ' (' + fresh.missingTables.slice(0, 10).join(', ')
          + (fresh.missingTables.length > 10 ? ' и ещё ' + (fresh.missingTables.length - 10) : '')
          + ')');
      }
      await mimirSchema.snapshotSchema(fastify.db);
    } catch (e) {
      fastify.log.warn('[mimir] schema freshness skipped: ' + e.message);
    }
  });
} catch (e) {
  fastify.log.warn('[mimir] registry init skipped: ' + e.message);
}

// ── KPI Snapshot Cron: 00:30 MSK — суточный срез метрик для трендов Big Screen ──
try {
  const kpiSnapshotCron = require('./services/kpi-snapshot-cron');
  fastify.addHook('onReady', async () => { kpiSnapshotCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { kpiSnapshotCron.stop(); });
} catch (cronErr) {
  fastify.log.warn('[KpiSnapshotCron] Init skipped: ' + cronErr.message);
}

// ── PM Analysis Rating Cron: 03:00 MSK — суточный рейтинг эффективности анализа РП ──
try {
  const pmAnalysisRatingCron = require('./services/pm-analysis-rating-cron');
  fastify.addHook('onReady', async () => { pmAnalysisRatingCron.start(fastify.db, fastify.log); });
  fastify.addHook('onClose', async () => { pmAnalysisRatingCron.stop(); });
} catch (cronErr) {
  fastify.log.warn('[PmAnalysisRatingCron] Init skipped: ' + cronErr.message);
}

// ── PM Weekly Digest + Stale Analysis reminders (prod only) ──
try {
  const isProdDb = process.env.DB_NAME === 'asgard_crm' && process.env.NODE_ENV === 'production';
  if (isProdDb) {
    const pmWeekly = require('./services/pm-analysis-weekly-cron');
    const pmStale = require('./services/pm-analysis-stale-cron');
    const permitsWeekly = require('./services/permits-weekly-cron');
    fastify.addHook('onReady', async () => {
      pmWeekly.start(fastify.db, fastify.log);
      pmStale.start(fastify.db, fastify.log);
      permitsWeekly.start(fastify.db, fastify.log);
    });
    fastify.addHook('onClose', async () => {
      pmWeekly.stop();
      pmStale.stop();
      permitsWeekly.stop();
    });
  } else {
    fastify.log.info(
      `[PmDigest] Skipped — non-prod runtime (DB_NAME=${process.env.DB_NAME}, NODE_ENV=${process.env.NODE_ENV})`
    );
  }
} catch (cronErr) {
  fastify.log.warn('[PmWeeklyDigest] Init skipped: ' + cronErr.message);
}

// ── Mimir Letter Reminders Cron: напоминания по письмам заказчику (Сессия 5) ──
try {
  const mimirLetterReminders = require('./services/mimir-letter-reminders-cron');
  fastify.addHook('onReady', async () => {
    mimirLetterReminders.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    mimirLetterReminders.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[MimirLetterReminders] Init skipped: ' + cronErr.message);
}

// ── Vacation Reminders Cron: письмо директору за 15 дней, 3 напоминания, автоснятие ──
try {
  const vacationReminders = require('./services/vacation-reminders-cron');
  fastify.addHook('onReady', async () => {
    vacationReminders.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    vacationReminders.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[VacationReminders] Init skipped: ' + cronErr.message);
}

// ── Conductor Run Sweeper: startup orphan-cleanup + hourly stale-run sweep ──
try {
  const conductorSweeper = require('./services/mimir-conductor/run-sweeper');
  fastify.addHook('onReady', async () => {
    conductorSweeper.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    conductorSweeper.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[ConductorSweeper] Init skipped: ' + cronErr.message);
}

// ── Mimir chat run sweeper: разбор зависших прогонов чата (F-5, 18.11.2026) ──
// Миграция V501 создала `mimir_chat_runs`, но обращений к таблице не было.
// Теперь `/message` пишет туда шаг и ожидание подтверждения, а на старте
// сервиса этот sweeper помечает прогоны, чей процесс умер, статусом
// `interrupted`. Без него такие записи навсегда остались бы `running`:
// мониторинг не отличил бы «разбор идёт» от «сервер упал час назад».
try {
  const mimirChatApi = require('./routes/mimir_chat_api');
  fastify.addHook('onReady', async () => {
    if (typeof mimirChatApi.resumeStaleRuns !== 'function') return;
    await mimirChatApi.resumeStaleRuns(fastify.db, fastify.log);
    // ── Периодический sweeper (16.12.2026) ──────────────────────────────
    // Раньше проверка была ТОЛЬКО на старте: прогон, умерший от рестарта
    // через 30 секунд после запуска (деплой 17:15:09, беседа 1278), висел
    // `running` до следующего рестарта — беседа показывала «Мимир отвечает»
    // без ответа, а новый чат не создавался. Теперь раз в 2 минуты снимаем
    // прогоны с мёртвым pid.
    if (typeof mimirChatApi.sweepStaleRuns === 'function') {
      const timer = setInterval(() => {
        mimirChatApi.sweepStaleRuns(fastify.db, fastify.log).catch(() => {});
      }, 2 * 60 * 1000);
      if (timer.unref) timer.unref();
      fastify.addHook('onClose', async () => { clearInterval(timer); });
    }
  });
} catch (cronErr) {
  fastify.log.warn('[MimirChatRuns] Init skipped: ' + cronErr.message);
}

// ── Shift Autocomplete: every 30 min ──
try {
  const shiftAutocomplete = require('./services/shift-autocomplete');
  fastify.addHook('onReady', async () => {
    shiftAutocomplete.start(fastify.log);
  });
  fastify.addHook('onClose', async () => {
    shiftAutocomplete.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[ShiftAutocomplete] Init skipped: ' + cronErr.message);
}

// ── Tournament Cron: weekly bracket ──
try {
  const tournamentCron = require('./services/tournament-cron');
  fastify.addHook('onReady', async () => {
    tournamentCron.start(fastify.log);
  });
  fastify.addHook('onClose', async () => {
    tournamentCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[TournamentCron] Init skipped: ' + cronErr.message);
}

// ── Учёт времени СРМ: сброс минут активности в БД (раз в 30 сек) ──
try {
  const crmActivity = require('./services/crm-activity');
  fastify.addHook('onReady', async () => {
    crmActivity.start(fastify.db);
    fastify.log.info('[CrmActivity] Минутный учёт активности СРМ запущен');
  });
  fastify.addHook('onClose', async () => {
    await crmActivity.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[CrmActivity] Init skipped: ' + cronErr.message);
}

// ── Страховочный разбор писем СКУД (если хук imap.js пропустил письмо) ──
try {
  const skudMailCron = require('./services/skud-mail-cron');
  fastify.addHook('onReady', async () => {
    skudMailCron.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    skudMailCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[SkudMailCron] Init skipped: ' + cronErr.message);
}

// ── Log Monitor Cron: каждые 3 часа проверяем ошибки и уведомляем ADMIN ──
try {
  const logMonitorCron = require('./services/log-monitor-cron');
  fastify.addHook('onReady', async () => {
    logMonitorCron.start(db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    logMonitorCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[LogMonitor] Init skipped: ' + cronErr.message);
}

// ── Office Academy Cron: генерация уроков 1-го числа ──
try {
  const officeAcademyCron = require('./services/office-academy-cron');
  fastify.addHook('onReady', async () => {
    officeAcademyCron.start();
    fastify.log.info('[OfficAcademyCron] Monthly lesson generation + weekly lag reminder cron started');
  });
  fastify.addHook('onClose', async () => {
    officeAcademyCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[OfficAcademyCron] Init skipped: ' + cronErr.message);
}

// ── Readiness Cron: monthly reminder + auto-archive + departure handler ──
try {
  const readinessCron = require('./services/readiness-cron');
  fastify.addHook('onReady', async () => {
    readinessCron.start(fastify.db, fastify.log);
    fastify.log.info('[ReadinessCron] Readiness cron started (monthly + daily)');
  });
  fastify.addHook('onClose', async () => {
    readinessCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[ReadinessCron] Init skipped: ' + cronErr.message);
}

// ── Crew inactivity: warn-only ≥25d email to PM (автоснятие по простою выкл.) ──
try {
  const crewInactivityCron = require('./services/crew-inactivity-cron');
  fastify.addHook('onReady', async () => {
    crewInactivityCron.start(fastify.db, fastify.log);
    fastify.log.info('[CrewInactivity] Cron started (warn-only 25d MSK 08:00, no auto-depart)');
  });
  fastify.addHook('onClose', async () => {
    crewInactivityCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[CrewInactivity] Init skipped: ' + cronErr.message);
}

// ── Crew travel-depart: to_site+from_site, cool 2d → departure_date = дата отъезда ──
try {
  const crewTravelDepartCron = require('./services/crew-travel-depart-cron');
  fastify.addHook('onReady', async () => {
    crewTravelDepartCron.start(fastify.db, fastify.log);
    fastify.log.info('[CrewTravelDepart] Cron started (to_site+from_site cool 2d MSK 08:10)');
  });
  fastify.addHook('onClose', async () => {
    crewTravelDepartCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[CrewTravelDepart] Init skipped: ' + cronErr.message);
}

// ── MLSP stay: reconcile + notify 14/7 days before planned depart (08:05 MSK) ──
try {
  const mlspStayCron = require('./services/mlsp-stay-cron');
  fastify.addHook('onReady', async () => {
    mlspStayCron.start(fastify.db, fastify.log);
    fastify.log.info('[MlspStay] Cron started (reconcile + notify 14/7 MSK 08:05; auto closes assignment)');
  });
  fastify.addHook('onClose', async () => {
    mlspStayCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[MlspStay] Init skipped: ' + cronErr.message);
}

// ── Planned engagements: auto-clear arrived / expired / stale undated ──
try {
  const plannedEngagementCron = require('./services/planned-engagement-cron');
  fastify.addHook('onReady', async () => {
    plannedEngagementCron.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    plannedEngagementCron.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[PlannedEngagementCron] Init skipped: ' + cronErr.message);
}

// ── Embeddings Watch Cron: probe AI-провайдера на доступность embedding-моделей ──
// При первом успехе → notification + Telegram директорам. Цикл 5 часов MSK.
try {
  const embeddingsWatch = require('./services/embeddings-watch-cron');
  fastify.addHook('onReady', async () => {
    embeddingsWatch.start(fastify.db, fastify.log);
    fastify.log.info('[EmbeddingsWatch] Started — probe every 5h MSK');
  });
  fastify.addHook('onClose', async () => {
    embeddingsWatch.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[EmbeddingsWatch] Init skipped: ' + cronErr.message);
}

// ── LLM Balance Watch: сторож казны роутера ИИ ──────────────────────────────
// 03.12.2026 разбор Дениса оборвался на середине из-за нулевого баланса, и
// узнали об этом из переписки. Отдельного эндпоинта баланса у провайдера нет
// (проверены /user/balance, /balance, /user/credits, /me — 404), поэтому
// проверяем дешёвым вызовом модели (max_tokens: 1) каждые 2 часа и пишем
// уведомление директорам/админам один раз на переход «пусто».
try {
  const llmBalanceWatch = require('./services/llm-balance-watch-cron');
  fastify.addHook('onReady', async () => {
    llmBalanceWatch.start(fastify.db, fastify.log);
  });
  fastify.addHook('onClose', async () => {
    llmBalanceWatch.stop();
  });
} catch (cronErr) {
  fastify.log.warn('[llm-balance] Init skipped: ' + cronErr.message);
}

// ── TenderGuru sync (registry supplement) ──
try {
  const { startTenderGuruCron } = require('./services/tenderguru-cron');
  fastify.addHook('onReady', async () => {
    startTenderGuruCron(fastify.db, fastify.log);
    fastify.log.info('[TenderGuruCron] Daily sync scheduled (03:00)');
  });
} catch (cronErr) {
  fastify.log.warn('[TenderGuruCron] Init skipped: ' + cronErr.message);
}

// ── Call Report Scheduler ──
// ⚠️ ВАЖНО: НЕ запускается на тест-/staging! Иначе клон будет слать реальные
// email-отчёты директорам (инцидент 2026-06-15; повтор 2026-08-01: staging без
// гейта дублировал daily+monthly). Боевой runtime = DB_NAME + NODE_ENV.
const _IS_PROD_RUNTIME =
  (process.env.DB_NAME || 'asgard_crm') === 'asgard_crm' &&
  process.env.NODE_ENV === 'production';
if (!_IS_PROD_RUNTIME) {
  fastify.log.warn(
    `[ReportScheduler] Skipped — non-prod runtime (DB_NAME=${process.env.DB_NAME}, NODE_ENV=${process.env.NODE_ENV}). Тест/staging не шлёт реальные отчёты.`
  );
} else {
  try {
    const ReportScheduler = require('./services/report-scheduler');
    const { createNotification } = require('./services/notify');
    let aiProv = null;
    try { aiProv = require('./services/ai-provider'); } catch (_) {}
    const reportScheduler = new ReportScheduler(db, aiProv, createNotification, fastify.log);
    fastify.addHook('onReady', async () => {
      await reportScheduler.start();
      fastify.log.info('[ReportScheduler] Call report scheduler started');
    });
    fastify.addHook('onClose', async () => {
      reportScheduler.stop();
    });
  } catch (schedErr) {
    fastify.log.warn('[ReportScheduler] Init skipped: ' + schedErr.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Additional API aliases for missing dedicated endpoints
// ─────────────────────────────────────────────────────────────────────────────
fastify.get('/api/employees', { preHandler: [fastify.authenticate] }, async (request) => {
  const limit = Math.min(Math.max(parseInt(request.query.limit, 10) || 500, 1), 2000);
  const { rows } = await db.query(`
    SELECT * FROM employees
    WHERE COALESCE(is_active, true) = true
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE '%тест%'
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE '%test%'
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE '%dummy%'
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE 'cash-stmt%'
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE '%update users%'
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE '%union select%'
      AND lower(COALESCE(fio, full_name, '')) NOT LIKE '%to should not write%'
    ORDER BY fio ASC NULLS LAST, id ASC
    LIMIT $1
  `, [limit]);
  return { employees: rows };
});
fastify.get('/api/chats', { preHandler: [fastify.authenticate] }, async (request) => {
  const userId = request.user.id;
  const { rows } = await db.query(`
    SELECT c.*, cm.last_read_at FROM chats c
    LEFT JOIN chat_group_members cm ON cm.chat_id = c.id AND cm.user_id = $1
    ORDER BY c.updated_at DESC NULLS LAST LIMIT 50
  `, [userId]);
  return { chats: rows };
});
fastify.get('/api/correspondence', { preHandler: [fastify.authenticate] }, async (request) => {
  const { rows } = await db.query('SELECT * FROM correspondence ORDER BY id DESC LIMIT 100');
  return { correspondence: rows };
});

// ─────────────────────────────────────────────────────────────────────────────
// Version endpoint — клиент опрашивает каждые 60с и сравнивает с
// window.ASGARD_SHELL_VERSION. Если не совпало — мягкий тост + auto-reload.
// Источник правды — public/sw.js (бампается pre-commit-хуком).
// ─────────────────────────────────────────────────────────────────────────────
let _cachedShellVersion = null;
let _cachedShellVersionTs = 0;
function getShellVersion() {
  // Кешируем на 30 сек, чтобы не читать диск на каждый запрос
  const now = Date.now();
  if (_cachedShellVersion && (now - _cachedShellVersionTs) < 30000) {
    return _cachedShellVersion;
  }
  try {
    const swPath = path.join(__dirname, '../public/sw.js');
    const sw = fs.readFileSync(swPath, 'utf8');
    const m = sw.match(/SHELL_VERSION\s*=\s*['"]([^'"]+)['"]/);
    if (m) {
      _cachedShellVersion = m[1];
      _cachedShellVersionTs = now;
      return m[1];
    }
  } catch (_) { /* fall through */ }
  return require('../package.json').version || 'unknown';
}

fastify.get('/api/version', async (request, reply) => {
  reply
    .header('Cache-Control', 'no-cache, must-revalidate')
    .header('Pragma', 'no-cache');
  return { version: getShellVersion(), ts: Date.now() };
});

// ─────────────────────────────────────────────────────────────────────────────
// Health Check
// ─────────────────────────────────────────────────────────────────────────────
fastify.get('/api/health', async (request, reply) => {
  // D-580 (WP1-1.3): активные чаты и draining — чтобы деплой ждал завершения
  // ходов Мимира (`tools/asgard_drain.py`), а не рвал SSE на середине L3.
  let activeChatRuns = 0;
  let draining = false;
  try {
    const chatApi = require('./routes/mimir_chat_api');
    if (typeof chatApi.activeChatRunCount === 'function') activeChatRuns = chatApi.activeChatRunCount();
    if (typeof chatApi.isDraining === 'function') draining = chatApi.isDraining();
  } catch (_) { /* роут не загружен — 0 */ }
  try {
    await db.query('SELECT 1');
    return { 
      status: 'ok', 
      timestamp: new Date().toISOString(),
      version: require('../package.json').version,
      database: 'connected',
      active_chat_runs: activeChatRuns,
      draining
    };
  } catch (err) {
    reply.code(500).send({ 
      status: 'error', 
      timestamp: new Date().toISOString(),
      database: 'disconnected',
      active_chat_runs: activeChatRuns,
      draining,
      error: err.message 
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// SPA Fallback (for frontend routing)
// ─────────────────────────────────────────────────────────────────────────────
fastify.setNotFoundHandler((request, reply) => {
  if (request.url.startsWith('/api/')) {
    reply.code(404).send({ error: 'Not Found', message: 'Endpoint не найден' });
    return;
  }

  // SECURITY: Block path traversal and sensitive file access
  let decodedUrl;
  try { decodedUrl = decodeURIComponent(request.url).replace(/\\/g, '/'); }
  catch { return reply.code(400).send('Bad Request'); }
  if (decodedUrl.includes('..') ||
      decodedUrl.includes('/node_modules') ||
      /\/\.env/i.test(decodedUrl) ||
      /\/\.[a-z]/i.test(decodedUrl) ||
      /\/package\.json/i.test(decodedUrl) ||
      /\/src\//i.test(decodedUrl) ||
      /\/migrations\//i.test(decodedUrl) ||
      /\/tests\//i.test(decodedUrl)) {
    reply.code(403).send({ error: 'Forbidden', message: 'Доступ запрещён' });
    return;
  }

  // C-20: НЕ-SPA пути с расширениями файлов должны возвращать 404, не SPA fallback.
  // Без этого после ребилда browser с устаревшим chunk-hash получает index.html
  // с Content-Type text/html → MIME error «Unexpected token <» при попытке исполнить как JS.
  // Касается /v2/assets/*, /assets/*, /m/assets/* и любых *.js/*.css/*.png/*.map/etc.
  const cleanUrl = request.url.split('?')[0];
  if (/\.(js|mjs|css|map|png|jpg|jpeg|gif|svg|webp|ico|woff2?|ttf|otf|eot|json|txt|wasm|mp3|mp4|webm|ogg|wav|apk)$/i.test(cleanUrl)) {
    reply.code(404).send({ error: 'Not Found', message: 'Asset не найден' });
    return;
  }

  // /office и /office/* — алиас на мобильную React-CRM в /m/.
  // До этого SPA fallback отдавал десктоп index.html, у которого все CSS-ссылки
  // относительные (assets/css/*), и под базой /office/ они разворачивались в
  // /office/assets/css/* → 404 → JSON-ошибка с MIME application/json → браузер
  // отвергал все стили → белый экран на мобильном.
  if (cleanUrl === '/office' || cleanUrl.startsWith('/office/')) {
    const rest = cleanUrl === '/office' ? '/' : cleanUrl.slice('/office'.length);
    reply.code(302).header('Location', '/m' + rest).send();
    return;
  }

  // React mobile app SPA fallback (/m/* routes)
  if (cleanUrl.startsWith('/m/') && reactMobileHtml) {
    reply.type('text/html')
      .header('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0')
      .header('Pragma', 'no-cache')
      .header('Expires', '0')
      .send(reactMobileHtml);
    return;
  }

  // Serve index.html for SPA routing (UA-aware)
  sendIndexHtml(request, reply);
});

// ─────────────────────────────────────────────────────────────────────────────
// Error Handler
// ─────────────────────────────────────────────────────────────────────────────
fastify.setErrorHandler((error, request, reply) => {
  // Статус считаем ЧЕРЕЗ словарь humanError, а не по одному error.statusCode:
  // ошибки Postgres приходят без statusCode (только `code`, напр. 42P01 —
  // нет таблицы), из-за чего класс «раздел недоступен» уходил как 500, хотя
  // словарь для него уже знает 503. Один и тот же сбой отдавался разными
  // кодами на разных ручках — клиент не мог отличить «сломалось» от «не готово».
  const { humanError } = require('./lib/human-error');
  const human = humanError(error);
  const statusCode = error.statusCode || (human && human.statusCode) || 500;

  if (statusCode < 500) {
    fastify.log.warn(
      { err: { message: error.message, code: error.code }, url: request.url, method: request.method },
      error.message
    );
  } else {
    fastify.log.error(error);
  }

  // JSON-парсер Fastify отдаёт технический текст («Expected property name…») —
  // пользователю он непонятен. Переводим на человеческий (правило продукта).
  if (error.code === 'FST_ERR_CTP_INVALID_JSON_BODY' || /JSON at position|Unexpected token|Expected property/i.test(String(error.message))) {
    error.message = 'Запрос передан в неверном формате.';
  }
  let message = statusCode === 500 ? 'Внутренняя ошибка сервера' : error.message;
  let hint = null;
  let code = null;
  {
    // Правило продукта: любая ошибка говорит пользователю ЧТО случилось и ЧТО
    // делать. Для 5xx — нейтральный безопасный текст + подсказка; для 4xx —
    // текст ошибки + универсальная подсказка (если ручка не дала свою).
    const h = human;
    // Если Fastify-валидация рун уже дала точное сообщение — оставляем его.
    const runesMsg = /рун/.test(String(message));
    if (!runesMsg) message = h.message;
    hint = h.hint;
    code = h.error;
    // Для 4xx с осмысленным сообщением от ручки — приоритет у него.
    if (statusCode < 500 && error.message && !/Ошибка сервера|Внутренняя ошибка/.test(error.message)) {
      message = error.message;
    }
  }
  if (error.code === 'FST_ERR_CTP_INVALID_CONTENT_LENGTH') {
    fastify.log.warn(
      {
        err: { message: error.message, code: error.code },
        url: request.url,
        method: request.method,
        contentLength: request.headers['content-length'],
        contentType: request.headers['content-type'],
      },
      'multipart_length_mismatch'
    );
    return reply.code(400).send({
      error: 'multipart_length_mismatch',
      message: 'Размер файла не совпал при передаче. Повторите загрузку или выберите файл меньшего размера.',
      statusCode: 400,
      code: error.code,
    });
  }
  if (error.code === 'FST_ERR_VALIDATION' && Array.isArray(error.validation)) {
    const v = error.validation[0];
    if (v?.instancePath === '/runes_amount') {
      if (v.keyword === 'maximum') message = 'Максимум 1000 рун за одну переплавку';
      else if (v.keyword === 'minimum') message = 'Минимум 15 рун за переплавку';
      else if (v.keyword === 'type') message = 'Укажите целое число рун';
    }
  }

  reply.code(statusCode).send({
    error: code || message,
    message,
    ...(hint ? { hint } : {}),
    statusCode
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Human-friendly errors: ГАРАНТИЯ понятного сообщения на ЛЮБОЙ ошибке
// ─────────────────────────────────────────────────────────────────────────────
// Правило продукта: пользователь должен видеть ЧТО случилось и ЧТО делать,
// а не «Ошибка сервера». Точечная правка каждой ручки не масштабируется (их
// сотни), поэтому ставим ОДНУ точку: хук onSend. Если ответ с кодом ≥ 400 и в
// теле нет человеческого message/hint — подставляем их (словарь известных
// кодов + подсказка по HTTP-статусу). Полезная нагрузка успешных ответов не
// трогается: работаем только с объектами, у которых есть error/message.
// D-307: done-style вместо `async` — см. комментарий у первого onSend-хука.
// Два async-хука в цепочке ломали ответ при `reply.send()` без `return`.
fastify.addHook('onSend', (request, reply, payload, done) => {
  try {
    const status = reply.statusCode;
    if (status < 400) return done(null, payload);
    if (typeof payload !== 'string' || !payload) return done(null, payload);
    if (!payload.startsWith('{')) return done(null, payload); // не JSON (HTML, файлы) — не трогаем
    const { ensureHumanFields } = require('./lib/human-error');
    const body = JSON.parse(payload);
    // Обрабатываем только объекты с признаком ошибки: error / message / hint.
    if (!body || typeof body !== 'object' || Array.isArray(body)) return done(null, payload);
    const hasErrMarker = body.error !== undefined || body.message !== undefined || body.hint !== undefined;
    if (!hasErrMarker) return done(null, payload);
    const changed = ensureHumanFields(body, status);
    return done(null, changed ? JSON.stringify(body) : payload);
  } catch (_) {
    return done(null, payload); // никогда не ломаем ответ из-за косметики
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Ensure Required Tables Exist
// ─────────────────────────────────────────────────────────────────────────────
async function ensureTables() {
  // Chat messages table
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      chat_type VARCHAR(50) DEFAULT 'general',
      entity_id INTEGER,
      entity_title VARCHAR(255),
      chat_id INTEGER,
      to_user_id INTEGER,
      user_id INTEGER,
      user_name VARCHAR(255),
      user_role VARCHAR(50),
      text TEXT,
      attachments TEXT,
      mentions TEXT,
      is_system BOOLEAN DEFAULT false,
      is_read BOOLEAN DEFAULT false,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Chats table
  // 23.06.2026 BUG-FIX (Mail Y7 🟡): chat_type помечен как LEGACY.
  // КАНОН — chats.type (создаётся ниже ALTER'ом и используется во всех routes:
  // chat_groups.js / chat.js / notifications). chat_type остался от первой версии
  // и НЕ читается ни одним роутом — но колонка не удалена, чтобы не сломать
  // старые INSERT'ы и для отката. Любой новый код ДОЛЖЕН писать в `type`,
  // НЕ в `chat_type`.
  await db.query(`
    CREATE TABLE IF NOT EXISTS chats (
      id SERIAL PRIMARY KEY,
      name VARCHAR(255),
      chat_type VARCHAR(50) DEFAULT 'direct', -- LEGACY (см. Mail Y7), канон: column "type" ниже
      participants TEXT,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Add group-chat columns to chats table if missing
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chats' AND column_name='is_group') THEN
        ALTER TABLE chats ADD COLUMN is_group BOOLEAN DEFAULT false;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chats' AND column_name='description') THEN
        ALTER TABLE chats ADD COLUMN description TEXT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chats' AND column_name='type') THEN
        ALTER TABLE chats ADD COLUMN type VARCHAR(50) DEFAULT 'direct';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chats' AND column_name='archived_at') THEN
        ALTER TABLE chats ADD COLUMN archived_at TIMESTAMP;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chats' AND column_name='last_message_at') THEN
        ALTER TABLE chats ADD COLUMN last_message_at TIMESTAMP;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chats' AND column_name='is_readonly') THEN
        ALTER TABLE chats ADD COLUMN is_readonly BOOLEAN DEFAULT false;
      END IF;
    END $$;
  `);

  // Add group-chat columns to chat_messages table if missing
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chat_messages' AND column_name='message') THEN
        ALTER TABLE chat_messages ADD COLUMN message TEXT;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chat_messages' AND column_name='reply_to') THEN
        ALTER TABLE chat_messages ADD COLUMN reply_to INTEGER;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chat_messages' AND column_name='reactions') THEN
        ALTER TABLE chat_messages ADD COLUMN reactions JSONB DEFAULT '{}';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chat_messages' AND column_name='edited_at') THEN
        ALTER TABLE chat_messages ADD COLUMN edited_at TIMESTAMP;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='chat_messages' AND column_name='deleted_at') THEN
        ALTER TABLE chat_messages ADD COLUMN deleted_at TIMESTAMP;
      END IF;
    END $$;
  `);

  // Chat group members table
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_group_members (
      id SERIAL PRIMARY KEY,
      chat_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      role VARCHAR(20) DEFAULT 'member',
      joined_at TIMESTAMP DEFAULT NOW(),
      last_read_at TIMESTAMP,
      muted_until TIMESTAMP,
      UNIQUE(chat_id, user_id)
    )
  `);

  // Chat attachments table
  await db.query(`
    CREATE TABLE IF NOT EXISTS chat_attachments (
      id SERIAL PRIMARY KEY,
      message_id INTEGER NOT NULL,
      file_name VARCHAR(255),
      file_path VARCHAR(500),
      file_size INTEGER,
      mime_type VARCHAR(100),
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Cash (Касса) tables
  await db.query(`
    CREATE TABLE IF NOT EXISTS cash_requests (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      work_id INTEGER,
      type VARCHAR(20) DEFAULT 'advance',
      amount NUMERIC(12,2) NOT NULL,
      purpose TEXT,
      cover_letter TEXT,
      status VARCHAR(30) DEFAULT 'requested',
      director_id INTEGER,
      director_comment TEXT,
      received_at TIMESTAMP,
      closed_at TIMESTAMP,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS cash_expenses (
      id SERIAL PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES cash_requests(id),
      amount NUMERIC(12,2) NOT NULL,
      description TEXT,
      category VARCHAR(50) DEFAULT 'other',
      receipt_file VARCHAR(500),
      receipt_original_name VARCHAR(255),
      expense_date DATE,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Add category column if missing (migration for existing installs)
  await db.query(`ALTER TABLE cash_expenses ADD COLUMN IF NOT EXISTS category VARCHAR(50) DEFAULT 'other'`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS cash_returns (
      id SERIAL PRIMARY KEY,
      request_id INTEGER NOT NULL REFERENCES cash_requests(id),
      amount NUMERIC(12,2) NOT NULL,
      note TEXT,
      confirmed_at TIMESTAMP,
      confirmed_by INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Staff plan table
  await db.query(`
    CREATE TABLE IF NOT EXISTS staff_plan (
      id SERIAL PRIMARY KEY,
      staff_id INTEGER,
      date DATE,
      status_code VARCHAR(20),
      created_by INTEGER,
      updated_at TIMESTAMP DEFAULT NOW(),
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);

  // Add user_id column to staff if not exists
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='staff' AND column_name='user_id') THEN
        ALTER TABLE staff ADD COLUMN user_id INTEGER;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='staff' AND column_name='role_tag') THEN
        ALTER TABLE staff ADD COLUMN role_tag VARCHAR(50);
      END IF;
    END $$;
  `);

  // Add PIN hash column to users if not exists
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='pin_hash') THEN
        ALTER TABLE users ADD COLUMN pin_hash VARCHAR(255);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='must_change_password') THEN
        ALTER TABLE users ADD COLUMN must_change_password BOOLEAN DEFAULT false;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='last_login_at') THEN
        ALTER TABLE users ADD COLUMN last_login_at TIMESTAMP;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='users' AND column_name='telegram_chat_id') THEN
        ALTER TABLE users ADD COLUMN telegram_chat_id BIGINT;
      END IF;
    END $$;
  `);

  // Push Subscriptions table (Phase 2)
  await db.query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      device_info VARCHAR(255),
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_push_sub_user_id ON push_subscriptions(user_id)`);

  // Add url/body columns to notifications if missing (Phase 2)
  await db.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='notifications' AND column_name='url') THEN
        ALTER TABLE notifications ADD COLUMN url VARCHAR(500);
      END IF;
      IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='notifications' AND column_name='body') THEN
        ALTER TABLE notifications ADD COLUMN body TEXT;
      END IF;
    END $$;
  `);

  // WebAuthn Credentials table (Phase 3)
  await db.query(`
    CREATE TABLE IF NOT EXISTS webauthn_credentials (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id INTEGER NOT NULL,
      credential_id TEXT NOT NULL UNIQUE,
      public_key BYTEA NOT NULL,
      counter BIGINT NOT NULL DEFAULT 0,
      device_name VARCHAR(255) DEFAULT 'Устройство',
      transports TEXT[],
      created_at TIMESTAMP DEFAULT NOW(),
      last_used_at TIMESTAMP
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_webauthn_user_id ON webauthn_credentials(user_id)`);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_webauthn_cred_id ON webauthn_credentials(credential_id)`);

  // WebAuthn Challenges table (temporary, TTL 5 min)
  await db.query(`
    CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL,
      challenge TEXT NOT NULL,
      type VARCHAR(20) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `);
}

// ─────────────────────────────────────────────────────────────────────────────
// Start Server
// SECURITY: Проверка обязательных переменных окружения (CRIT-4, CRIT-5)
// ─────────────────────────────────────────────────────────────────────────────
const start = async () => {
  try {
    // SECURITY: Проверка JWT_SECRET (CRIT-4)
    if (!process.env.JWT_SECRET) {
      fastify.log.error('FATAL: JWT_SECRET environment variable is required');
      process.exit(1);
    }

    // SECURITY: Предупреждение о слабом пароле БД (CRIT-5)
    const weakPasswords = ['password', 'changeme', '123456', 'postgres', 'admin'];
    if (!process.env.DB_PASSWORD || weakPasswords.includes(process.env.DB_PASSWORD)) {
      fastify.log.warn('WARNING: Using weak database password. Change DB_PASSWORD in production!');
    }

    // SECURITY: CORS production check — запрет wildcard; предупреждение о HTTP
    if (process.env.NODE_ENV === 'production') {
      if (!process.env.CORS_ORIGIN || process.env.CORS_ORIGIN === '*') {
        fastify.log.error('FATAL: CORS_ORIGIN must be set to specific origin(s) in production (not "*")');
        process.exit(1);
      }
      const origins = process.env.CORS_ORIGIN.split(',');
      const httpOrigin = origins.find(o => o.trim().startsWith('http://'));
      if (httpOrigin) {
        fastify.log.warn('WARNING: CORS_ORIGIN contains HTTP origin: ' + httpOrigin.trim() + '. Use HTTPS in production for full security.');
      }
    }

    // Test database connection.
    // D-541: раньше здесь стоял одиночный `await db.query('SELECT NOW()')`.
    // После ребута хоста PG поднимается позже приложения → запрос падал в
    // 5-секундный connectionTimeout → catch ниже делал process.exit(1) →
    // systemd молотил сервис в crash-loop, и воркеры на каждом старте сыпали
    // «Connection terminated». Теперь ждём готовности БД до 90с (см. db.js).
    await db.waitForDatabase({ log: fastify.log });
    await db.query('SELECT NOW()');
    fastify.log.info('Database connected');

    // Ensure required tables exist
    await ensureTables();
    fastify.log.info('Database tables verified');

    // ── Cron: автоудаление завершённых напоминаний ─────────────────────
    async function cleanupCompletedReminders() {
      try {
        // Получаем настройку (по умолчанию 48 часов)
        let hours = 48;
        try {
          const res = await db.query(
            `SELECT value_json FROM settings WHERE key = 'app' LIMIT 1`
          );
          if (res.rows[0]?.value_json) {
            const cfg = JSON.parse(res.rows[0].value_json);
            if (cfg.reminder_auto_delete_hours != null) {
              hours = Math.max(1, Number(cfg.reminder_auto_delete_hours) || 48);
            }
          }
        } catch (_) {}

        const result = await db.query(
          `DELETE FROM reminders
           WHERE (completed = true OR dismissed = true)
             AND due_date < NOW() - INTERVAL '1 hour' * $1
           RETURNING id`,
          [hours]
        );
        if (result.rowCount > 0) {
          fastify.log.info(`[Cron] Удалено ${result.rowCount} завершённых напоминаний (порог: ${hours}ч)`);
        }
      } catch (err) {
        fastify.log.error('[Cron] Ошибка очистки напоминаний: ' + err.message);
      }
    }

    // Запуск каждый час
    setInterval(cleanupCompletedReminders, 60 * 60 * 1000);
    // Первый запуск через 10 секунд после старта
    setTimeout(cleanupCompletedReminders, 10_000);
    fastify.log.info('[Cron] Автоочистка напоминаний запланирована');

    // ─── Единый дайджест по тендерам ───────────────────────────────────────
    // Раньше каждый шаг тендера слал своё письмо: 14 тендеров × 4 события =
    // десятки писем в день, и РП перестал их читать. Теперь события копятся
    // в очереди (tender_digest_outbox), а крон отправляет их ОДНИМ письмом
    // в окна 09:00–10:00 и 17:00–18:00 МСК. Ночью не уходит ничего.
    //
    // Крон тикает раз в 10 минут: окно длиной в час, поэтому точность
    // доставки — до 10 минут, а лишних проверок немного (запрос по индексу).
    try {
      const digestRunner = require('./services/tender-digest-runner');
      const { sendCrmEmail } = require('./services/crm-mailer');

      const runTenderDigest = async () => {
        try {
          // Кому слать: логины РП дежурства и руководителя тендерного отдела.
          // Настройку берём из settings, чтобы не хардкодить людей.
          //
          // ВНИМАНИЕ: колонка называется value_json (не value). Раньше читали
          // `value` — запрос падал, и дайджест молча не отправлялся НИКОГДА.
          const cfg = await db.query(
            `SELECT value_json FROM settings WHERE key = 'tender_digest_recipients' LIMIT 1`
          ).catch(() => ({ rows: [] }));
          let recipients = [];
          const raw = cfg.rows && cfg.rows[0] && cfg.rows[0].value_json;
          if (raw) {
            try {
              const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
              // Настройка может быть массивом логинов/адресов или объектом
              // { emails: [...] } — поддерживаем оба вида.
              if (Array.isArray(parsed)) recipients = parsed.filter(Boolean);
              else if (parsed && Array.isArray(parsed.emails)) recipients = parsed.emails.filter(Boolean);
            } catch (_) { recipients = []; }
          }
          if (!recipients.length) {
            // Настройки нет — не молчим, а шлём текущему дежурному РП.
            // Раньше пустой список означал «дайджест никогда не уходит», и
            // это выглядело как «уведомления сломались».
            try {
              const { getCurrentDuty } = require('./services/tender-registry-helpers');
              const duty = await getCurrentDuty(db).catch(() => null);
              if (duty && duty.pm_user_id) {
                const u = await db.query(
                  `SELECT email FROM users
                    WHERE id = $1 AND is_active
                      AND COALESCE(btrim(email), '') <> ''
                    LIMIT 1`,
                  [duty.pm_user_id]
                ).catch(() => ({ rows: [] }));
                if (u.rows && u.rows[0] && u.rows[0].email) recipients = [u.rows[0].email];
              }
            } catch (_) { /* остаёмся без получателей */ }
          }
          if (!recipients.length) {
            // Действительно некому: ни настройки, ни дежурного с почтой.
            fastify.log.warn('[TenderDigest] нет получателей — настройте tender_digest_recipients');
            return;
          }
          await digestRunner.runDigest({
            db,
            log: fastify.log,
            sendMail: sendCrmEmail,
            recipients
          });
        } catch (e) {
          fastify.log.warn('[TenderDigest] проход не удался: ' + e.message);
        }
      };

      const digestTimer = setInterval(runTenderDigest, 10 * 60 * 1000);
      if (digestTimer.unref) digestTimer.unref();
      setTimeout(runTenderDigest, 60 * 1000).unref?.();
      fastify.decorate('tenderDigest', () => clearInterval(digestTimer));
      fastify.log.info('[Cron] Единый дайджест тендеров запланирован (каждые 10 мин, окна 09-10 и 17-18 МСК)');

      // Чистка старых отправленных событий — раз в сутки.
      const purgeTimer = setInterval(async () => {
        try { await digestRunner.purgeOld(db, 60); } catch (_) {}
      }, 24 * 60 * 60 * 1000);
      if (purgeTimer.unref) purgeTimer.unref();
    } catch (digestErr) {
      fastify.log.warn('[TenderDigest] не запущен: ' + digestErr.message);
    }

    // Initialize Telegram bot (from env var or DB settings)
    try {
      const telegram = require('./services/telegram');
      await telegram.init();
      if (telegram.getBot()) {
        fastify.log.info('Telegram bot started');
      }
    } catch (e) {
      fastify.log.warn('Telegram bot init failed:', e.message);
    }

    // Initialize IMAP mail collection service
    try {
      const imapService = require('./services/imap');
      await imapService.init();
      fastify.log.info('IMAP mail service started');
      try { const imapSvc = require("./services/imap"); imapSvc.startPersonalPolling(); fastify.log.info("Personal IMAP polling started"); } catch(pe) { fastify.log.warn("Personal IMAP init skipped: " + pe.message); }
      // D-204 (дефект H): на стенде (IMAP_DISABLED=1) сортировщик папок тоже НЕ поднимаем —
      // он ходит в IMAP каждые 5 минут и мог бы трогать реальный ящик при локальном запуске
      // на прод-данных. Guard здесь, т.к. служба запускается отдельно от imap.init().
      if (process.env.IMAP_DISABLED === '1' || process.env.IMAP_DISABLED === 'true') {
        fastify.log.info('IMAP_DISABLED=1 — email folder sorter не запускается (режим просмотра)');
      } else {
        try { const folderSorter = require("./services/email-folder-sorter"); folderSorter.initCrmFolders(); setInterval(() => folderSorter.processNewCrmEmails().catch(e => console.error("[FolderSorter]", e.message)), 300000); fastify.log.info("Email folder sorter initialized"); } catch(fse) { fastify.log.warn("Folder sorter init skipped: " + fse.message); }
      }
    } catch (imapErr) {
      fastify.log.warn('IMAP mail service init skipped: ' + imapErr.message);
    }

    // ── Гейт расчётной модели v2 ────────────────────────────────────────────
    // Шаги расчёта читают work_norm_globals (crew_span, shift_lunch_min…).
    // Если миграция V487 не накатана, эти ключи = undefined → NaN в сроке и
    // ФОТ. Лучше громкое предупреждение на старте, чем тихий NaN в смете.
    //
    // ВАЖНО: декоратор называется `db`, а не `pg` (см. fastify.decorate('db')).
    // С `fastify.pg` проверка молча падала в catch и НЕ проверяла ничего.
    try {
      const scheduleModel = require('./services/schedule-model');
      const gate = await scheduleModel.assertMigrationsReady(fastify.db || db);
      if (!gate.ok) {
        fastify.log.error('[calc-v2] work_norm_globals неполные — не хватает: '
          + (gate.missing || []).join(', ')
          + '. Расчёт сроков может дать NaN. Примените миграцию V487.');
      } else {
        fastify.log.info('[calc-v2] параметры бригады и потерь на месте');
      }
    } catch (e) {
      fastify.log.warn('[calc-v2] проверка миграций пропущена: ' + e.message);
    }

    // Start server (short retry on EADDRINUSE — systemd RestartSec handles longer gaps)
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await fastify.listen({ port: config.port, host: config.host });
        break;
      } catch (listenErr) {
        if (listenErr.code === 'EADDRINUSE' && attempt < 3) {
          fastify.log.warn(`Port ${config.port} busy, retry ${attempt}/3 in 3s...`);
          await new Promise(r => setTimeout(r, 3000));
        } else {
          throw listenErr;
        }
      }
    }
    fastify.log.info(`
╔═══════════════════════════════════════════════════════════════════════════╗
║                         ASGARD CRM SERVER                                 ║
║═══════════════════════════════════════════════════════════════════════════║
║  Status:    RUNNING                                                       ║
║  Port:      ${String(config.port).padEnd(59)}║
║  Mode:      ${String(process.env.NODE_ENV || 'development').padEnd(59)}║
║  API:       http://${config.host}:${config.port}/api                              ║
╚═══════════════════════════════════════════════════════════════════════════╝
    `);

    // Auto-archive tasks completed >48h ago (runs every hour)
    setInterval(async () => {
      try {
        const result = await db.query(`
          UPDATE tasks SET archived_at = NOW()
          WHERE status IN ('done', 'completed') AND archived_at IS NULL
          AND updated_at < NOW() - INTERVAL '48 hours'
        `);
        if (result.rowCount > 0) {
          console.log(`[Auto-archive] Archived ${result.rowCount} tasks`);
        }
      } catch (archiveErr) {
        console.error('[Auto-archive] Error:', archiveErr.message);
      }
    }, 3600000); // every hour
    // ─── Cash receipt deadline checker (every 30 min) ───
    setInterval(async () => {
      try {
        // Найти заявки с просроченным дедлайном (не старше 24ч, ещё не уведомлены)
        const overdue = await db.query(`
          SELECT cr.id, cr.amount, cr.user_id, cr.receipt_deadline,
                 u.name as user_name
          FROM cash_requests cr
          JOIN users u ON u.id = cr.user_id
          WHERE cr.status = 'money_issued'
            AND cr.receipt_deadline < NOW()
            AND cr.receipt_deadline > NOW() - INTERVAL '24 hours'
            AND (cr.overdue_notified IS NULL OR cr.overdue_notified = false)
        `);

        if (overdue.rows.length > 0) {
          const { createNotification } = require('./services/notify');

          for (const req of overdue.rows) {
            // Уведомление директорам
            const directors = await db.query(
              `SELECT id FROM users WHERE role IN ('ADMIN', 'DIRECTOR_GEN', 'DIRECTOR_COMM', 'DIRECTOR_DEV') AND is_active = true`
            );
            for (const dir of directors.rows) {
              createNotification(db, {
                user_id: dir.id,
                title: '⚠️ Просрочка подтверждения кассы',
                message: `${req.user_name} не подтвердил получение ${req.amount} ₽ (заявка #${req.id})`,
                type: 'cash',
                link: `#/cash-admin?id=${req.id}`
              });
            }

            // Уведомление РП
            createNotification(db, {
              user_id: req.user_id,
              title: '⚠️ Подтвердите получение денег!',
              message: `Просрочен дедлайн подтверждения получения ${req.amount} ₽. Пожалуйста, подтвердите.`,
              type: 'cash',
              link: `#/cash?id=${req.id}`
            });

            // Пометить как уведомлённый
            await db.query(
              'UPDATE cash_requests SET overdue_notified = true WHERE id = $1',
              [req.id]
            );
          }

          console.log(`[Cash-Deadline] Sent overdue notifications for ${overdue.rows.length} requests`);
        }
      } catch (err) {
        console.error('[Cash-Deadline] Error:', err.message);
      }
    }, 30 * 60 * 1000); // каждые 30 мин
    console.log('[Cron] Cash receipt deadline checker scheduled (every 30 min)');

    // ─── Procurement overdue monitor (every hour) ───
    setInterval(async()=>{
      try{
        const {createNotification}=require('./services/notify');
        const lock=await db.query('SELECT pg_try_advisory_lock(42001)');
        if(!lock.rows[0].pg_try_advisory_lock)return;
        try{
          const ov=await db.query(`SELECT pr.id,pr.pm_id,pr.proc_id,pr.delivery_deadline,w.work_title,
            CURRENT_DATE-pr.delivery_deadline as days_overdue FROM procurement_requests pr LEFT JOIN works w ON pr.work_id=w.id
            WHERE pr.status IN('paid','partially_delivered') AND pr.delivery_deadline IS NOT NULL
            AND pr.delivery_deadline<CURRENT_DATE AND pr.delivered_at IS NULL`);
          for(const pr of ov.rows){
            const dl=new Date(pr.delivery_deadline).toLocaleDateString('ru-RU');
            const msg=`#${pr.id} «${pr.work_title||''}» — дедлайн ${dl} просрочен на ${pr.days_overdue} дн.`;
            const ex=await db.query(`SELECT id FROM notifications WHERE user_id=$1 AND type='procurement_overdue' AND link=$2 AND created_at>CURRENT_DATE LIMIT 1`,
              [pr.pm_id,`#/procurement?id=${pr.id}`]);
            if(!ex.rows.length){
              if(pr.pm_id) createNotification(db,{user_id:pr.pm_id,title:'⚠️ Просрочка',message:msg,type:'procurement_overdue',link:`#/procurement?id=${pr.id}`});
              if(pr.proc_id) createNotification(db,{user_id:pr.proc_id,title:'⚠️ Просрочка',message:msg,type:'procurement_overdue',link:`#/procurement?id=${pr.id}`});
            }
          }
        }finally{await db.query('SELECT pg_advisory_unlock(42001)');}
      }catch(e){console.error('[overdue]',e.message);}
    },3600000);
    console.log('[Cron] Procurement overdue monitor scheduled (every hour)');

  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

// Graceful shutdown with timeout. exitCode передаётся: 0 для штатных SIGINT/SIGTERM,
// 1 для uncaughtException — чтобы systemd увидел failure и сработал Restart=on-failure
// из unit-файла. Иначе exit(0) обманывает systemd ("успешное завершение") и сервис
// тихо лежит часами (инцидент 21.06.2026: прод лежал 2 часа из-за TLS-ECONNRESET).
const shutdown = async (exitCode = 0) => {
  fastify.log.info(`Shutting down (exit=${exitCode})...`);
  // D-311: systemd даёт TimeoutStopSec=30s, после чего SIGKILL. 20.10.2026
  // остановка IMAP заняла 25 с из 30 (10:55:12 → 10:55:37), наш собственный
  // forceExit на 8 с не успел — сервис убили (status=9/KILL), в окне рестарта
  // ушло 55 ответов 502. Теперь каждый шаг ОГРАНИЧЕН по времени, а общий
  // бюджет укладывается в TimeoutStopSec с запасом.
  const START = Date.now();
  // D-311: TimeoutStopSec=30s на проде. Бюджет 26s оставляет 4s на SIGTERM/
  // systemd. Шаги ограничены так, чтобы СУММА укладывалась в бюджет:
  // telegram 3 + imap 5 + fastify.close 12 + db.end 3 = 23s < 26s.
  //
  // D-580 (WP1-1.3): перед закрытием SSE даём активным ходам Мимира
  // завершиться (DRAIN_MS, по умолчанию 8 с) — новые /message получают 503
  // SERVICE_DRAINING, а незавершённые прогоны/трассы честно помечаются
  // interrupted. TimeoutStopSec на проде поднят до 45 с, поэтому бюджет
  // расширяем на DRAIN_MS.
  const DRAIN_MS = Math.min(15000, Math.max(0, Number(process.env.DRAIN_MS || 8000)));
  const BUDGET_MS = 26000 + DRAIN_MS;

  /** Выполнить шаг, но не дольше ms. Зависший шаг не блокирует остановку. */
  const bounded = async (label, ms, fn) => {
    let timer;
    try {
      await Promise.race([
        Promise.resolve().then(fn),
        new Promise((resolve) => { timer = setTimeout(() => {
          fastify.log.warn(`[shutdown] ${label}: не уложился в ${ms} мс — идём дальше`);
          resolve();
        }, ms); }),
      ]);
    } catch (e) {
      fastify.log.warn(`[shutdown] ${label}: ${e && e.message}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const forceExit = setTimeout(() => {
    fastify.log.warn(`Forced exit after ${BUDGET_MS}ms timeout`);
    process.exit(exitCode === 0 ? 0 : 1);
  }, BUDGET_MS);
  forceExit.unref();

  // 0. D-580 (WP1-1.3): graceful drain чатов Мимира.
  //    Новые /message → 503 SERVICE_DRAINING; активные ходы ждём до DRAIN_MS,
  //    затем незавершённые честно помечаем interrupted ДО db.end.
  try {
    const chatApi = require('./routes/mimir_chat_api');
    if (typeof chatApi.setDraining === 'function') chatApi.setDraining(true);
    if (DRAIN_MS > 0 && typeof chatApi.waitForChatRunsIdle === 'function') {
      await bounded('chat-drain', DRAIN_MS, () => chatApi.waitForChatRunsIdle(DRAIN_MS));
    }
    if (typeof chatApi.interruptActiveOnShutdown === 'function') {
      await bounded('chat-interrupt', 3000, () => chatApi.interruptActiveOnShutdown(db, fastify.log));
    }
  } catch (e) {
    fastify.log.warn(`[shutdown] chat-drain: ${e && e.message}`);
  }

  // 1. SSE — long-lived; без явного end() fastify.close() висит до force-exit,
  //    nginx отдаёт 502, десктоп «лагает» на каждом рестарте.
  try { require('./routes/sse').closeAll(); } catch (_) {}
  // 2. Рвём keep-alive и висящие соединения: без этого nginx держит сокет,
  //    а fastify.close() ждёт их закрытия.
  try {
    const srv = fastify.server;
    if (srv && typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections();
    if (srv && typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
  } catch (_) {}
  // 3. Внешние потребители — с ограничением, они не должны съедать весь бюджет.
  await bounded('telegram', 3000, () => {
    const tg = require('./services/telegram');
    return tg.shutdown ? tg.shutdown() : null;
  });
  await bounded('imap', 5000, () => {
    const imap = require('./services/imap');
    return imap.shutdown ? imap.shutdown() : null;
  });
  // 4. Остаток бюджета — на закрытие HTTP и пула.
  // D-311: `left()` считался от 3000 (только telegram) и не учитывал imap 5s —
  // худший путь давал 27s при бюджете 20s. Теперь лимит на fastify.close
  // фиксирован, а db.end получает 3s и не обрезается forceExit.
  const CLOSE_MS = 12000;
  const left = () => Math.max(1000, CLOSE_MS - (Date.now() - START));
  await bounded('fastify.close', left(), () => fastify.close());
  await bounded('db.end', 3000, () => db.end());
  clearTimeout(forceExit);
  process.exit(exitCode);
};

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

// Prevent silent crashes from unhandled rejections
process.on('unhandledRejection', (reason) => {
  const msg = String((reason && reason.message) || reason || '');
  // D-578: ImapFlow logout/reauth race → «Already logged out». Синк живой,
  // UnhandledRejection L50 только шумит (log-monitor уже глушит, процесс — нет).
  if (/Already logged out/i.test(msg)) {
    fastify.log.warn({ err: reason instanceof Error ? reason : new Error(msg) },
      'IMAP Already logged out (handled)');
    return;
  }
  fastify.log.error({ err: reason instanceof Error ? reason : new Error(String(reason)) },
    'Unhandled Promise Rejection');
});
process.on('uncaughtException', (err) => {
  fastify.log.error({ err }, 'Uncaught Exception — shutting down');
  shutdown(1);
});

start();
