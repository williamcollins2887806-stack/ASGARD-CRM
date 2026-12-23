// ASGARD CRM Service Worker
// Shell caching + Push Notifications + Offline Support + Background Sync
// Session 15: PWA + Push Actions + Badge + Offline

const SHELL_VERSION = '20.28.1145';
const CACHE_NAME = `asgard-crm-shell-${SHELL_VERSION}`;
// API-кэш ПРИВЯЗАН к версии. Раньше было фиксированное имя
// `asgard-crm-api-v2`, и это давало вечный кэш: имя не менялось между
// версиями, поэтому старые ответы (включая картинки) жили до ручной чистки.
//
// Симптом 01.12.2026: на сервере новый портрет с белым фоном, в карточке
// старый кадр — при том что код и данные давно исправлены. Смена имени
// гарантирует, что с новой версией старый кэш просто не будет найден.
const API_CACHE_NAME = `asgard-crm-api-${SHELL_VERSION}`;

// ═══════════════════════════════════════════════════════════════
// SHELL ASSETS — all files needed for offline shell
// ═══════════════════════════════════════════════════════════════
const SHELL_ASSETS = [
  // index.html НЕ кэшируем — сервер отдаёт разный HTML для mobile/desktop
  './offline.html',
  // ── Images ──
  './assets/img/logo.png',
  './assets/img/asgard_logo.png',
  './assets/img/asgard_emblem.png'
  // CSS и JS НЕ кэшируем в SW — управляются через ?v= в index.html
  // При смене ?v= браузер загружает новый файл автоматически
];

// ═══════════════════════════════════════════════════════════════
// INSTALL — cache shell + offline page
// ═══════════════════════════════════════════════════════════════
self.addEventListener('install', (event) => {
  console.log('[SW] Installing', CACHE_NAME);
  self.skipWaiting(); // активируем новый SW сразу, не ждём закрытия вкладок
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => {
        // Fetch with cache:'reload' to bypass browser HTTP cache
        var requests = SHELL_ASSETS.map(function(url) {
          return fetch(new Request(url, { cache: 'reload' }))
            .then(function(resp) {
              if (resp && resp.ok) return cache.put(url, resp);
            })
            .catch(function(err) { console.warn('[SW] Failed to cache:', url, err); });
        });
        return Promise.all(requests);
      })
      .then(() => console.log('[SW] Shell cached (bypass HTTP cache)'))
      .catch((err) => console.error('[SW] Install failed:', err))
  );
});

// ═══════════════════════════════════════════════════════════════
// ACTIVATE — clean ONLY old caches (keep current shell + API cache)
// ═══════════════════════════════════════════════════════════════
self.addEventListener('activate', (event) => {
  console.log('[SW] Activating', CACHE_NAME);
  // ВАЖНО: НЕ удалять CACHE_NAME (только что заполнили в install).
  // Раньше код удалял ВСЁ при каждом обновлении → offline.html не сохранялся
  // → юзеры видели plain "Offline" текст вместо красивой викинг-страницы
  // когда сервер был недоступен. Стандартная ошибка PWA. Исправлено 23.06.2026.
  // JS/CSS свежесть всё равно гарантируется через `?v=<SHELL_VERSION>` in index.html
  // и `cache: 'no-store'` в networkFirstWithOffline — поэтому удалять текущий
  // shell-кэш не нужно для свежести.
  //
  // 01.12.2026: API-кэш теперь ТОЖЕ чистится при обновлении версии.
  // Прежде его сохраняли «ради офлайна», но это давало залипшие данные:
  // клиент месяцами видел старые картинки и списки, хотя сервер отдавал
  // новые. Свежесть важнее: при офлайне покажем понятную заглушку, а не
  // устаревшую копию, замаскированную под актуальную.
  // Фото и сканы сотрудника вообще выведены из-под SW (см. fetch-обработчик).
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names
          .filter((name) => name !== CACHE_NAME)
          .map((name) => {
            console.log('[SW] Clearing old cache:', name);
            return caches.delete(name);
          })
      ))
      .then(() => {
        console.log('[SW] Old caches cleared, keeping', CACHE_NAME, '+ fresh API cache.');
        return self.clients.claim();
      })
      .then(() => self.clients.matchAll({ type: 'window', includeUncontrolled: true }))
      .then((clientList) => {
        clientList.forEach((client) => {
          client.postMessage({ type: 'SHELL_UPDATED', version: SHELL_VERSION });
        });
      })
  );
});

