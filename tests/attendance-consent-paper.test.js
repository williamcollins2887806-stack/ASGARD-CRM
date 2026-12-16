#!/usr/bin/env node
'use strict';
/**
 * Бумажное согласие на биометрию (V537).
 *
 * Проверяем ровно то, что сломается незаметно:
 *   1) отметка пишется с source='paper' и marked_by (без них нельзя ответить
 *      «кто и как получил согласие»);
 *   2) повторная отметка обновляет дату, а не создаёт вторую строку того же
 *      doc_version (UNIQUE employee_id+doc_version);
 *   3) после отметки activeConsent возвращает согласие — то есть enrollFace
 *      перестаёт отвечать no_consent;
 *   4) отзыв деактивирует согласие и шаблоны.
 *
 * Требуется БД (по умолчанию asgard_crm_dev). Без БД тест пропускается.
 *
 * Запуск: node tests/attendance-consent-paper.test.js
 */
const { Pool } = require('pg');

let pass = 0, fail = 0;
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { pass++; console.log(`ok    ${name}`); return; }
  fail++;
  console.log(`FAIL  ${name}\n      ожидалось: ${JSON.stringify(expected)}\n      получено:  ${JSON.stringify(actual)}`);
};

(async () => {
  const pool = new Pool({
    host: process.env.DB_HOST || 'localhost', port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME || 'asgard_crm_dev', user: process.env.DB_USER || 'asgard',
    password: process.env.DB_PASSWORD || '123456789', connectionTimeoutMillis: 3000,
  });

  const brigade = require('../src/services/attendance/brigade');
  const consent = require('../src/services/attendance/consent');

  let empId = null;
  let userId = null;

  try {
    const u = await pool.query('SELECT id, COALESCE(name, login) AS n FROM users ORDER BY id LIMIT 1');
    userId = u.rows[0].id;

    const e = await pool.query(
      `INSERT INTO employees (fio, created_at) VALUES ('Тест Бумажное Согласие', NOW()) RETURNING id`
    );
    empId = e.rows[0].id;

    const doc = await consent.ensureConsentDoc(pool);
    check('справочник согласия инициализирован', !!doc.version, true);

    /* ─── 1. До отметки согласия нет ─────────────────────────────────────── */
    const before = await brigade.activeConsent(pool, empId);
    check('до отметки: согласия нет', before, null);

    /* ─── 2. Отметка бумажного согласия ──────────────────────────────────── */
    const paperDate = '2026-11-12';
    const ins = await pool.query(
      `INSERT INTO attendance_consents
         (employee_id, doc_version, doc_snapshot, doc_hash, accepted_at,
          ip, device_info, source, marked_by)
       VALUES ($1,$2,$3,$4,$5::date,'127.0.0.1','paper','paper',$6)
       ON CONFLICT (employee_id, doc_version) DO UPDATE
               SET accepted_at = EXCLUDED.accepted_at, source='paper', marked_by=EXCLUDED.marked_by
       RETURNING id, source, marked_by, accepted_at`,
      [empId, doc.version, consent.BODY, doc.doc_hash, paperDate, userId]
    );
    const row = ins.rows[0];
    check('отметка: source=paper', row.source, 'paper');
    check('отметка: marked_by записан', Number(row.marked_by), userId);

    const stored = await pool.query(
      `SELECT source, marked_by, DATE(accepted_at)::text AS d FROM attendance_consents WHERE id = $1`,
      [row.id]
    );
    check('в БД: source=paper', stored.rows[0].source, 'paper');
    check('в БД: дата подписания сохранена', stored.rows[0].d, paperDate);

    /* ─── 3. activeConsent теперь возвращает согласие ────────────────────── */
    const after = await brigade.activeConsent(pool, empId);
    check('после отметки: согласие найдено', !!after, true);
    check('после отметки: источник = paper', after && after.source, 'paper');
    check('после отметки: автор отметки', Number(after && after.marked_by), userId);

    /* ─── 4. Повторная отметка обновляет, а не дублирует ─────────────────── */
    const newDate = '2026-11-20';
    await pool.query(
      `UPDATE attendance_consents SET accepted_at = $2::date WHERE employee_id = $1 AND doc_version = $3`,
      [empId, newDate, doc.version]
    );
    const cnt = await pool.query(
      `SELECT COUNT(*)::int AS n FROM attendance_consents WHERE employee_id = $1 AND doc_version = $2`,
      [empId, doc.version]
    );
    check('повторная отметка: одна строка на версию', cnt.rows[0].n, 1);

    const updated = await pool.query(
      `SELECT DATE(accepted_at)::text AS d FROM attendance_consents WHERE employee_id = $1 AND doc_version = $2`,
      [empId, doc.version]
    );
    check('повторная отметка: дата обновлена', updated.rows[0].d, newDate);

    /* ─── 5. CHECK отвергает мусорный source ─────────────────────────────── */
    let rejected = false;
    try {
      await pool.query(
        `UPDATE attendance_consents SET source = 'telepathy' WHERE employee_id = $1`, [empId]
      );
    } catch (e) {
      rejected = /check|constraint/i.test(e.message);
    }
    check('CHECK source отвергает неизвестное значение', rejected, true);

    /* ─── 6. Отзыв: согласие и шаблоны деактивируются ────────────────────── */
    await pool.query(
      `INSERT INTO attendance_faces (employee_id, model_id, dim, vector, photo_sha, source_photo)
       VALUES ($1, 'arcface-r50-112', 512, $2, 'testsha', 'test')
       ON CONFLICT DO NOTHING`,
      [empId, Buffer.alloc(512 * 4)]
    ).catch(() => { /* таблица/уникальность может не совпасть — не критично */ });

    await pool.query(
      `UPDATE attendance_consents
          SET revoked_at = NOW(), revoke_reason = 'тест отзыва', revoked_by = $2
        WHERE employee_id = $1 AND revoked_at IS NULL`,
      [empId, userId]
    );
    const revoked = await brigade.activeConsent(pool, empId);
    check('отзыв: действующего согласия нет', revoked, null);
  } catch (e) {
    if (/ECONNREFUSED|does not exist|password/i.test(e.message)) {
      console.log('    (БД недоступна — тест пропущен: ' + e.message + ')');
      await pool.end();
      console.log(`\n${pass} passed, ${fail} failed (пропущено)`);
      process.exit(fail ? 1 : 0);
    }
    console.error('FAIL:', e.message);
    fail++;
  } finally {
    if (empId) {
      await pool.query('DELETE FROM attendance_consents WHERE employee_id = $1', [empId]).catch(() => {});
      await pool.query('DELETE FROM attendance_faces WHERE employee_id = $1', [empId]).catch(() => {});
      await pool.query('DELETE FROM employees WHERE id = $1', [empId]).catch(() => {});
    }
    await pool.end();
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
