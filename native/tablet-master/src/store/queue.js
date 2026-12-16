/**
 * Локальная очередь отметок планшета.
 *
 * В APK это SQLite через Capacitor (этап 9 плана). В вебе — IndexedDB:
 * тот же контракт, другое хранилище. Поэтому интерфейс один, и замена
 * хранилища не трогает вызывающий код.
 *
 * Почему не localStorage: кадры base64 по 100-200 КБ, лимит ~5 МБ и
 * синхронный API блокируют UI.
 */

const DB_NAME = 'asgard-tablet';
const STORE = 'marks';
const VERSION = 1;

let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB недоступен')); return; }
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: 'client_uuid' });
        s.createIndex('status', 'status');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function store(mode) {
  const db = await open();
  return db.transaction(STORE, mode).objectStore(STORE);
}

const wrap = (req) => new Promise((res, rej) => {
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
});

/** Поставить отметку в очередь. Статус сразу local_pending. */
export async function enqueue(mark) {
  const s = await store('readwrite');
  const record = {
    ...mark,
    client_uuid: mark.client_uuid || crypto.randomUUID(),
    status: 'local_pending',
    created_at: Date.now(),
    attempts: 0,
  };
  await wrap(s.put(record));
  return record;
}

export async function all() {
  const s = await store('readonly');
  return wrap(s.getAll());
}

/** Сколько не отправлено — для индикатора. */
export async function count() {
  try {
    const items = await all();
    return items.filter((m) => m.status === 'local_pending' || m.status === 'sync_error').length;
  } catch (_) {
    return 0;
  }
}

export async function pending() {
  const items = await all();
  return items.filter((m) => m.status === 'local_pending' || m.status === 'sync_error');
}

export async function markSent(clientUuid, serverStatus, serverReason) {
  const s = await store('readwrite');
  const existing = await wrap(s.get(clientUuid));
  if (!existing) return null;
  const merged = {
    ...existing,
    status: 'sent',
    server_status: serverStatus || null,
    server_reason: serverReason || null,
    sent_at: Date.now(),
  };
  await wrap(s.put(merged));
  return merged;
}

/**
 * Отправить очередь.
 *
 * После ответа сервера запись считается «отправленной», даже если вердикт
 * needs_review: это уже дело очереди разбора, а не повторной отправки.
 * Иначе «плохая» запись вечно блокировала бы отправку следующих.
 */
export async function flush(post) {
  const items = await pending();
  if (!items.length) return { sent: 0, confirmed: 0 };

  const chunk = items.map(({ status, attempts, created_at, ...wire }) => wire);
  try {
    const r = await post('/api/attendance/marks/batch', { marks: chunk });
    const byUuid = new Map((r.results || []).map((x) => [x.client_uuid, x]));
    let confirmed = 0;
    for (const item of items) {
      const verdict = byUuid.get(item.client_uuid);
      if (verdict) {
        await markSent(item.client_uuid, verdict.status, verdict.reason);
        confirmed += 1;
      }
    }
    return { sent: items.length, confirmed };
  } catch (e) {
    return { sent: items.length, confirmed: 0, error: e.message };
  }
}
