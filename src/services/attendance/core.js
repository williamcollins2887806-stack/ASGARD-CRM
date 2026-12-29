'use strict';

/**
 * Attendance 3.0 — общие механики модуля.
 *
 * Здесь нет HTTP и нет SQL-запросов «на месте»: только чистые функции и
 * операции с БД, которые вызываются из роутов. Так их можно тестировать
 * без поднятия Fastify, а логика (PRF, геозона, окно дублей) не расползается
 * по обработчикам.
 *
 * Решения, на которые опирается код:
 *   ADR-2 — model_id обязателен, модели не смешиваются;
 *   ADR-3 — сырой журнал отдельно от табеля;
 *   ADR-5 — seed на объект и сутки, PRF детерминирован офлайн;
 *   ADR-8 — единые имена геополей.
 */

const crypto = require('crypto');

// ─────────────────────────────────────────────────────────────────────────────
// Геозона
// ─────────────────────────────────────────────────────────────────────────────

const EARTH_RADIUS_M = 6371000;

/**
 * Расстояние по Haversine, метры.
 *
 * Почему Haversine, а не «просто разница координат»: на широте Кирова
 * (≈58°) градус долготы почти вдвое короче градуса широты. Прямоугольная
 * оценка дала бы ошибку до 40%, и человек «в 90 метрах» считался бы внутри
 * стометровой зоны.
 */
