'use strict';

/**
 * Чтение фотографии сотрудника для биометрии.
 *
 * ВАЖНОЕ ОТКРЫТИЕ (26.11.2026): `employees.active_avatar` — это НЕ фотография
 * лица, а название косметического аватара в игровом модуле (например
 * «Аватар "Берсерк"»). Использовать его как источник шаблона нельзя: сервер
 * получил бы строку вместо картинки и падал на декодировании.
 *
 * Снимок лица для биометрии лежит в `employees.photo_url` — там его хранит
 * анкета работника (`FilledProfile`). Оттуда и берём.
 *
 * Источник один: `employees.photo_url` — фотография из карточки сотрудника.
 * Анкета и косметический аватар для эталона не используются.
 */

const fs = require('fs');
const path = require('path');

/**
 * Прочитать фото из значения, которое может быть:
 *   - data-URL (`data:image/jpeg;base64,...`);
 *   - относительным путём (`/uploads/...`, `uploads/...`);
 *   - абсолютным URL (`https://...`) — скачиваем.
 *
 * Возвращает { ok, buffer, source } или { ok: false, reason }.
 */
async function readPhotoValue(value) {
  if (!value || typeof value !== 'string') {
    return { ok: false, reason: 'empty' };
  }

  const src = value.trim();

  if (src.startsWith('data:')) {
    const m = /^data:[^;]+;base64,(.+)$/.exec(src);
    if (!m) return { ok: false, reason: 'bad_data_url' };
    try {
      return { ok: true, buffer: Buffer.from(m[1], 'base64'), source: 'data_url' };
    } catch (_) {
      return { ok: false, reason: 'bad_base64' };
    }
  }

  if (/^https?:\/\//i.test(src)) {
    try {
      const res = await fetch(src, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return { ok: false, reason: `http_${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      return { ok: true, buffer: buf, source: 'remote' };
    } catch (e) {
      return { ok: false, reason: 'download_failed', detail: e.message };
    }
  }

  // Локальный путь. Пробуем несколько корней: файлы CRM лежат в ./uploads
  // (корень проекта, раздаётся статикой по /uploads/), но исторически часть
  // картинок клалась в public/. Перебираем оба, а не гадаем.
  //
  // UPLOAD_DIR добавлен первым: путь к загрузкам настраивается окружением, и
  // когда он отличается от ./uploads (тесты, стенд, нестандартный деплой),
  // фото «есть в карточке, но не находится для биометрии» — ровно тот дефект,
  // который ловится этим тестом.
  const rel = src.startsWith('/') ? src.slice(1) : src;
  const upDir = process.env.UPLOAD_DIR || process.env.UPLOADS_DIR || '';
  const candidates = [];
  if (upDir) {
    const base = path.isAbsolute(upDir) ? upDir : path.join(process.cwd(), upDir);
    // /uploads/employee_x.jpg → <UPLOAD_DIR>/employee_x.jpg
    candidates.push(path.join(base, path.basename(rel)));
    // /uploads/sub/file.jpg → <UPLOAD_DIR>/sub/file.jpg
    candidates.push(path.join(base, rel.replace(/^uploads[\\/]/, '')));
  }
  candidates.push(
    path.join(process.cwd(), rel),                    // ./uploads/<file>
    path.join(process.cwd(), 'public', rel),          // public/uploads/<file>
    path.join(process.cwd(), 'uploads', path.basename(rel)),
    path.join(process.cwd(), 'public', 'uploads', path.basename(rel)),
  );

  for (const abs of candidates) {
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        return { ok: true, buffer: fs.readFileSync(abs), source: 'file', path: abs };
      }
    } catch (_) { /* пробуем следующий */ }
  }

  return { ok: false, reason: 'file_not_found', tried: candidates.length };
}

/**
 * Найти фотографию сотрудника для создания шаблона.
 *
 * Источник один: фото карточки `employees.photo_url`.
 * Анкета (`worker_profiles.photo_url`) для эталона больше не читается.
 * Косметический `active_avatar` тоже не читается.
 *
 * Возвращает { ok, buffer, source, origin } или { ok:false, reason, hint }.
 */
async function findEmployeePhoto(db, employeeId) {
  let cardUrl = null;
  try {
    const { rows } = await db.query(
      `SELECT photo_url FROM employees
        WHERE id = $1 AND photo_url IS NOT NULL AND photo_url <> ''`,
      [employeeId]
    );
    cardUrl = rows[0] && rows[0].photo_url;
  } catch (_) {
    cardUrl = null;
  }

  if (cardUrl) {
    const got = await readPhotoValue(cardUrl);
    if (got.ok) {
      return { ...got, origin: 'employees.photo_url' };
    }
    return {
      ok: false,
      reason: got.reason || 'file_not_found',
      hint: 'Фото в карточке есть, но файл не читается. Загрузите снимок ещё раз.',
      detail: got.detail || null,
    };
  }

  return {
    ok: false,
    reason: 'no_photo',
    hint: 'Загрузите фотографию в карточке сотрудника',
  };
}

module.exports = { readPhotoValue, findEmployeePhoto };
