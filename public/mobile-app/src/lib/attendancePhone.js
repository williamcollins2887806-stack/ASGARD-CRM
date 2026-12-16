/**
 * Attendance 3.0 — механика выхода на смену для телефона рабочего.
 *
 * Что здесь есть и чего нет:
 *   ✅ геолокация из последней позиции (без долгого hot-fix);
 *   ✅ проверка геозоны на КЛИЕНТЕ только для подсказки, вердикт — серверный;
 *   ✅ кадр с камеры → отправка на серверное распознавание;
 *   ✅ очередь IndexedDB, статусы «сохранено локально» ≠ «принято»;
 *   ✅ согласие 152-ФЗ до создания шаблона.
 *
 *   ❌ локальная нейросеть: в вебе её нет, распознавание серверное.
 *      Это ограничение веб-версии, зафиксировано в ADR-9. В APK планшета
 *      модель считается локально через нативный плагин.
 *
 * Визуал компонентов НЕ меняется: модуль отдаёт данные и статусы, а рисует их
 * существующий FieldShift / Banner, чтобы рабочий не заметил подмены.
 */

import { enqueueMark, newClientUuid, queueCount } from './attendanceQueue';

const TZ_OFFSET_MIN = 180;

/** Локальная дата YYYY-MM-DD с учётом смещения объекта. */
export function localDate(d = new Date()) {
  const shifted = new Date(d.getTime() + TZ_OFFSET_MIN * 60 * 1000);
  return shifted.toISOString().slice(0, 10);
}

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/**
 * Позиция из последней известной точки.
 *
 * Почему не `enableHighAccuracy` + долгое ожидание: цель — 15 секунд на всю
 * отметку (раздел 21). Ждать точный фикс 8 секунд означает, что человек уже
 * ушёл к мастеру. Берём что есть, а точность отдаём на сервер: он сам решит,
 * достаточна ли она, и при плохой отправит РП.
 */
export function getPosition({ timeout = 5000, maximumAge = 60000 } = {}) {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      resolve({ ok: false, reason: 'no_geolocation' });
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({
        ok: true,
        lat: p.coords.latitude,
        lng: p.coords.longitude,
        accuracy: p.coords.accuracy,
        timestamp: p.timestamp,
        // Приблизительный признак подмены: координаты «идеальные» до метра
        // на мобильном GPS почти не встречаются.
        suspicious: p.coords.accuracy !== null && p.coords.accuracy < 1,
      }),
      (err) => resolve({
        ok: false,
        reason: err.code === 1 ? 'permission_denied' : 'unavailable',
        message: err.message,
      }),
      { enableHighAccuracy: false, timeout, maximumAge },
    );
  });
}

/**
 * Подсказка по геозоне для UI. Вердикт сервера может отличаться — и это
 * нормально: серверу доверяем, клиент показывает лишь «вы рядом / далеко».
 */
export function geoHint({ position, geofence }) {
  if (!position || !position.ok) {
    return { level: 'unknown', text: 'Координаты недоступны — отметку проверит РП', distance: null };
  }
  if (!geofence) {
    return { level: 'unknown', text: 'Зона объекта не настроена', distance: null };
  }
  const distance = haversine(geofence.lat, geofence.lng, position.lat, position.lng);
  const radius = Number(geofence.radius_m || 100);

  if (position.accuracy && position.accuracy > 100) {
    return {
      level: 'warn',
      text: `GPS неточный (±${Math.round(position.accuracy)} м) — проверка РП`,
      distance,
    };
  }
  if (distance <= radius) {
    return { level: 'ok', text: `На объекте · до центра ${distance} м`, distance };
  }
  return { level: 'warn', text: `Вне зоны на ${distance - radius} м — проверка РП`, distance };
}

/**
 * Снять кадр с камеры в base64 (JPEG).
 *
 * Разрешение режем до 720 по длинной стороне: серверу для распознавания этого
 * достаточно, а кадр 4000px весит мегабайты и по мобильному интернету едет
 * секунды. Качество 0.82 — компромисс между весом и резкостью для гейтов.
 */
export function captureFrame({ maxSide = 720, quality = 0.82 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      reject(Object.assign(new Error('Камера недоступна'), { code: 'no_camera' }));
      return;
    }
    const video = document.createElement('video');
    video.setAttribute('playsinline', 'true');
    video.muted = true;

    let stream = null;
    const cleanup = () => {
      if (stream) stream.getTracks().forEach((t) => t.stop());
      video.remove();
    };

    navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false })
      .then((s) => {
        stream = s;
        video.srcObject = s;
        return video.play();
      })
      .then(() => new Promise((r) => setTimeout(r, 350))) // автоэкспозиция
      .then(() => {
        const w = video.videoWidth || 720;
        const h = video.videoHeight || 960;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(w * scale);
        canvas.height = Math.round(h * scale);
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/jpeg', quality);
        const b64 = dataUrl.split(',')[1];
        cleanup();
        resolve({ ok: true, base64: b64, width: canvas.width, height: canvas.height, bytes: Math.round(b64.length * 0.75) });
      })
      .catch((e) => { cleanup(); reject(e); });
  });
}

