/**
 * АСГАРД CRM — загрузчик Яндекс.Карт JS API 2.1.
 * Ключ берём с /api/geo/config, в исходниках не храним.
 */
window.AsgardYandexMaps = (function () {
  var keyPromise = null;
  var apiPromise = null;

  function authToken() {
    try {
      if (window.AsgardAuth && typeof AsgardAuth.getAuth === 'function') {
        return AsgardAuth.getAuth().then(function (a) { return (a && a.token) || ''; });
      }
    } catch (_) { /* ignore */ }
    return Promise.resolve(localStorage.getItem('asgard_token') || '');
  }

  function getKey() {
    if (!keyPromise) {
      keyPromise = authToken().then(function (token) {
        return fetch('/api/geo/config', {
          headers: token ? { Authorization: 'Bearer ' + token } : {},
        }).then(function (r) { return r.json(); })
          .then(function (j) { return (j && j.yandex_maps_api_key) || ''; });
      }).catch(function () { return ''; });
    }
    return keyPromise;
  }

  function load() {
    if (window.ymaps && typeof window.ymaps.Map === 'function') {
      return new Promise(function (resolve) {
        window.ymaps.ready(function () { resolve(window.ymaps); });
      });
    }
    if (apiPromise) return apiPromise;
    apiPromise = getKey().then(function (key) {
      if (!key) throw new Error('Ключ Яндекс.Карт не настроен');
      return new Promise(function (resolve, reject) {
        var s = document.createElement('script');
        s.setAttribute('data-asgard-ymaps', '1');
        s.async = true;
        s.src = 'https://api-maps.yandex.ru/2.1/?apikey=' + encodeURIComponent(key)
          + '&lang=ru_RU&load=package.full';
        s.onerror = function () {
          apiPromise = null;
          reject(new Error('Не удалось загрузить Яндекс.Карты'));
        };
        s.onload = function () {
          if (!window.ymaps) {
            apiPromise = null;
            reject(new Error('Яндекс.Карты недоступны'));
            return;
          }
          window.ymaps.ready(function () { resolve(window.ymaps); });
        };
        document.head.appendChild(s);
      });
    }).catch(function (err) {
      apiPromise = null;
      throw err;
    });
    return apiPromise;
  }

  function resolveColor(c) {
    if (!c) return '#3b82f6';
    var s = String(c);
    if (s.indexOf('var(') === 0) {
      var name = s.slice(4, -1).trim();
      var v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
      return v || '#3b82f6';
    }
    return s;
  }

  return { load: load, resolveColor: resolveColor };
})();
