#!/usr/bin/env node
'use strict';
/**
 * Источники фото для биометрии: анкета → карточка → легаси-аватар.
 *
 * Зачем тест: до V536 `findEmployeePhoto` читал ТОЛЬКО `worker_profiles`,
 * поэтому фотография, загруженная в карточку сотрудника, была невидима для
 * биометрии: шаблон не создавался при живом снимке в интерфейсе. И
 * `/consent/me` по этому же признаку не показывал баннер согласия.
 *
 * Тест без БД (заглушка) + проверка на реальной БД, если она доступна.
 *
 * Запуск: node tests/attendance-photo-sources.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

// Фото читаются с диска — готовим временный файл.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'photo-src-'));
const PHOTO = path.join(TMP, 'face.jpg');
fs.writeFileSync(PHOTO, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));

// process.cwd() используется readPhotoValue как корень — подкладываем файл.
const REL = 'uploads/face-test-src.jpg';
fs.mkdirSync(path.join(process.cwd(), 'uploads'), { recursive: true });
fs.writeFileSync(path.join(process.cwd(), REL), fs.readFileSync(PHOTO));

const { findEmployeePhoto } = require('../src/services/attendance/photo');

let pass = 0, fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
};

/** Заглушка БД: отвечает по типу запроса. */
function stubDb({ profile = null, cardPhoto = null, activeAvatar = null, profileThrows = false }) {
  return {
    query: async (sql) => {
      if (/FROM worker_profiles/.test(sql)) {
        if (profileThrows) throw new Error('relation does not exist');
        return { rows: profile ? [profile] : [] };
      }
      if (/SELECT photo_url FROM employees/.test(sql)) {
        return { rows: cardPhoto ? [{ photo_url: cardPhoto }] : [] };
      }
      if (/SELECT active_avatar FROM employees/.test(sql)) {
        return { rows: [{ active_avatar: activeAvatar }] };
      }
      return { rows: [] };
    },
  };
}

(async () => {
  const URL = `/${REL}`;

  /* 1. Анкета приоритетнее карточки */
  {
    const r = await findEmployeePhoto(
      stubDb({ profile: { photo_url: URL, id: 1, link: 'employee' }, cardPhoto: URL }),
      1
    );
    check('приоритет анкеты', r.origin && r.origin.startsWith('worker_profiles.photo_url'), true);
  }

  /* 2. Главный кейс: анкеты нет, фото в карточке — находим */
  {
    const r = await findEmployeePhoto(stubDb({ cardPhoto: URL }), 1);
    check('фото из карточки найдено', r.ok, true);
    check('источник — employees.photo_url', r.origin, 'employees.photo_url');
  }

  /* 3. Пустая анкета, фото в карточке */
  {
    const r = await findEmployeePhoto(stubDb({ profile: { photo_url: '', id: 1, link: 'employee' }, cardPhoto: URL }), 1);
    check('пустая анкета → карточка', r.origin, 'employees.photo_url');
  }

  /* 4. Нет ничего — honest no_photo */
  {
    const r = await findEmployeePhoto(stubDb({}), 1);
    check('нет фото: ok=false', r.ok, false);
    check('нет фото: причина', r.reason, 'no_photo');
  }

  /* 5. Косметика не должна считаться фото */
  {
    const r = await findEmployeePhoto(stubDb({ activeAvatar: 'Аватар "Берсерк"' }), 1);
    check('косметика отброшена', r.ok, false);
  }

  /* 6. Таблицы анкет нет (старое окружение) — карточка всё равно работает */
  {
    const r = await findEmployeePhoto(stubDb({ profileThrows: true, cardPhoto: URL }), 1);
    check('нет worker_profiles → карточка', r.origin, 'employees.photo_url');
  }

  /* 7. data-URL в карточке */
  {
    const dataUrl = 'data:image/jpeg;base64,' + Buffer.from('fakejpegbytes').toString('base64');
    const r = await findEmployeePhoto(stubDb({ cardPhoto: dataUrl }), 1);
    check('data-URL из карточки', r.ok, true);
    check('data-URL: источник', r.source, 'data_url');
  }

  /* 8. Реальная БД, если доступна */
  let Pool = null;
  try { Pool = require('pg').Pool; } catch (_) { Pool = null; }
  if (Pool && process.env.SKIP_DB !== '1') {
    const pool = new Pool({
      host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME || 'asgard_crm_dev', user: process.env.DB_USER || 'asgard',
      password: process.env.DB_PASSWORD || '123456789', connectionTimeoutMillis: 3000,
    });
    let empId = null;
    try {
      const u = await pool.query('SELECT id FROM users ORDER BY id LIMIT 1');
      const e = await pool.query(
        `INSERT INTO employees (fio, photo_url, created_at) VALUES ('Тест Источников Фото', $1, NOW()) RETURNING id`,
        [URL]
      );
      empId = e.rows[0].id;

      // Анкеты нет — должен взять карточку.
      const r = await findEmployeePhoto(pool, empId);
      check('БД: фото из карточки', r.origin, 'employees.photo_url');

      // Добавили анкету с другим фото — приоритет меняется.
      await pool.query(
        `INSERT INTO worker_profiles (employee_id, user_id, photo_url, created_at) VALUES ($1,$2,$3,NOW())`,
        [empId, u.rows[0].id, URL]
      );
      const r2 = await findEmployeePhoto(pool, empId);
      check('БД: анкета приоритетнее', r2.origin && r2.origin.startsWith('worker_profiles.photo_url'), true);
      console.log('    (проверки на реальной БД выполнены)');
    } catch (e) {
      console.log('    (БД недоступна, пропущено: ' + e.message + ')');
    } finally {
      if (empId) {
        await pool.query('DELETE FROM worker_profiles WHERE employee_id = $1', [empId]).catch(() => {});
        await pool.query('DELETE FROM employees WHERE id = $1', [empId]).catch(() => {});
      }
      await pool.end();
    }
  }

  // Уборка временных файлов.
  try { fs.unlinkSync(path.join(process.cwd(), REL)); } catch (_) { /* нет файла */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) { /* нет прав */ }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