/**
 * Собрать отметку начала смены.
 *
 * Серверу нужны доказательства, а не «я нажал». Поэтому в запись кладём
 * координаты, точность, признак подозрения и кадр (если распознавание
 * серверное) либо готовый вердикт (если устройство посчитало локально).
 */
export async function buildCheckinMark({
  workId, employeeId, position, frameBase64, faceVerdict, faceScore,
  modelId, source = 'phone',
}) {
  const clientUuid = newClientUuid();
  const now = new Date();

  const mark = {
    client_uuid: clientUuid,
    work_id: Number(workId),
    employee_id: Number(employeeId),
    source,
    kind: 'checkin',
    captured_at: now.toISOString(),
    captured_date: localDate(now),
    device_time: now.toISOString(),

    geo_lat: position && position.ok ? position.lat : null,
    geo_lng: position && position.ok ? position.lng : null,
    geo_accuracy: position && position.ok ? Math.round(position.accuracy) : null,
    mock_location_flag: !!(position && position.suspicious),

    face_verdict: faceVerdict || null,
    face_score: faceScore === undefined ? null : faceScore,
    model_id: modelId || null,
  };

  // Кадр передаём только если сервер должен считать сам.
  if (frameBase64) mark.frame_b64 = frameBase64;

  return mark;
}

/**
 * Полный сценарий начала смены на телефоне.
 *
 * Возвращает не «успех», а честный статус одного из видов:
 *   accepted       — сервер подтвердил;
 *   needs_review   — ушло РП (гео/лицо);
 *   alco_required  — нужен мастер и QR;
 *   offline        — сохранено на устройстве;
 *   blocked        — блокировка 24 ч;
 *   error          — конкретная причина.
 *
 * Именно эти статусы раздел 28 запрещает путать: «сохранено локально»
 * нельзя показывать как «принято сервером».
 */
export async function startShift({ workId, employeeId, geofence, api }) {
  const position = await getPosition();

  let frame = null;
  try {
    frame = await captureFrame();
  } catch (e) {
    // Камера может быть недоступна/запрещена. Это не повод терять отметку,
    // но и «принять» её без лица нельзя — уйдёт на разбор.
    frame = null;
  }

  const mark = await buildCheckinMark({
    workId, employeeId, position,
    frameBase64: frame ? frame.base64 : null,
  });

  // Пытаемся отправить сразу; сеть есть — рабочий получает ответ за секунды.
  try {
    const response = await api('/api/attendance/marks/batch', { marks: [mark] });
    const verdict = (response.results || [])[0];
    if (!verdict) throw new Error('Сервер не вернул вердикт');

    await enqueueMark({ ...mark, status: 'sent', server_status: verdict.status, server_reason: verdict.reason });
    return {
      ok: true,
      offline: false,
      status: verdict.status,
      reason: verdict.reason || null,
      alco: verdict.alco || null,
      geo: verdict.geo || null,
      face: verdict.face || null,
      client_uuid: mark.client_uuid,
      queue: await queueCount(),
    };
  } catch (e) {
    // Нет сети или сервер недоступен: сохраняем и говорим правду.
    await enqueueMark(mark);
    return {
      ok: true,
      offline: true,
      status: 'local_pending',
      reason: 'Сохранено на устройстве. Отправим, когда появится связь.',
      client_uuid: mark.client_uuid,
      queue: await queueCount(),
    };
  }
}

/** Причина ухода — ровно те варианты, что в интерфейсе. */
export const EARLY_REASONS = [
  { code: 'sick', label: 'Заболел' },
  { code: 'left_site', label: 'Уехал с объекта' },
  { code: 'master_allowed', label: 'Отпустил мастер' },
  { code: 'personal', label: 'Личные обстоятельства' },
  { code: 'other', label: 'Другое', requiresText: true },
];

/**
 * Преждевременный уход с телефона.
 *
 * «Другое» без текста не отправляем: сервер отклонит, и рабочий увидит
 * непонятную ошибку. Лучше поймать здесь с понятным сообщением.
 */
export async function reportEarlyLeave({ workId, employeeId, code, text, api }) {
  if (code === 'other' && !String(text || '').trim()) {
    return { ok: false, status: 'validation', reason: 'Для причины «Другое» опишите причину' };
  }

  const payload = {
    work_id: Number(workId),
    employee_id: Number(employeeId),
    reason: code,
    other_text: code === 'other' ? String(text).trim() : null,
    source: 'phone',
    client_uuid: newClientUuid(),
  };

  try {
    const r = await api('/api/attendance/early-leave', payload);
    return { ok: true, offline: false, status: 'accepted', duplicate: !!r.duplicate, mark_id: r.mark_id };
  } catch (e) {
    await enqueueMark({ ...payload, kind: 'early_leave', captured_at: new Date().toISOString(), early_leave_reason: code });
    return {
      ok: true, offline: true, status: 'local_pending',
      reason: 'Уход сохранён на устройстве. Отправим при связи.',
      queue: await queueCount(),
    };
  }
}
