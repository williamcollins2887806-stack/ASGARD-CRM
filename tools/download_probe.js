'use strict';
/**
 * Скачивание: реальный GET по url из metadata.files с токеном.
 * Проверяем статус, тип, размер и имя в Content-Disposition.
 */
require('dotenv').config();
const http = require('http');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const PORT = Number(process.env.PORT) || 3000;
const db = new Pool({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, max: 2
});

function get(url, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(url, 'http://127.0.0.1:' + PORT);
    const r = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search, method: 'GET',
      headers: { Authorization: 'Bearer ' + token }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        type: res.headers['content-type'],
        disp: res.headers['content-disposition'],
        size: Buffer.concat(chunks).length,
        head: Buffer.concat(chunks).slice(0, 4).toString('hex')
      }));
    });
    r.on('error', reject);
    r.end();
  });
}

(async () => {
  const user = (await db.query(
    `SELECT id, login, role, name, email FROM users
      WHERE is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '1h' });

  const rows = (await db.query(
    `SELECT id, metadata->'files' AS files FROM mimir_messages
      WHERE metadata->'files' IS NOT NULL AND jsonb_array_length(metadata->'files') > 0
      ORDER BY id DESC LIMIT 5`)).rows;

  if (!rows.length) {
    console.log('в базе нет сообщений с файлами — нечего скачивать');
    process.exit(1);
  }

  let ok = 0;
  let bad = 0;
  for (const r of rows) {
    for (const f of r.files) {
      const url = f.download_url || f.url;
      if (!url) { bad += 1; console.log('FAIL файл без url: ' + f.name); continue; }
      try {
        const res = await get(url, token);
        const good = res.status === 200 && res.size > 0;
        // XLSX начинается с PK (zip), DOCX тоже PK, PDF — %PDF.
        const sig = res.head;
        const sigOk = /^(504b|25504446|89504e47)/.test(sig);
        console.log((good && sigOk ? 'PASS ' : 'FAIL ')
          + (f.name || 'файл') + ' | HTTP ' + res.status
          + ' | ' + (res.type || '—')
          + ' | ' + res.size + ' Б'
          + ' | подпись ' + sig
          + ' | ' + (res.disp ? 'есть имя' : 'НЕТ ИМЕНИ'));
        if (good && sigOk) ok += 1; else bad += 1;
      } catch (e) {
        bad += 1;
        console.log('FAIL ' + (f.name || 'файл') + ': ' + e.message);
      }
    }
  }

  console.log('\nИТОГ скачивания: ' + ok + ' PASS / ' + bad + ' FAIL');
  await db.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
