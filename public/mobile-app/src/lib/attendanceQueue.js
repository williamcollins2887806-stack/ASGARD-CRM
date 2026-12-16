/**
 * Attendance 3.0 — офлайн-очередь отметок для телефона рабочего.
 *
 * Опорные решения:
 *   ADR-3  — отправляем сырые доказательства, не «принятые часы»;
 *   раздел 19 архитектуры — события не теряются без сети;
 *   раздел 12 — повторная отправка того же client_uuid не создаёт дубль.
 *
 * Хранилище — IndexedDB. Почему не localStorage: там ~5 МБ и синхронный API,
 * который блокирует UI во время записи, а нам нужно класть кадры (base64).
 *
 * Очередь ПЕРЕЖИВАЕТ перезапуск: это не кэш, а неотправленные доказательства.
 */

const DB_NAME = 'asgard-attendance';
const DB_VERSION = 1;
const STORE_QUEUE = 'marks';
const STORE_META = 'meta';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB недоступен'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_QUEUE)) {
        const store = db.createObjectStore(STORE_QUEUE, { keyPath: 'client_uuid' });
        // Индекс по состоянию: флушер выбирает только неотправленные,
        // не сканируя всю очередь.
        store.createIndex('status', 'status', { unique: false });
        store.createIndex('created_at', 'created_at', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Не удалось открыть IndexedDB'));
  });
  return dbPromise;
}

function tx(storeName, mode) {
  return openDb().then((db) => db.transaction(storeName, mode).objectStore(storeName));
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** UUIDv4. crypto.randomUUID есть не везде в старых WebView. */
export function newClientUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Положить отметку в очередь.
 *
 * Статус сразу `local_pending` — и НИКОГДА не показываем рабочему «принято»,
 * пока сервер не ответил. Это прямое требование раздела 28 архитектуры.
 */
export async function enqueueMark(mark) {
  const store = await tx(STORE_QUEUE, 'readwrite');
  const record = {
    client_uuid: mark.client_uuid || newClientUuid(),
    status: 'local_pending',
    attempts: 0,
    created_at: Date.now(),
    last_error: null,
    server_status: null,
    ...mark,
  };
  await reqToPromise(store.put(record));
  return record;
}

/** Все записи очереди (для индикатора и отладки). */
export async function listMarks() {
  const store = await tx(STORE_QUEUE, 'readonly');
  return reqToPromise(store.getAll());
}

/** Только то, что ещё не подтверждено сервером. */
export async function pendingMarks() {
  const all = await listMarks();
  return all.filter((m) => m.status === 'local_pending' || m.status === 'sync_error');
}

/** Сколько не отправлено — для индикатора «очередь N». */
export async function queueCount() {
  try {
    return (await pendingMarks()).length;
  } catch (_) {
    return 0;
  }
}

/**
 * Отметить результат отправки.
 *
 * `verdict` — ответ сервера по этой записи. Храним и его, и локальный статус:
 * расхождение (локально MATCH, сервер PENDING_VERIFICATION) — это норма,
 * и оно должно быть видно, а не затираться «успехом».
 */
export async function updateMark(clientUuid, patch) {
  const store = await tx(STORE_QUEUE, 'readwrite');
  const existing = await reqToPromise(store.get(clientUuid));
  if (!existing) return null;
  const merged = { ...existing, ...patch, updated_at: Date.now() };
  await reqToPromise(store.put(merged));
  return merged;
}

export async function removeMark(clientUuid) {
  const store = await tx(STORE_QUEUE, 'readwrite');
  await reqToPromise(store.delete(clientUuid));
}

/** Метаданные: последняя синхронизация, состав, seed. */
export async function setMeta(key, value) {
  const store = await tx(STORE_META, 'readwrite');
  await reqToPromise(store.put({ key, value, at: Date.now() }));
}

export async function getMeta(key) {
  const store = await tx(STORE_META, 'readonly');
  const row = await reqToPromise(store.get(key));
  return row ? row.value : null;
}

/**
 * Отправить очередь на сервер.
 *
 * Курсор `after` двигаем только по подтверждённым записям. Иначе одна «плохая»
 * запись (например, «не в бригаде») вечно блокировала бы отправку следующих —
 * классическая ошибка, из-за которой очередь «залипает» на объекте.
 *
 * `post` — функция запроса (позволяет подменить в тестах).
 */
export async function flushQueue({ post, batchSize = 20 } = {}) {
  const pending = await pendingMarks();
  if (!pending.length) return { sent: 0, confirmed: 0, results: [] };

  const send = post || defaultPost;
  const results = [];
  let confirmed = 0;

  for (let i = 0; i < pending.length; i += batchSize) {
    const chunk = pending.slice(i, i + batchSize);
    const payload = chunk.map((m) => {
      const { status, attempts, last_error, server_status, created_at, updated_at, ...wire } = m;
      return wire;
    });

    let response;
    try {
      response = await send('/api/attendance/marks/batch', { marks: payload });
    } catch (e) {
      // Сеть недоступна: не удаляем, увеличиваем attempts и уходим.
      for (const m of chunk) {
        await updateMark(m.client_uuid, {
          attempts: (m.attempts || 0) + 1,
          last_error: e.message || 'network_error',
        });
      }
      return { sent: chunk.length, confirmed, results, offline: true, error: e.message };
    }

    const byUuid = new Map((response.results || []).map((r) => [r.client_uuid, r]));
    for (const m of chunk) {
      const verdict = byUuid.get(m.client_uuid);
      if (!verdict) {
        // Сервер не ответил по записи — оставляем в очереди, повторим.
        await updateMark(m.client_uuid, {
          attempts: (m.attempts || 0) + 1,
          last_error: 'no_verdict',
        });
        continue;
      }
      // Сервер ответил — запись больше не «неотправленная», независимо от
      // того, accepted она или needs_review. Разбор — дело очереди разбора,
      // а не повторной отправки.
      await updateMark(m.client_uuid, {
        status: 'sent',
        server_status: verdict.status,
        server_error_code: verdict.error_code || null,
        server_reason: verdict.reason || null,
        attempts: (m.attempts || 0) + 1,
        last_error: null,
      });
      confirmed += 1;
      results.push(verdict);
    }
  }

  return { sent: pending.length, confirmed, results };
}

/** Реальный POST с токеном рабочего. */
async function defaultPost(path, body) {
  const token = localStorage.getItem('field_token');
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status}${text ? ': ' + text.slice(0, 120) : ''}`);
  }
  return res.json();
}

/**
 * Автоматическая отправка при появлении сети.
 *
 * Возвращает функцию отписки. Повторные вызовы не плодят обработчики —
 * это важно на мобильном, где браузер может кидать `online` пачками.
 */
export function startAutoFlush(onResult) {
  let running = false;
  let stopped = false;

  const run = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const r = await flushQueue();
      if (onResult) onResult(r);
    } catch (_) { /* тихо: очередь останется */ }
    finally { running = false; }
  };

  const handler = () => { run(); };
  window.addEventListener('online', handler);
  // Пробуем сразу: сеть могла появиться, пока приложение было свернуто.
  run();

  return () => {
    stopped = true;
    window.removeEventListener('online', handler);
  };
}