// ═══════════════════════════════════════════════════════════════
// FETCH — routing strategies
// ═══════════════════════════════════════════════════════════════
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (url.origin !== location.origin) return;

  // Field PWA (vanilla) has its own SW — do not intercept
  if (url.pathname === '/field' || url.pathname.startsWith('/field/')) return;

  // ASGARD OIL — игра внутри приложения (/m/game/oil-asgard/).
  // Своя стратегия: оболочка из кэша сразу (мгновенный старт, без белого
  // экрана), картинки cache-first, а свежесть обновляется в фоне.
  // Игра не зависит от серверных контрактов, поэтому кэш HTML здесь
  // безопасен — в отличие от /m/, где кэш HTML давал блэкаут после деплоя.
  if (url.pathname.startsWith('/m/game/oil-asgard/')) {
    event.respondWith(oilGameResponse(request, url));
    return;
  }

  // React Mobile App /m/* — SPA fallback ONLY when the network is down.
  // Previously this hard-rewrote every /m/ navigation to a cached
  // `/m/index.html`, so a redeployed bundle (new hash) never reached the phone
  // and the app appeared as a blank screen. Network-first for navigations now.
  //
  // ASGARD OIL: игра лежит внутри приложения и обслуживается отдельной
  // веткой ВЫШЕ — иначе .html игры получал эту заглушку.
  if ((url.pathname === '/m' || url.pathname.startsWith('/m/')) && !url.pathname.match(/\.\w+$/)) {
    if (request.mode === 'navigate' || (request.headers.get('accept') || '').includes('text/html')) {
      event.respondWith(networkFirstWithOffline(request));
      return;
    }
  }

  // ── API routing ──
  if (url.pathname.startsWith('/api/')) {
    // POST approval actions → Network Only + queue for Background Sync
    if (request.method === 'POST' && url.pathname.match(/^\/api\/approval\//)) {
      event.respondWith(networkOnlyWithQueue(request, url));
      return;
    }
    if (request.method !== 'GET') return;

    // GET /api/push/* → Network Only (always fresh)
    if (url.pathname.startsWith('/api/push/')) {
      event.respondWith(networkOnly(request));
      return;
    }

    // GET /api/telephony/* → bypass SW (response.clone() causes empty body)
    if (url.pathname.startsWith('/api/telephony/')) {
      return;
    }

    // GET /api/files/download/* → bypass SW (binary file download)
    if (url.pathname.startsWith('/api/files/download/')) {
      return;
    }

    // Фото и сканы сотрудника → bypass SW, только сеть.
    //
    // Почему: networkFirstAPI кладёт ответ в API-кэш и при сбое сети отдаёт
    // старую копию. Для картинки это значит «фото не меняется» даже после
    // успешной замены на сервере — ровно та жалоба, что пришла 01.12.2026:
    // на сервере новый портрет с белым фоном, в карточке старый кадр.
    // Фото маленькие, кэш им не нужен; свежесть важнее экономии.
    if (/^\/api\/(staff\/employees\/\d+\/photo|staff\/documents\/\d+\/file)/.test(url.pathname)) {
      return;
    }

    // Other GET API → Network First with API cache
    event.respondWith(networkFirstAPI(request));
    return;
  }

  // ── Статика / HTML ──
  if (request.method !== 'GET') return;

  var acceptHeader = request.headers.get('accept') || '';
  var isNavigation = request.mode === 'navigate';

  /**
   * КОРЕНЬ НЕ ПЕРЕХВАТЫВАЕМ (исправлено 27.11.2026).
   *
   * Сервер на `/` с мобильным User-Agent отдаёт 302 → /m/. Но `fetch()`
   * внутри SW по умолчанию САМ следует редиректам и возвращает уже
   * разрешённый ответ (HTML от /m/). Браузер затем показывает его под
   * адресом `/`, SPA-роутер видит pathname `/` и открывает десктопный
   * маршрут /#/home — на телефоне это «Чаты» (Хугинн) и белый экран
   * из-за веса десктопной сборки.
   *
   * Лечение: навигацию на ровно `/` отдаём сети без вмешательства.
   * Тогда 302 доходит до браузера как редирект, и он честно переходит
   * на /m/. Офлайн-фолбэк для корня не нужен: без сети там всё равно
   * нечего показывать.
   */
  /**
   * Пути, на которых сервер отдаёт РЕДИРЕКТ (301/302).
   *
   * Тот же класс дефекта, что и с корнем: `fetch()` внутри SW сам следует
   * редиректам, поэтому 301 `/tablet` → `/tablet/` «проглатывается» — браузер
   * остаётся на `/tablet` с содержимым `/tablet/`. Для SPA это ломает
   * маршрутизацию, для статики — относительные пути.
   *
   * Список совпадает с reply.redirect(...) в src/index.js. Если там появится
   * новый редирект — добавить сюда, иначе SW снова его подменит.
   */
  var REDIRECT_PATHS = [
    '/', '/index.html',
    '/ting', '/ting-tv', '/command-center-tv',
    '/h', '/m', '/tablet', '/field',
  ];

  if (REDIRECT_PATHS.indexOf(url.pathname) !== -1) {
    return; // пусть браузер получит редирект сам
  }

  if (isNavigation || acceptHeader.includes('text/html') || url.pathname.endsWith('.html')) {
    event.respondWith(networkFirstWithOffline(request));
    return;
  }

  // JS/CSS: НЕ перехватывать SW.
  // Раньше networkFirstWithOffline при обрыве сети отдавал offline.html
  // как тело .css/.js → страница «без стилей», в консоли JS-ошибок нет.
  // Свежесть и так через ?v=<SHELL_VERSION> + nginx immutable.
  if (url.pathname.endsWith('.js') || url.pathname.endsWith('.css')) {
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});

