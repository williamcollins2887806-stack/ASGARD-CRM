'use strict';
/**
 * Проверка скачивания: заголовки и содержимое.
 * Отдельно проверяем имя в Content-Disposition — на него жаловались:
 * браузер сохранял файл как UUID вместо русского имени.
 */
require('dotenv').config();
const http = require('http');
const fs = require('fs');
const path = require('path');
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
        headers: res.headers,
        buf: Buffer.concat(chunks)
      }));
    });
    r.on('error', reject);
    r.end();
  });
}

(async () => {
  const user = (await db.query(
    `SELECT id, login, role, name, email FROM users
      WHERE is_active IS NOT false
      ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '1h' });

  // Берём файлы из истории: именно их РП и качает.
  const rows = (await db.query(
    `SELECT metadata->'files' AS files FROM mimir_messages
      WHERE metadata->'files' IS NOT NULL
        AND jsonb_array_length(metadata->'files') > 0
      ORDER BY id DESC LIMIT 3`)).rows;

  if (!rows.length) { console.log('нет файлов в истории'); process.exit(1); }

  for (const r of rows) {
    for (const f of r.files) {
      const url = f.download_url || f.url;
      const name = f.name || '?';
      const res = await get(url, token);
      const sig = res.buf.slice(0, 4).toString('hex');
      const isZip = /^504b/.test(sig);
      const isText = /^[d0-d4]/i.test(sig) || sig.startsWith('d0') || sig.startsWith('d1');

      console.log('=== ' + name + ' ===');
      console.log('  HTTP:        ' + res.status);
      console.log('  Content-Type:' + res.headers['content-type']);
      console.log('  Размер:      ' + res.buf.length + ' Б');
      console.log('  подпись:     ' + sig + (isZip ? ' (ZIP = настоящий Office)' : ''));
      const cd = String(res.headers['content-disposition'] || '');
      console.log('  Disposition: ' + cd.slice(0, 150));

      // Имя из заголовка: какое браузер реально сохранит.
      const star = cd.match(/filename\*=UTF-8''([^;]+)/i);
      const plain = cd.match(/filename="([^"]*)"/i);
      const decoded = star ? decodeURIComponent(star[1]) : (plain ? plain[1] : null);
      console.log('  имя для сохранения: ' + (decoded || 'НЕТ'));
      const bad = /^[0-9a-f]{8}-/.test(String(decoded || ''));
      console.log('  имя UUID?:   ' + (bad ? 'ДА — баг' : 'нет'));
      console.log('');
    }
  }

  await db.end();
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
