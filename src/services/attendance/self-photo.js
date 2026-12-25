'use strict';

/**
 * Самостоятельная загрузка фото лица рабочим.
 *
 * Рабочий шлёт селфи с телефона. Сервер гоняет тот же разбор, что и автокроп
 * паспорта: сервис лиц находит лицо, кадр режется под единый размер, фон
 * уходит в белый. В карточку и в эталон пишем кроп из исходных пикселей.
 * Перерисованный облачной моделью портрет для шаблона не используем: модель
 * сглаживает кожу, и шаблон перестаёт совпадать с живым человеком.
 *
 * Эталон создаётся сразу только при действующем согласии. Без согласия фото
 * сохраняется, приложение показывает баннер согласия, а шаблон собирается
 * уже в момент подписи.
 */

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const { safeStoredExt } = require('../../lib/upload-ext');
const { extractFaceAvatar } = require('../employee-avatar');
const brigade = require('./brigade');
const { findEmployeePhoto } = require('./photo');

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function uploadRoot() {
  return path.resolve(process.env.UPLOAD_DIR || './uploads');
}

function sniffPhoto(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: 'image/jpeg', ext: '.jpg' };
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return { mime: 'image/png', ext: '.png' };
  }
  if (buffer.slice(0, 4).toString('latin1') === 'RIFF' && buffer.slice(8, 12).toString('latin1') === 'WEBP') {
    return { mime: 'image/webp', ext: '.webp' };
  }
  return null;
}

function fail(status, error, hint) {
  const err = new Error(error);
  err.status = status;
  err.hint = hint || null;
  return err;
}

/**
 * Разобрать multipart: нужен ровно один файл поля `file`.
 * employee_id из формы игнорируем — рабочий пишет только в свою карточку.
 */
async function readPhotoUpload(request) {
  let file = null;
  const parts = request.parts();
  for await (const part of parts) {
    if (!part.file) continue;
    const buffer = await part.toBuffer();
    if (part.fieldname === 'file' && !file) {
      file = { filename: part.filename, mimetype: part.mimetype, buffer };
    }
  }
  if (!file) throw fail(400, 'Файл не передан', 'Сфотографируйте лицо или выберите снимок.');
  if (file.buffer.length > MAX_PHOTO_BYTES) {
    throw fail(413, 'Фото больше 10 МБ', 'Снимите кадр ещё раз: файл слишком большой.');
  }
  const sniffed = sniffPhoto(file.buffer);
  if (!sniffed) {
    throw fail(415, 'Нужен снимок JPG, PNG или WEBP', 'Сохраните фото как JPG и загрузите снова.');
  }
  const ext = safeStoredExt(sniffed.mime, file.filename, { allow: 'photo' }) || sniffed.ext;
  return { buffer: file.buffer, mime: sniffed.mime, ext };
}

async function currentPhotoState(db, employeeId) {
  const photo = await findEmployeePhoto(db, employeeId);
  let photoUrl = null;
  if (photo.ok) {
    try {
      const { rows } = await db.query(
        `WITH emp AS (
           SELECT id, user_id, photo_url FROM employees WHERE id = $1
         )
         SELECT COALESCE(
           (
             SELECT wp.photo_url
               FROM worker_profiles wp, emp
              WHERE (wp.employee_id = emp.id
                     OR (emp.user_id IS NOT NULL AND wp.user_id = emp.user_id))
                AND wp.photo_url IS NOT NULL AND wp.photo_url <> ''
              ORDER BY (wp.employee_id IS NOT NULL) DESC,
                       wp.updated_at DESC NULLS LAST,
                       wp.id DESC
              LIMIT 1
           ),
           emp.photo_url
         ) AS photo_url
           FROM emp`,
        [employeeId]
      );
      photoUrl = rows[0] && rows[0].photo_url ? rows[0].photo_url : null;
    } catch (_) {
      try {
        const { rows } = await db.query(
          'SELECT photo_url FROM employees WHERE id = $1',
          [employeeId]
        );
        photoUrl = rows[0] && rows[0].photo_url ? rows[0].photo_url : null;
      } catch (__) {
        photoUrl = null;
      }
    }
  }
  const consent = await brigade.activeConsent(db, employeeId);
  return {
    has_photo: photo.ok === true,
    photo_url: photoUrl,
    signed: !!consent,
    needs_consent: photo.ok === true && !consent,
  };
}

