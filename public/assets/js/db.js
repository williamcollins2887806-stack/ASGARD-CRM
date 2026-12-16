/**
 * ASGARD DB — Серверная версия v2.2
 * Использует API вместо IndexedDB
 * Интерфейс совместим со старой версией
 * 
 * Специальная обработка:
 * - settings: key вместо id
 * - user_call_status: user_id вместо id
 * - Обработка 401 Unauthorized
 */

window.AsgardDB = (function(){
  const DB_NAME = "asgard_crm";
  const DB_VERSION = 27;
  
  // Кэш для уменьшения запросов
  const cache = new Map();
  const CACHE_TTL = 30000; // 30 секунд
  // Таблицы, на которые сервер ответил 403 — не долбим API до конца сессии
  // (SLA tick каждые 10 мин иначе спамит /api/data/tenders|estimates для ролей без доступа)
  const _forbiddenStores = new Set();
  
  // Получить токен авторизации
  function getToken() {
    return localStorage.getItem('asgard_token') || '';
  }
  
  // Заголовки для запросов
  function headers() {
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + getToken()
    };
  }
  
  // Базовый fetch с обработкой ошибок и retry
  async function apiFetch(url, options) {
    options = options || {};
    const isIdempotentRead = !options.method || options.method === 'GET' || (options.method === 'POST' && url.indexOf('/by-index') !== -1);
    const maxRetries = isIdempotentRead ? 2 : 0;
    const requestToken = getToken(); // capture token at request start
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        if (attempt > 0) await new Promise(r => setTimeout(r, 500 * attempt));
        const resp = await fetch(url, {
          method: options.method || 'GET',
          headers: Object.assign({}, headers(), options.headers || {}),
          body: options.body
        });

      // При 401 - проверяем не устарел ли запрос (race condition при логине)
      if (resp.status === 401) {
        const currentToken = getToken();
        if (currentToken && currentToken !== requestToken) {
          // Token changed since request started — stale 401, ignore
          console.warn('[AsgardDB] Stale 401 (token refreshed), ignoring:', url);
          return null;
        }
        console.warn('[AsgardDB] Unauthorized:', url);
        localStorage.removeItem('asgard_token');
        localStorage.removeItem('asgard_user');
        if (location.hash !== '#/login' && location.hash !== '#/welcome' && location.hash !== '#/register') {
          if (window.AsgardUI && AsgardUI.toast) AsgardUI.toast('Сессия истекла', 'Войдите в систему заново', 'err');
          location.hash = '#/login';
        }
        return null;
      }
      
      // При 404 - возвращаем null
      if (resp.status === 404) {
        return null;
      }

      // При 403 — нет доступа, тихо вернуть null (без retry) + запомнить store
      if (resp.status === 403) {
        try {
          var m403 = String(url || '').match(/\/api\/data\/([a-z0-9_]+)/i);
          if (m403 && m403[1]) _forbiddenStores.add(m403[1].toLowerCase());
        } catch (_) {}
        return null;
      }

      // При 429 — rate limit, тихо вернуть null
      if (resp.status === 429) {
        console.warn('[AsgardDB] Rate limited:', url);
        return null;
      }

      // ── 409 на notifications — это НЕ ошибка (дефект 17.11.2026) ────────
      // У таблицы есть уникальный индекс `notifications_dedup_key_uniq`, и
      // повторная вставка того же уведомления честно отбивается 409. Для
      // потребителя это «уже есть» = успех, а не сбой: раньше сыпалось
      // `console.warn` и исключение, sla.js не пополнял кэш ключей, и тик
      // уведомлений зацикливался — 16 639 строк, шторм 409 каждые 30 с.
      if (resp.status === 409 && /\/api\/data\/notifications(\?|$)/.test(String(url || ''))) {
        return null;
      }

      if (!resp.ok) {
        const err = await resp.json().catch(function() { return { error: 'Network error' }; });
        // Код и статус ОБЯЗАТЕЛЬНО переносим в Error. Раньше создавался
        // голый `new Error(err.error)`, и `e.code` был undefined — поэтому
        // обработчики вида `if (e.code === 'office_not_confirmed')` в
        // office_schedule.js:903 (а также CHECKLIST_INCOMPLETE в
        // rp_review_modal.js и PBX_BUSY в huginn_ting.js) не срабатывали
        // НИКОГДА: пользователь видел сырое «office_not_confirmed» вместо
        // понятного «СКУД не зафиксировал вход» (прод 13.11.2026).
        const e = new Error(err.error || err.message || 'API Error');
        e.code = err.code || err.error || null;
        e.status = resp.status;
        e.body = err;
        throw e;
      }
      
      return await resp.json();
    } catch(e) {
      lastError = e;
      if (attempt < maxRetries) {
        console.warn('[AsgardDB] Retry ' + (attempt+1) + '/' + maxRetries + ':', url);
        continue;
      }
      console.warn('[AsgardDB] API Error:', e.message, url);
      throw e;
    }
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // СПЕЦИАЛЬНЫЕ МЕТОДЫ ДЛЯ SETTINGS
  // ─────────────────────────────────────────────────────────────────────────────
  
  async function getSettings(key) {
    try {
      const resp = await fetch('/api/settings/' + key, { headers: headers() });
      if (resp.status === 401 || resp.status === 404) return null;
      if (!resp.ok) return null;
      const data = await resp.json();
      return data.setting || data.value || data;
    } catch(e) {
      return null;
    }
  }
  
  /**
   * getSettingValue(key) — ЗНАЧЕНИЕ настройки в том виде, в каком его отдаёт API.
   *
   * getSettings() возвращает уже разобранное значение (`data.setting || data.value || data`),
   * а НЕ строку с полем `value_json`. Обращаться после него к `.value_json` бессмысленно:
   * поле всегда undefined → `parseFloat(undefined)` → NaN → настройка молча игнорируется.
   * Именно так модалка «С какой суммой подались?» показывала НДС 20 % из карточки
   * (tenders.vat_pct DEFAULT 20) вместо 22 % из настроек (найдено 21.09.2026).
   *
   * Возвращает число, если значение числовое, иначе строку/объект/null.
   */
  async function getSettingValue(key) {
    const stored = await getSettings(key);
    return unwrapSettingValue(stored);
  }

  /**
   * Разворачивает запись настройки в её значение. Понимает обе формы:
   *  - строка из БД/IDB: { key, value_json: '22' }
   *  - ответ API/AsgardDB.get: 22 (число) | '22' | { value: 22 } | { setting: {...} }
   */
  function unwrapSettingValue(stored) {
    let v = stored;
    for (let i = 0; i < 4; i++) {
      if (v == null) return null;
      if (typeof v === 'object') {
        if ('value_json' in v && v.value_json != null) { v = v.value_json; continue; }
        if ('value' in v && v.value != null) { v = v.value; continue; }
        if ('setting' in v && v.setting != null) { v = v.setting; continue; }
        return v;
      }
      // Строка: либо JSON-обёртка, либо «сырое» значение ('22', '"22"', '{"value":22}').
      if (typeof v === 'string') {
        const t = v.trim();
        if (!t) return '';
        try {
          const parsed = JSON.parse(t);
          if (parsed !== v) { v = parsed; continue; }
        } catch (_) { /* не JSON — обычное значение */ }
        return t;
      }
      return v; // число/булево
    }
    return v;
  }

  /**
   * Число из настройки. `null`, если значение не число или вне [min, max].
   * Нужен там, где важен приоритет настройки (например, ставка НДС): вызывающий
   * должен явно отличать «настройка есть» от «настройки нет».
   */
  async function getSettingNumber(key, { min = -Infinity, max = Infinity } = {}) {
    const raw = await getSettingValue(key);
    if (raw == null || raw === '') return null;
    const n = typeof raw === 'number' ? raw : parseFloat(String(raw).replace(/\s/g, '').replace(',', '.'));
    if (!Number.isFinite(n) || n < min || n > max) return null;
    return n;
  }

  async function putSettings(val) {
    const key = val.key;
    if (!key) throw new Error('settings требует key');
    
    try {
      const resp = await fetch('/api/settings/' + key, {
        method: 'PUT',
        headers: headers(),
        body: JSON.stringify({ value: val.value !== undefined ? val.value : val })
      });
      if (resp.ok) {
        clearCache('settings');
        return key;
      }
      // Если PUT не сработал - пробуем через data API
      const resp2 = await fetch('/api/data/settings', {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ key: key, value_json: JSON.stringify(val.value !== undefined ? val.value : val) })
      });
      if (resp2.ok) {
        clearCache('settings');
        return key;
      }
      // Тихо игнорируем ошибку - настройки не критичны
      console.warn('[AsgardDB] putSettings failed for:', key);
      return key;
    } catch(e) {
      console.warn('[AsgardDB] putSettings error:', key, e.message);
      return key; // Не бросаем ошибку
    }
  }
  
  async function getAllSettings() {
    try {
      const resp = await fetch('/api/settings', { headers: headers() });
      if (resp.status === 401) return [];
      if (!resp.ok) return [];
      const data = await resp.json();
      return data.settings || [];
    } catch(e) {
      return [];
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // СПЕЦИАЛЬНЫЕ МЕТОДЫ ДЛЯ USER_CALL_STATUS
  // ─────────────────────────────────────────────────────────────────────────────
  
  /* perf: cached call status — reuse getAll cache */
  async function getUserCallStatus(userId) {
    try {
      const items = await all('user_call_status');
      return items.find(function(x) { return x.user_id == userId; }) || null;
    } catch(e) {
      return null;
    }
  }
  
  async function putUserCallStatus(val) {
    const userId = val.user_id;
    if (!userId) throw new Error('user_call_status требует user_id');
    
    try {
      const existing = await getUserCallStatus(userId);
      
      if (existing && existing.id) {
        await apiFetch('/api/data/user_call_status/' + existing.id, {
          method: 'PUT',
          body: JSON.stringify(Object.assign({}, val, { id: existing.id }))
        });
      } else {
        await apiFetch('/api/data/user_call_status', {
          method: 'POST',
          body: JSON.stringify(val)
        });
      }
      
      clearCache('user_call_status');
      return userId;
    } catch(e) {
      console.error('[AsgardDB] putUserCallStatus error:', e);
      throw e;
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // ОСНОВНЫЕ МЕТОДЫ
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Получить одну запись по id
   */
  async function get(store, key) {
    if (!key) return null;
    
    // Специальная обработка settings
    if (store === 'settings') {
      return getSettings(key);
    }
    
    // Специальная обработка user_call_status
    if (store === 'user_call_status') {
      return getUserCallStatus(key);
    }
    
    // Проверяем кэш
    const cacheKey = store + ':' + key;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.time < CACHE_TTL) {
      return cached.data;
    }
    
    try {
      const data = await apiFetch('/api/data/' + store + '/' + key);
      if (!data) return null;
      
      // Кэшируем
      cache.set(cacheKey, { data: data.item, time: Date.now() });
      
      return data.item || null;
    } catch(e) {
      return null;
    }
  }
  
  // v8.8.0: IndexedDB offline cache
  var _idbCache = null;
  function getIDBCache() {
    if (_idbCache) return Promise.resolve(_idbCache);
    return new Promise(function(resolve) {
      try {
        var req = indexedDB.open('asgard_offline_cache', 1);
        req.onupgradeneeded = function(e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains('cache')) {
            db.createObjectStore('cache', { keyPath: 'key' });
          }
        };
        req.onsuccess = function(e) { _idbCache = e.target.result; resolve(_idbCache); };
        req.onerror = function() { resolve(null); };
      } catch(e) { resolve(null); }
    });
  }
  async function idbPut(key, data) {
    try {
      var db = await getIDBCache();
      if (!db) return;
      var tx = db.transaction('cache', 'readwrite');
      tx.objectStore('cache').put({ key: key, data: data, time: Date.now() });
    } catch(e) {}
  }
  async function idbGet(key) {
    try {
      var db = await getIDBCache();
      if (!db) return null;
      return new Promise(function(resolve) {
        var tx = db.transaction('cache', 'readonly');
        var req = tx.objectStore('cache').get(key);
        req.onsuccess = function() {
          var r = req.result;
          if (r && Date.now() - r.time < 300000) resolve(r.data); // 5 min TTL
          else resolve(null);
        };
        req.onerror = function() { resolve(null); };
      });
    } catch(e) { return null; }
  }

  /**
   * Получить все записи
   */
  async function all(store) {
    // Специальная обработка settings
    if (store === 'settings') {
      return getAllSettings();
    }

    if (_forbiddenStores.has(String(store || '').toLowerCase())) {
      return [];
    }
    // Проверяем кэш
    const cacheKey = store + ':all';
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.time < CACHE_TTL) {
      return cached.data;
    }
    
    try {
      const data = await apiFetch('/api/data/' + store + '?limit=10000');

      // Если null (401/404) - возвращаем пустой массив
      if (!data) return [];

      const items = data[store] || [];
      
      // Кэшируем
      cache.set(cacheKey, { data: items, time: Date.now() });
      
      return items;
    } catch(e) {
      console.warn('[AsgardDB] all() error:', store, e.message || e);
      return [];
    }
  }
  
  // Алиас для all
  const getAll = all;

  /** Публичный признак: сервер ответил 403 на эту таблицу (нет прав). */
  function isForbidden(store) {
    return _forbiddenStores.has(String(store || '').toLowerCase());
  }
  
  /**
   * Добавить запись (INSERT)
   */
  async function add(store, val) {
    // Специальная обработка settings
    if (store === 'settings') {
      return putSettings(val);
    }
    
    // Специальная обработка user_call_status
    if (store === 'user_call_status') {
      return putUserCallStatus(val);
    }
    
    try {
      const data = await apiFetch('/api/data/' + store, {
        method: 'POST',
        body: JSON.stringify(val)
      });
      
      if (!data) return null;
      
      // Очищаем кэш
      clearCache(store);
      
      return data.id || (data.item && data.item.id);
    } catch(e) {
      console.warn('[AsgardDB] add() error:', store, e.message || e);
      throw e;
    }
  }
  
  /**
   * Обновить или вставить запись (UPSERT)
   */
  async function put(store, val) {
    // Специальная обработка settings
    if (store === 'settings') {
      return putSettings(val);
    }
    
    // Специальная обработка user_call_status
    if (store === 'user_call_status') {
      return putUserCallStatus(val);
    }
    
    try {
      let data;

      if (val.id) {
        // UPDATE
        data = await apiFetch('/api/data/' + store + '/' + val.id, {
          method: 'PUT',
          body: JSON.stringify(val)
        });
      } else {
        // INSERT
        data = await apiFetch('/api/data/' + store, {
          method: 'POST',
          body: JSON.stringify(val)
        });
      }
      
      if (!data) return val.id || null;
      
      // Очищаем кэш
      clearCache(store);
      
      return data.id || (data.item && data.item.id) || val.id;
    } catch(e) {
      console.warn('[AsgardDB] put() error:', store, e.message || e);
      throw e;
    }
  }
  
  /**
   * Удалить запись
   */
  async function del(store, key) {
    try {
      await apiFetch('/api/data/' + store + '/' + key, {
        method: 'DELETE'
      });
      
      // Очищаем кэш
      clearCache(store);
      
      return true;
    } catch(e) {
      console.warn('[AsgardDB] del() error:', store, key, e.message || e);
      return false;
    }
  }
  
  /**
   * Поиск по индексу
   */
  async function byIndex(store, indexName, value) {
    try {
      const data = await apiFetch('/api/data/' + store + '/by-index', {
        method: 'POST',
        body: JSON.stringify({ index: indexName, value: value })
      });
      
      if (!data) return [];
      let items = data.items || [];
      // Служебный OCR-кэш не должен светиться в UI (карточка тендера, approvals, docs pack)
      if (store === 'documents') {
        items = items.filter((d) => String(d && d.type || '') !== 'ocr-extract');
      }
      return items;
    } catch(e) {
      console.warn('[AsgardDB] byIndex() error:', store, indexName, e);
      return [];
    }
  }
  
  /**
   * Количество записей
   */
  async function count(store) {
    try {
      const data = await apiFetch('/api/data/' + store + '/count');
      if (!data) return 0;
      return data.count || 0;
    } catch(e) {
      return 0;
    }
  }
  
  /**
   * Список с фильтрацией
   */
  async function list(store, opts) {
    opts = opts || {};
    const limit = opts.limit || 50;
    const orderBy = opts.orderBy;
    const desc = opts.desc;

    try {
      let url = '/api/data/' + store + '?limit=' + limit;
      if (orderBy) url += '&orderBy=' + orderBy;
      if (desc) url += '&desc=true';
      
      const data = await apiFetch(url);
      if (!data) return [];
      return data[store] || [];
    } catch(e) {
      return [];
    }
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // ЭКСПОРТ/ИМПОРТ (для совместимости)
  // ─────────────────────────────────────────────────────────────────────────────

  async function exportJSON() {
    const STORES = [
      'users', 'settings', 'tenders', 'estimates', 'works',
      'customers', 'staff', 'notifications', 'audit_log'
    ];

    const out = { 
      __meta: { 
        exported_at: new Date().toISOString(), 
        db: DB_NAME, 
        version: DB_VERSION,
        source: 'server'
      } 
    };
    
    for (let i = 0; i < STORES.length; i++) {
      const s = STORES[i];
      try {
        out[s] = await all(s);
      } catch(e) {
        out[s] = [];
      }
    }
    
    return out;
  }
  
  async function importJSON(payload, opts) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Некорректный файл импорта');
    }
    
    console.warn('[AsgardDB] importJSON не реализован для серверной версии');
    return true;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // УПРАВЛЕНИЕ КЭШЕМ
  // ─────────────────────────────────────────────────────────────────────────────
  
  function clearCache(store) {
    if (store) {
      for (const key of cache.keys()) {
        if (key.indexOf(store + ':') === 0) {
          cache.delete(key);
        }
      }
    } else {
      cache.clear();
    }
  }
  
  // Очищаем кэш периодически
  setInterval(function() {
    const now = Date.now();
    for (const entry of cache.entries()) {
      if (now - entry[1].time > CACHE_TTL * 2) {
        cache.delete(entry[0]);
      }
    }
  }, 60000);
  
  // ─────────────────────────────────────────────────────────────────────────────
  // ЗАГЛУШКИ ДЛЯ СОВМЕСТИМОСТИ
  // ─────────────────────────────────────────────────────────────────────────────
  
  function open() {
    return Promise.resolve(true);
  }
  
  const STORES = {
    users: { keyPath: "id" },
    settings: { keyPath: "key" },
    tenders: { keyPath: "id" },
    estimates: { keyPath: "id" },
    works: { keyPath: "id" },
    work_expenses: { keyPath: "id" },
    office_expenses: { keyPath: "id" },
    correspondence: { keyPath: "id" },
    travel_expenses: { keyPath: "id" },
    incomes: { keyPath: "id" },
    calendar_events: { keyPath: "id" },
    contracts: { keyPath: "id" },
    seals: { keyPath: "id" },
    seal_transfers: { keyPath: "id" },
    employee_permits: { keyPath: "id" },
    bonus_requests: { keyPath: "id" },
    chats: { keyPath: "id" },
    chat_messages: { keyPath: "id" },
    bank_rules: { keyPath: "id" },
    customers: { keyPath: "id" },
    staff: { keyPath: "id" },
    staff_plan: { keyPath: "id" },
    employees: { keyPath: "id" },
    employee_reviews: { keyPath: "id" },
    staff_requests: { keyPath: "id" },
    staff_request_messages: { keyPath: "id", indices: [{ name: "staff_request_id", keyPath: "staff_request_id" }] },
    staff_replacements: { keyPath: "id", indices: [{ name: "staff_request_id", keyPath: "staff_request_id" }] },
    documents: { keyPath: "id" },
    audit_log: { keyPath: "id" },
    notifications: { keyPath: "id" },
    user_call_status: { keyPath: "user_id" },
    sync_meta: { keyPath: "table_name" },
    hr_requests: { keyPath: "id" },
    meetings: { keyPath: "id" },
    meeting_participants: { keyPath: "id" },
    meeting_minutes: { keyPath: "id" }
  };
  
  return {
    open: open,
    get: get,
    getSettingValue: getSettingValue,
    getSettingNumber: getSettingNumber,
    all: all,
    getAll: getAll,
    isForbidden: isForbidden,
    add: add,
    put: put,
    del: del,
    delete: del,
    byIndex: byIndex,
    count: count,
    list: list,
    exportJSON: exportJSON,
    importJSON: importJSON,
    clearCache: clearCache,
    STORES: STORES,
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION
  };
})();