// ── Network Only ──
async function networkOnly(request) {
  try {
    return await fetch(request);
  } catch (err) {
    return new Response(JSON.stringify({ error: 'offline' }), {
      status: 503, headers: { 'Content-Type': 'application/json' }
    });
  }
}

// ── Network First for API (cache GET results) ──
async function networkFirstAPI(request) {
  try {
    var response = await fetch(request);
    if (response && response.ok) {
      var cache = await caches.open(API_CACHE_NAME);
      cache.put(request, response.clone()).catch(function() {});
    }
    return response;
  } catch (err) {
    var cached = await caches.match(request);
    if (cached) return cached;
    return new Response(JSON.stringify({ error: 'offline', cached: false }), {
      status: 503, headers: { 'Content-Type': 'application/json' }
    });
  }
}

// ── Network First for HTML with offline.html fallback ──
async function networkFirstWithOffline(request) {
  try {
    // cache:'no-store' заставляет SW обходить browser HTTP cache —
    // иначе для navigate-запросов browser мог отдавать кэшированный
    // index.html (даже с Cache-Control: no-cache на сервере, если
    // браузер делал 304-revalidation против устаревшего ETag).
    var response = await fetch(request, { cache: 'no-store' });

    /**
     * Редирект НЕ превращаем в страницу.
     *
     * Если сервер ответил 3xx, а SW следует редиректу, ответ приходит с
     * `redirected = true` и чужим URL. Возвращать его как содержимое
     * исходного адреса нельзя: браузер покажет страницу назначения под
     * старым адресом, и SPA-роутер выберет не тот маршрут.
     * Отдаём как есть — пусть браузер сам обработает переход.
     */
    if (response && response.redirected) {
      return response;
    }

    if (response && response.ok) {
      // НЕ кэшируем HTML в SW для /m/* путей — это вызывает white screen
      // когда браузер отключён или сеть медленная. Вместо этого,
      // server отправляет Cache-Control: no-store, must-revalidate
      // и браузер уважает это.
      // HTML shell не кэшируем — после деплоя иначе отдаётся старая версия с другим ?v=
      return response;
    }
    // Сервер ответил не-2xx (например 503 на старте) — тоже отдаём HTML-фолбэк,
    // а не пустой ответ: иначе SPA получает не-HTML и показывает белый экран.
    if (isNavigationRequest(request)) return offlinePageOrHtml(request);
    return response;
  } catch (err) {
    // При ошибке сети: НЕ возвращаем закэшированный HTML (он может быть старым).
    // Для навигации отдаём offline.html (HTML!), НЕ plain-текст — иначе белый экран.
    if (isNavigationRequest(request)) return offlinePageOrHtml(request);
    var offline = await caches.match('./offline.html');
    if (offline) return offline;
    return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
  }
}