/**
 * Обработать селфи и записать его в карточку сотрудника.
 * При плохом кадре старое фото не трогаем.
 */
async function saveWorkerSelfPhoto(db, { employeeId, buffer, log }) {
  const processed = await extractFaceAvatar(buffer);
  if (!processed || processed.ok !== true) {
    throw fail(
      422,
      (processed && processed.hint) || 'На снимке не видно лицо',
      (processed && processed.hint) || 'Снимите лицо анфас, при нормальном свете, без второго человека в кадре.'
    );
  }
  if (processed.singleFace === false) {
    throw fail(422, 'В кадре должно быть одно лицо', 'Уберите других людей из кадра и снимите ещё раз.');
  }
  if (!processed.biometricReady || !processed.biometricBuffer) {
    throw fail(
      422,
      'Фото не годится для распознавания',
      processed.hint || 'Нужно фото анфас крупнее: лицо должно занимать большую часть кадра.'
    );
  }

  const root = uploadRoot();
  await fs.mkdir(root, { recursive: true });
  const storedName = `employee_${employeeId}_${crypto.randomBytes(4).toString('hex')}.jpg`;
  const abs = path.join(root, storedName);
  await fs.writeFile(abs, processed.biometricBuffer);
  const publicUrl = `/uploads/${storedName}`;

  let oldPhotoPath = null;
  try {
    const prev = await db.query('SELECT photo_url FROM employees WHERE id = $1', [employeeId]);
    const prevUrl = prev.rows[0] && prev.rows[0].photo_url;
    if (prevUrl && /^\/uploads\/employee_/.test(prevUrl)) {
      oldPhotoPath = path.join(root, path.basename(prevUrl));
    }
  } catch (_) { /* колонки может не быть в старом окружении */ }

  await db.transaction(async (tx) => {
    await tx.query(
      'UPDATE employees SET photo_url = $1, updated_at = NOW() WHERE id = $2',
      [publicUrl, employeeId]
    );
  });
  try {
    // Эталон читает анкету и по employee_id, и по user_id: у человека
    // бывает анкета, привязанная только к учётке. Пишем в обе связи.
    await db.query(
      `UPDATE worker_profiles
          SET photo_url = $1, updated_at = NOW()
        WHERE employee_id = $2
           OR user_id = (SELECT user_id FROM employees WHERE id = $2 AND user_id IS NOT NULL)`,
      [publicUrl, employeeId]
    );
  } catch (_) { /* анкеты может не быть — эталон тогда читает карточку */ }

  if (oldPhotoPath && oldPhotoPath !== abs) {
    try { await fs.unlink(oldPhotoPath); } catch (_) { /* уже удалён */ }
  }

  let faceEnrolled = false;
  let faceReason = null;
  try {
    const enroll = await brigade.enrollFromCard(db, { employeeId, workId: null });
    faceEnrolled = !!(enroll && enroll.ok);
    faceReason = enroll && !enroll.ok ? enroll.reason : null;
    if (faceEnrolled && !enroll.skipped) {
      await brigade.bumpEmployeeWorks(db, employeeId);
    }
  } catch (e) {
    faceReason = e.message;
    if (log && typeof log.warn === 'function') {
      log.warn({ err: e, employeeId }, 'self_photo_enroll_failed');
    }
  }

  const state = await currentPhotoState(db, employeeId);
  return {
    ok: true,
    photo_url: publicUrl,
    has_photo: state.has_photo,
    needs_consent: state.needs_consent,
    signed: state.signed,
    face_enrolled: faceEnrolled,
    face_reason: faceReason,
    biometric_ready: true,
    produced_by: processed.produced_by || null,
  };
}

module.exports = {
  MAX_PHOTO_BYTES,
  readPhotoUpload,
  currentPhotoState,
  saveWorkerSelfPhoto,
  sniffPhoto,
};