function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(EARTH_RADIUS_M * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/** Точность GPS, выше которой отметку нельзя считать надёжной. */
const DEFAULT_ACCURACY_LIMIT_M = 100;

/**
 * Валидная точка центра геозоны.
 *
 * (0, 0) — Гвинейский залив в Атлантике, а не объект в России. Такая точка
 * означает незаполненную форму/пустые поля (Number('') === 0), и карта
 * уезжает в океан. Поэтому нулевую точку и выход за диапазон широт/долгот
 * считаем ошибкой ввода, а не координатами.
 */
function isValidGeofencePoint(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return false;
  if (lat === 0 && lng === 0) return false;
  return true;
}

/**
 * Вердикт геозоны. Считается ТОЛЬКО на сервере: клиенту не верим.
 *
 * Порядок проверок важен:
 *   1. нет зоны у объекта → no_geofence (это не вина рабочего);
 *   2. нет координат → no_coords;
 *   3. mock → mock (подозрение на подмену, независимо от расстояния);
 *   4. плохая точность → low_accuracy (даже если формально внутри);
 *   5. иначе inside / outside.
 */
function geoVerdict({ geofence, lat, lng, accuracy, mockLocation, accuracyLimit }) {
  if (!geofence) return { verdict: 'no_geofence', distance: null };
  if (!isValidGeofencePoint(Number(geofence.lat), Number(geofence.lng))) {
    // Зона записана в старую нулевую точку (0, 0): это не геозона объекта,
    // а незаполненная форма. Не считаем людей «вне зоны» из-за этого.
    return { verdict: 'no_geofence', distance: null };
  }
  if (lat === null || lat === undefined || lng === null || lng === undefined) {
    return { verdict: 'no_coords', distance: null };
  }
  if (mockLocation) {
    return {
      verdict: 'mock',
      distance: haversineMeters(geofence.lat, geofence.lng, lat, lng),
    };
  }

  const distance = haversineMeters(geofence.lat, geofence.lng, lat, lng);
  const limit = accuracyLimit || DEFAULT_ACCURACY_LIMIT_M;
  const acc = accuracy === null || accuracy === undefined ? null : Number(accuracy);

  if (acc !== null && Number.isFinite(acc) && acc > limit) {
    return { verdict: 'low_accuracy', distance };
  }
  return { verdict: distance <= Number(geofence.radius_m) ? 'inside' : 'outside', distance };
}

// ─────────────────────────────────────────────────────────────────────────────
// Алкотест: детерминированная жеребьёвка (ADR-5)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * PRF: надо ли тестировать именно эту отметку.
 *
 * Детерминированность важнее «случайности»: планшет и телефон должны получить
 * ОДИН ответ на одни и те же данные, иначе мастер и рабочий видят разное.
 *
 * Считаем HMAC-SHA256 от (date|work_id|counter) на ключе seed и берём первые
 * 4 байта как uint32. Модуль every_n даёт ~1/10. Возможны два срабатывания
 * подряд — это нормально и не является ошибкой.
 */
function alcoRequired({ seed, date, workId, counter, everyN = 10 }) {
  const msg = `${date}|${workId}|${counter}`;
  const digest = crypto.createHmac('sha256', seed).update(msg).digest();
  const value = digest.readUInt32BE(0);
  return {
    required: value % everyN === 0,
    value,
    bucket: value % everyN,
    counter,
  };
}

/**
 * Подпись seed: устройство проверяет, что seed выдан сервером.
 *
 * Подписываем не сам seed (он в шифротексте), а его параметры: объект, дату,
 * размер шага и базовый счётчик. Этого достаточно, чтобы подделанный seed
 * не совпал по подписи.
 */
function seedSignature({ workId, date, everyN, baseCounter, secret }) {
  const msg = `${workId}|${date}|${everyN}|${baseCounter}`;
  return crypto.createHmac('sha256', secret || process.env.ATTENDANCE_ALCO_SECRET || 'asgard-alco')
    .update(msg)
    .digest('hex');
}

/** Шифрование seed для хранения: AES-256-GCM, ключ из окружения. */
function encryptSeed(plainHex, secret) {
  const keySource = secret || process.env.ATTENDANCE_ALCO_KEY || null;
  if (!keySource) {
    throw new Error(
      'Не задан ATTENDANCE_ALCO_KEY: seed нельзя хранить в открытом виде, ' +
      'иначе очередь тестов предсказуема.'
    );
  }
  const key = crypto.createHash('sha256').update(keySource).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(plainHex, 'hex')), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

function decryptSeed(blob, secret) {
  const keySource = secret || process.env.ATTENDANCE_ALCO_KEY;
  if (!keySource) throw new Error('Не задан ATTENDANCE_ALCO_KEY');
  const key = crypto.createHash('sha256').update(keySource).digest();
  const buf = Buffer.from(blob);
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('hex');
}

/**
 * Fallback без seed (ADR-5): тестировать первых K работников.
 *
 * Молча пропускать тест нельзя — это прямо запрещено разделом 10 архитектуры.
 * Поэтому при отсутствии seed возвращаем явный признак fallback, а решение
 * «кого именно» принимает вызывающий код по порядку допуска.
 */
const FALLBACK_FIRST_K = Number(process.env.ATTENDANCE_ALCO_FALLBACK_K || 3);

// ─────────────────────────────────────────────────────────────────────────────
// Окно «за день» для поиска дублей
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Границы суток в заданной таймзоне.
 *
 * Почему не `captured_at::date`: приведение timestamptz к date зависит от
 * TimeZone сессии, поэтому в индексе запрещено (Postgres требует IMMUTABLE),
 * а в запросах даёт разный ответ в зависимости от соединения. Считаем границы
 * явно в смещении объекта, а в SQL сравниваем диапазоном.
 */
function dayWindow(dateStr, tzOffsetMinutes = 180) {
  const base = new Date(`${dateStr}T00:00:00Z`);
  const shiftMs = tzOffsetMinutes * 60 * 1000;
  const from = new Date(base.getTime() - shiftMs);
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  return { from, to };
}

function isoDate(d = new Date(), tzOffsetMinutes = 180) {
  const shifted = new Date(d.getTime() + tzOffsetMinutes * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

// ─────────────────────────────────────────────────────────────────────────────
// Работа с ядром лиц (Python, ADR-1)
// ─────────────────────────────────────────────────────────────────────────────

const FACE_BASE = process.env.FACE_API_URL || 'http://127.0.0.1:3301';
const FACE_TOKEN = process.env.FACE_INTERNAL_TOKEN || '';

/**
 * Префикс API ядра.
 *
 * ВАЖНО: nginx снимает `/face/api/` при проксировании наружу, но Fastify
 * ходит в ядро НАПРЯМУЮ (127.0.0.1:3301), где uvicorn монтирует роутер в
 * корень. Поэтому здесь пустой префикс.
 *
 * Проверено 26.11.2026: с `/face/api/v1` health показывал face_service=false —
 * путь давал 404, а не 401, то есть запрос даже не доходил до ядра.
 */
const FACE_PREFIX = process.env.FACE_API_PREFIX || '';

/**
 * Запрос в Python-ядро. Ядро — единственное место, где считаются эмбеддинги.
 *
 * Таймаут 20 с: R50 на CPU считает кадр 0.3-2 с, но очередь из нескольких
 * кадров при enroll может занять больше. Дольше — лучше явная ошибка, чем
 * подвисший планшет у камеры.
 */
async function faceRequest(path, { method = 'POST', body, timeoutMs = 20000 } = {}) {
  if (!FACE_TOKEN) {
    const err = new Error('face_service_not_configured');
    err.code = 'FACE_NOT_CONFIGURED';
    throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${FACE_BASE}${FACE_PREFIX}${path}`, {
      method,
      headers: { 'X-Attendance-Token': FACE_TOKEN },
      body,
      signal: controller.signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch (_) {
      data = { raw: text };
    }
    if (!res.ok) {
      const err = new Error(`face_service_${res.status}`);
      err.code = 'FACE_HTTP_ERROR';
      err.status = res.status;
      err.detail = data;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** Какие модели реально лежат в ядре (для сверки model_id, ADR-2). */
async function faceModels() {
  return faceRequest('/models', { method: 'GET', timeoutMs: 5000 });
}

// ─────────────────────────────────────────────────────────────────────────────
// Порог и margin
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Пороги решения. Дефолты — из откалиброванных значений ядра.
 *
 * Планшетная mbf даёт более «сжатые» скоры, поэтому порог ниже. Это не
 * подгонка под желаемый результат: значения приходят из seed-значений
 * ModelSpec и меняются только через калибровку на своих людях.
 */
const THRESHOLDS = {
  'arcface-r50-112': { threshold: 0.42, margin: 0.08 },
  'arcface-mbf-112': { threshold: 0.38, margin: 0.07 },
};

function thresholdsFor(modelId) {
  return THRESHOLDS[modelId] || { threshold: 0.42, margin: 0.08 };
}

// ─────────────────────────────────────────────────────────────────────────────
// Векторы
// ─────────────────────────────────────────────────────────────────────────────

/** float32-вектор → Buffer для BYTEA. */
function vectorToBuffer(arr) {
  const f = Float32Array.from(arr);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

/** Buffer из BYTEA → Float32Array. */
function bufferToVector(buf) {
  const b = Buffer.from(buf);
  return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
}

/** Косинус между L2-нормализованными векторами = скалярное произведение. */
function cosine(a, b) {
  let s = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    s += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return s / Math.sqrt(na * nb);
}

module.exports = {
  EARTH_RADIUS_M,
  DEFAULT_ACCURACY_LIMIT_M,
  FALLBACK_FIRST_K,
  THRESHOLDS,
  haversineMeters,
  isValidGeofencePoint,
  geoVerdict,
  alcoRequired,
  seedSignature,
  encryptSeed,
  decryptSeed,
  dayWindow,
  isoDate,
  faceRequest,
  faceModels,
  thresholdsFor,
  vectorToBuffer,
  bufferToVector,
  cosine,
};