/** Навигация (HTML) — а не fetch ресурса. */
function isNavigationRequest(request) {
  try {
    return request.mode === 'navigate'
      || (request.headers.get('accept') || '').includes('text/html');
  } catch (_) { return false; }
}

/** HTML-фолбэк: offline.html из кэша, либо минимальный встроенный HTML.
 *  ВАЖНО: всегда text/html — иначе браузер покажет пустой экран. */
async function offlinePageOrHtml(request) {
  var offline = await caches.match('./offline.html');
  if (offline) return offline;
  return new Response(
    '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>АСГАРД CRM</title></head><body style="background:#0a0e1a;color:#f0f2f5;' +
    'font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;' +
    'min-height:100vh;margin:0"><div style="text-align:center;padding:24px">' +
    '<div style="font-size:34px">⚙️</div><h1 style="font-size:19px;margin:10px 0">' +
    'Чертоги Асгарда обновляются</h1><p style="opacity:.7">Идут технические работы. ' +
    'Страница перезагрузится автоматически.</p>' +
    '<script>setTimeout(function(){location.reload();},15000)<\/script></div></body></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

/**
 * Ответ для ASGARD OIL (/m/game/oil-asgard/).
 *
 * Оболочка — cache-first: игра открывается мгновенно и без сети.
 * Кэш обновляется в фоне, поэтому новый деплой доезжает сам.
 * Картинки неизменяемы — их держим до смены версии.
 */
async function oilGameResponse(request, url) {
  // +oil5: сброс кэша после фикса «Промысел не загрузился» (Google Fonts /
  // capture-error на телефоне перекрывал уже запущенную игру).
  var OIL_CACHE = 'asgard-oil-' + SHELL_VERSION + '-oil5';
  var cache = await caches.open(OIL_CACHE);

  // навигация: СЕТЬ В ПРИОРИТЕТЕ. Раньше здесь был cache-first, и однажды
  // записанная в кэш страница CRM оставалась под ключом игры навсегда —
  // игрок открывал игру и попадал в /welcome. Сеть первая, кэш — офлайн-страховка.
  if (request.mode === 'navigate') {
    try {
      var netRes = await fetch(request);
      if (netRes && netRes.ok) {
        cache.put('/m/game/oil-asgard/index.html', netRes.clone()).catch(function() {});
        return netRes;
      }
    } catch { /* нет сети — отдаём кэш */ }
    var html = await cache.match('/m/game/oil-asgard/index.html');
    if (html) return html;
    return new Response(
      '<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>ASGARD OIL</title></head><body style="background:#05080d;color:#f4ead6;' +
      'font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;' +
      'min-height:100vh;margin:0"><div style="text-align:center;padding:24px">' +
      '<div style="font-size:34px">🛢️</div><h1 style="font-size:18px;margin:10px 0">' +
      'Промысел ждёт</h1><p style="opacity:.7">Нет сети. Открой игру, когда связь вернётся.</p>' +
      '</div></body></html>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    );
  }

  // картинки: cache-first, они не меняются
  if (/\.(webp|png|jpg|jpeg|svg|woff2?|ico)$/i.test(url.pathname)) {
    var hit = await cache.match(request);
    if (hit) return hit;
    try {
      var res = await fetch(request);
      if (res && res.ok) cache.put(request, res.clone()).catch(function() {});
      return res;
    } catch {
      return new Response('', { status: 504 });
    }
  }

  // JS/CSS/JSON: сеть в приоритете, кэш — страховка
  try {
    var r2 = await fetch(request);
    if (r2 && r2.ok) cache.put(request, r2.clone()).catch(function() {});
    return r2;
  } catch {
    var cached = await cache.match(request);
    if (cached) return cached;
    return new Response('', { status: 504 });
  }
}

// ── Stale While Revalidate (for static assets) ──
async function staleWhileRevalidate(request) {
  var cache = await caches.open(CACHE_NAME);
  var cached = await cache.match(request);
  var fetchPromise = fetch(request)
    .then(function(response) {
      if (response && response.ok) cache.put(request, response.clone()).catch(function() {});
      return response;
    })
    .catch(function() { return null; });

  if (cached) {
    fetchPromise.catch(function() {});
    return cached;
  }
  var response = await fetchPromise;
  if (response) return response;
  var offline = await caches.match('./offline.html');
  if (offline) return offline;
  return new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
}

// ── Network Only with Background Sync queue ──
async function networkOnlyWithQueue(request, url) {
  try {
    return await fetch(request.clone());
  } catch (err) {
    try {
      var body = await request.clone().text();
      var headers = {};
      for (var pair of request.headers.entries()) {
        if (pair[0] === 'authorization' || pair[0] === 'content-type') headers[pair[0]] = pair[1];
      }
      await saveToOfflineQueue({
        url: url.pathname,
        method: request.method,
        headers: headers,
        body: body,
        timestamp: Date.now()
      });
      if (self.registration.sync) {
        await self.registration.sync.register('approval-queue');
      }
      var allClients = await clients.matchAll({ type: 'window' });
      for (var i = 0; i < allClients.length; i++) {
        allClients[i].postMessage({ type: 'ACTION_QUEUED', url: url.pathname });
      }
    } catch (queueErr) {
      console.error('[SW] Failed to queue action:', queueErr);
    }
    return new Response(JSON.stringify({ queued: true, message: 'Действие будет выполнено при восстановлении связи' }), {
      status: 202, headers: { 'Content-Type': 'application/json' }
    });
  }
}

// ═══════════════════════════════════════════════════════════════
// IndexedDB helpers for offline queue
// ═══════════════════════════════════════════════════════════════
function openOfflineDB() {
  return new Promise(function(resolve, reject) {
    var req = indexedDB.open('asgard-offline-queue', 1);
    req.onupgradeneeded = function(e) {
      var db = e.target.result;
      if (!db.objectStoreNames.contains('actions')) {
        db.createObjectStore('actions', { keyPath: 'id', autoIncrement: true });
      }
    };
    req.onsuccess = function() { resolve(req.result); };
    req.onerror = function() { reject(req.error); };
  });
}

async function saveToOfflineQueue(item) {
  var db = await openOfflineDB();
  return new Promise(function(resolve, reject) {
    var tx = db.transaction('actions', 'readwrite');
    tx.objectStore('actions').add(item);
    tx.oncomplete = function() { db.close(); resolve(); };
    tx.onerror = function() { db.close(); reject(tx.error); };
  });
}

async function getAllFromQueue() {
  var db = await openOfflineDB();
  return new Promise(function(resolve, reject) {
    var tx = db.transaction('actions', 'readonly');
    var req = tx.objectStore('actions').getAll();
    req.onsuccess = function() { db.close(); resolve(req.result); };
    req.onerror = function() { db.close(); reject(req.error); };
  });
}

async function deleteFromQueue(id) {
  var db = await openOfflineDB();
  return new Promise(function(resolve, reject) {
    var tx = db.transaction('actions', 'readwrite');
    tx.objectStore('actions').delete(id);
    tx.oncomplete = function() { db.close(); resolve(); };
    tx.onerror = function() { db.close(); reject(tx.error); };
  });
}

// ═══════════════════════════════════════════════════════════════
// BACKGROUND SYNC — process queued approval actions
// ═══════════════════════════════════════════════════════════════
self.addEventListener('sync', function(event) {
  if (event.tag === 'approval-queue') {
    event.waitUntil(processApprovalQueue());
  }
});

async function processApprovalQueue() {
  var items = await getAllFromQueue();
  var processed = 0;
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    try {
      var resp = await fetch(item.url, {
        method: item.method || 'POST',
        headers: item.headers || {},
        body: item.body || null
      });
      if (resp.ok || resp.status === 400 || resp.status === 403) {
        await deleteFromQueue(item.id);
        processed++;
      }
    } catch (e) {
      console.warn('[SW] Sync failed for item', item.id, e.message);
    }
  }
  if (processed > 0) {
    var allClients = await clients.matchAll({ type: 'window' });
    for (var j = 0; j < allClients.length; j++) {
      allClients[j].postMessage({ type: 'SYNC_COMPLETE', processed: processed });
    }
  }
}

// ═══════════════════════════════════════════════════════════════
// MESSAGES (skipWaiting, getVersion)
// ═══════════════════════════════════════════════════════════════
self.addEventListener('message', function(event) {
  if (event.data === 'skipWaiting' || (event.data && event.data.type === 'SKIP_WAITING')) {
    self.skipWaiting();
    return;
  }
  // Страница сообщила, что вышла новая версия: чистим кэши и активируемся.
  //
  // Нужно потому, что SW иначе может успеть заново закэшировать старые данные
  // между очисткой кэша на странице и её перезагрузкой — человек продолжал
  // видеть прежнее фото. Теперь кэш чистит сам SW, до перезагрузки.
  if (event.data && event.data.type === 'FORCE_UPDATE') {
    event.waitUntil(
      caches.keys()
        .then(function (names) {
          return Promise.all(names.map(function (n) { return caches.delete(n); }));
        })
        .catch(function () {})
        .then(function () { return self.skipWaiting(); })
    );
    return;
  }
  if (event.data === 'getVersion' && event.ports && event.ports[0]) {
    event.ports[0].postMessage({ version: CACHE_NAME, shellVersion: SHELL_VERSION });
  }
});

// ═══════════════════════════════════════════════════════════════
// PUSH — show notification with actions + badge
// ═══════════════════════════════════════════════════════════════
self.addEventListener('push', function(event) {
  if (!event.data) return;

  var payload;
  try {
    payload = event.data.json();
  } catch (e) {
    payload = { title: 'АСГАРД CRM', body: event.data.text() };
  }

  var options = {
    body: payload.body || '',
    icon: payload.icon || './assets/img/icon-192.png',
    badge: payload.badge || './assets/img/icon-96.png',
    tag: payload.tag || 'asgard-notification',
    // renotify: re-alert (sound + vibration) on EVERY push that reuses a tag.
    // Without it a second notification with the same tag silently replaces the
    // first, so the user hears nothing. silent:false forces audible alert.
    // D-579: «средние» пуши приходят с silent:true — без звука и вибрации.
    renotify: payload.silent !== true,
    silent: payload.silent === true,
    data: payload.data || { url: payload.url || '/', type: payload.type || null, call_id: payload.call_id || null, kind: payload.kind || null },
    vibrate: payload.silent === true
      ? []
      : (payload.tag === 'telephony-incoming' ? [300, 120, 300, 120, 300] : [200, 100, 200]),
    requireInteraction: payload.requireInteraction === true
      || payload.tag === 'telephony-incoming'
      || !!(payload.actions && payload.actions.length),
    actions: (payload.actions || []).slice(0, 2)
  };

  event.waitUntil(
    self.registration.showNotification(payload.title || 'АСГАРД CRM', options)
      .then(function() {
        var badgeCount = payload.badge_count !== undefined
          ? payload.badge_count
          : (payload.data && payload.data.badge_count);
        if (badgeCount !== undefined && 'setAppBadge' in navigator) {
          return badgeCount > 0
            ? navigator.setAppBadge(badgeCount)
            : navigator.clearAppBadge();
        }
        return null;
      })
  );
});

// ═══════════════════════════════════════════════════════════════
// NOTIFICATION CLICK — Variant B: open app with action params
// ═══════════════════════════════════════════════════════════════
self.addEventListener('notificationclick', function(event) {
  event.notification.close();

  var action = event.action;
  var data = event.notification.data || {};

  // Huginn 1:1 call: accept/decline ride on the deep-link (?call=<id>).
  if (data && data.type === 'call' && data.call_id) {
    var callTarget = '/?call=' + encodeURIComponent(data.call_id)
      + (action ? ('&call_action=' + encodeURIComponent(action)) : '');
    event.waitUntil(
      clients.matchAll({ type: 'window', includeUncontrolled: true })
        .then(function(clientList) {
          for (var ci = 0; ci < clientList.length; ci++) {
            if (new URL(clientList[ci].url).origin === location.origin) {
              clientList[ci].focus();
              clientList[ci].postMessage({ type: 'NOTIFICATION_CLICK', url: callTarget, action: action, data: data });
              return clientList[ci];
            }
          }
          return clients.openWindow(callTarget);
        })
    );
    return;
  }

  // Build target URL with action params
  var targetUrl = data.url || '/';
  if (action && data.entityType && data.entityId) {
    var sep = targetUrl.includes('?') ? '&' : '?';
    targetUrl += sep + 'action=' + encodeURIComponent(action)
      + '&type=' + encodeURIComponent(data.entityType)
      + '&id=' + encodeURIComponent(data.entityId);
    if (data.action_type) {
      targetUrl += '&action_type=' + encodeURIComponent(data.action_type);
    }
  }

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then(function(clientList) {
        for (var i = 0; i < clientList.length; i++) {
          if (new URL(clientList[i].url).origin === location.origin) {
            clientList[i].focus();
            clientList[i].postMessage({ type: 'NOTIFICATION_CLICK', url: targetUrl, action: action, data: data });
            return clientList[i];
          }
        }
        return clients.openWindow(targetUrl);
      })
  );
});

// ═══════════════════════════════════════════════════════════════
// PUSH SUBSCRIPTION CHANGE — auto-resubscribe
// ═══════════════════════════════════════════════════════════════
self.addEventListener('pushsubscriptionchange', function(event) {
  event.waitUntil(
    self.registration.pushManager.subscribe(event.oldSubscription.options)
      .then(function(newSub) {
        return fetch('/api/push/resubscribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            old_endpoint: event.oldSubscription ? event.oldSubscription.endpoint : null,
            new_subscription: newSub.toJSON()
          })
        });
      })
      .catch(function(err) { console.error('[SW] Resubscribe failed:', err); })
  );
});

console.log('[SW] Service Worker loaded:', CACHE_NAME);
