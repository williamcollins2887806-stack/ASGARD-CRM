'use strict';

/**
 * Чтение фотографии сотрудника для биометрии.
 *
 * ВАЖНОЕ ОТКРЫТИЕ (26.11.2026): `employees.active_avatar` — это НЕ фотография
 * лица, а название косметического аватара в игровом модуле (например
 * «Аватар "Берсерк"»). Использовать его как источник шаблона нельзя: сервер
 * получил бы строку вместо картинки и падал на декодировании.
 *
 * Настоящий снимок лица лежит в `worker_profiles.photo_url` — там его хранит
 * анкета работника (`FilledProfile`). Оттуда и берём.
 *
 * Порядок источников:
 *   1. `worker_profiles.photo_url` (анкета, загруженная ОФИС-МЕНЕДЖЕРОМ) —
 *      приоритет: её заполняют под биометрию, там снимок анфас;
 *   2. `employees.photo_url` (карточка сотрудника, V536) — второй источник;
 *   3. `employees.active_avatar` — только если значение похоже на картинку;
 *   4. ничего — честная причина `no_photo`, а не «случайная» косметика.
 *
 * Раньше читалась только анкета, поэтому фото, загруженное в карточку, было
 * невидимо для биометрии: шаблон не создавался при живом снимке в интерфейсе.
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
 * Возвращает { ok, buffer, source, origin } или { ok:false, reason, hint }.
 */
async function findEmployeePhoto(db, employeeId) {
  // ── 1. Анкета работника ──────────────────────────────────────────────────
  //
  // ВАЖНО (обнаружено 26.11.2026 на проде): у одного человека может быть ДВЕ
  // анкеты — одна привязана к employee_id, другая к user_id (исторический
  // дубль). Фото, загруженное в интерфейсе, попадает в ту, которую в этот
  // момент открыли, а биометрия читала только по employee_id и не находила.
  //
  // Поэтому ищем по ОБОИМ ключам: сначала прямая привязка, затем через
  // employees.user_id. Дубль анкет — не повод терять снимок лица.
  //
  // Обёрнуто в try: в старом окружении таблицы worker_profiles может не быть,
  // и тогда отсутствие анкеты — не сбой, а повод идти дальше по каскаду.
  let profiles = [];
  try {
    const res = await db.query(
      `WITH emp AS (
         SELECT id, user_id FROM employees WHERE id = $1
       )
       SELECT wp.photo_url, wp.id,
              CASE WHEN wp.employee_id IS NOT NULL THEN 'employee' ELSE 'user' END AS link
         FROM worker_profiles wp, emp
        WHERE (wp.employee_id = emp.id
               OR (emp.user_id IS NOT NULL AND wp.user_id = emp.user_id))
          AND wp.photo_url IS NOT NULL AND wp.photo_url <> ''
        ORDER BY
          -- прямая привязка к сотруднику приоритетнее
          (wp.employee_id IS NOT NULL) DESC,
          wp.updated_at DESC NULLS LAST,
          wp.id DESC
        LIMIT 1`,
      [employeeId]
    );
    profiles = res.rows;
  } catch (_) {
    profiles = [];
  }

  if (profiles.length) {
    const got = await readPhotoValue(profiles[0].photo_url);
    if (got.ok) {
      return {
        ...got,
        origin: `worker_profiles.photo_url (${profiles[0].link})`,
        profile_id: profiles[0].id,
      };
    }
  }

  // ── 1b. Фото из карточки (V536) ──────────────────────────────────────────
  //
  // Почему не хватало анкеты: после V536 фото можно загрузить прямо в карточку
  // сотрудника. Раньше модуль читал ТОЛЬКО анкету, поэтому фотография в
  // карточке была невидима для биометрии — шаблон не создавался, хотя «фото
  // есть». И /consent/me по этому же признаку не показывал баннер согласия.
  //
  // Порядок сознательно в пользу анкеты: её заполняет офис-менеджер под
  // биометрию, там снимок анфас. Карточка — второй источник, а не замена.
  try {
    const { rows: cardRows } = await db.query(
      `SELECT photo_url FROM employees WHERE id = $1 AND photo_url IS NOT NULL AND photo_url <> ''`,
      [employeeId]
    );
    if (cardRows[0] && cardRows[0].photo_url) {
      const got = await readPhotoValue(cardRows[0].photo_url);
      if (got.ok) {
        return { ...got, origin: 'employees.photo_url' };
      }
    }
  } catch (_) { /* нет колонки в старом окружении — идём дальше */ }

  // 2. Резерв: поле в employees, ЕСЛИ оно похоже на картинку.
  //    Косметику («Аватар "Берсерк"») отсеиваем по формату: значение должно
  //    быть data-URL, путём или URL, а не произвольной строкой.
  const { rows: emps } = await db.query(
    `SELECT active_avatar FROM employees WHERE id = $1`, [employeeId]
  );
  const av = emps[0] && emps[0].active_avatar;
  const looksLikeImage = typeof av === 'string'
    && (av.startsWith('data:image') || av.startsWith('/') || /\.(jpe?g|png|webp)$/i.test(av)
      || /^https?:\/\//i.test(av));

  if (looksLikeImage) {
    const got = await readPhotoValue(av);
    if (got.ok) return { ...got, origin: 'employees.active_avatar' };
  }

  return {
    ok: false,
    reason: 'no_photo',
    hint: 'Загрузите фотографию лица в анкете работника (офис-менеджер) — '
      + 'косметический аватар для биометрии не подходит',
  };
}

module.exports = { readPhotoValue, findEmployeePhoto };
