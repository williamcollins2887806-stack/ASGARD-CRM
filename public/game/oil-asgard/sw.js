/**
 * ASGARD OIL — service worker игры.
 *
 * Зачем свой. Корневой /sw.js принадлежит CRM и намеренно НЕ кэширует HTML
 * (иначе на телефоне вылезал белый экран после деплоя). Игра живёт в своей
 * области /game/oil-asgard/, поэтому у неё отдельный SW со своим кэшем:
 *
 *  - оболочка игры (HTML, JS, CSS) кэшируется сразу — без сети игра
 *    открывается мгновенно, а не показывает белый экран;
 *  - картинки кэшируются по факту запроса (cache-first), их много и они
 *    тяжёлые, но неизменяемые;
 *  - HTML перезапрашивается в фоне (stale-while-revalidate), чтобы новый
 *    деплой доезжал без ручной чистки кэша;
 *  - версия кэша растёт вместе с SHELL_VERSION: старый кэш удаляется
 *    при активации, поэтому «залипших» старых файлов не остаётся.
 */

const VERSION = 'oil-1.0.1';
const SHELL_CACHE = `asgard-oil-shell-${VERSION}`;
const MEDIA_CACHE = `asgard-oil-media-${VERSION}`;

/** Оболочка: без этого игра не запустится офлайн. */
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/game.js',
  './js/ui.js',
  './js/core/econ.js',
  './js/core/state.js',
  './js/core/locations.js',
  './js/core/sound.js',
  './js/core/kinematics.js',
  './js/render/layout.js',
  './js/render/rigVector.js',
  './js/render/viking.js',
  './js/render/sky.js',
  './js/render/field.js',
  './js/render/rig.js',
  './assets/manifest.json',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // поштучно: один отсутствующий файл не должен ронять всю установку
      await Promise.all(SHELL.map((url) => cache.add(url).catch(() => null)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((n) => n.startsWith('asgard-oil-') && n !== SHELL_CACHE && n !== MEDIA_CACHE)
          .map((n) => caches.delete(n)),
      );
      await self.clients.claim();
    })(),
  );
});

/** Картинки и шрифты неизменяемы — их можно держать вечно. */
function isMedia(url) {
  return /\.(webp|png|jpg|jpeg|svg|woff2?|ico)$/i.test(url.pathname);
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (!url.pathname.startsWith('/game/oil-asgard/')) return;

  // Навигация: сначала кэш (мгновенный старт), затем обновление в фоне.
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(SHELL_CACHE);
        const cached = await cache.match('./index.html');
        const network = fetch(req)
          .then((res) => {
            if (res && res.ok) cache.put('./index.html', res.clone());
            return res;
          })
          .catch(() => null);

        // кэш есть — отдаём сразу, сеть просто обновляет копию
        if (cached) return cached;
        const fresh = await network;
        return fresh || new Response('Нет сети', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
      })(),
    );
    return;
  }

  // Картинки: cache-first.
  if (isMedia(url)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(MEDIA_CACHE);
        const hit = await cache.match(req);
        if (hit) return hit;
        try {
          const res = await fetch(req);
          if (res && res.ok) cache.put(req, res.clone());
          return res;
        } catch {
          return new Response('', { status: 504 });
        }
      })(),
    );
    return;
  }

  // JS/CSS/JSON: сеть в приоритете, кэш — страховка на случай офлайна.
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      try {
        const res = await fetch(req);
        if (res && res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        const hit = await cache.match(req);
        if (hit) return hit;
        return new Response('', { status: 504 });
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});
