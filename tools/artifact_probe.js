'use strict';
/**
 * Точечная проверка: приходит ли событие `artifact` в SSE и пишется ли
 * `metadata.files` после него. Печатаем все типы событий по порядку.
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

function post(path, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = http.request({
      host: '127.0.0.1', port: PORT, path, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        Authorization: 'Bearer ' + token
      }
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: buf }));
    });
    r.on('error', reject);
    r.write(data);
    r.end();
  });
}

(async () => {
  const user = (await db.query(
    `SELECT id, login, role, name, email FROM users
      WHERE role IN ('ADMIN','DIRECTOR_GEN') AND is_active IS NOT false
      ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '1h' });

  const stamp = Date.now();
  const msg = await post('/api/mimir-chat/message', {
    text: 'Сделай отчёт с названием «Аудит ' + stamp + '»: колонки «Количество», '
      + 'одна строка со значением 7. Пришли файл в чат.'
  }, token);

  console.log('HTTP ' + msg.status);
  const types = [];
  let artifact = null;
  let confirmId = null;
  for (const block of String(msg.text).split('\n\n')) {
    const m = block.match(/data:\s?(.*)/s);
    if (!m) continue;
    try {
      const j = JSON.parse(m[1]);
      types.push(j.type + (j.name ? '(' + j.name + ')' : '')
        + (j.type === 'artifact' && j.artifact ? '[' + j.artifact.name + ']' : ''));
      if (j.type === 'artifact' && j.artifact) artifact = j.artifact;
      if (j.type === 'confirm') confirmId = j.id;
    } catch (_) { /* не JSON */ }
  }
  console.log('события: ' + types.join(' → '));

  if (confirmId) {
    const c = await post('/api/mimir-chat/confirm', { id: confirmId, action: 'ok' }, token);
    let j = null;
    try { j = JSON.parse(c.text); } catch (_) { j = null; }
    console.log('\nconfirm: HTTP ' + c.status + ' | status=' + (j && j.status));
    console.log('result: ' + String((j && j.result) || '').slice(0, 250));
    const arts = j && j.result
      ? require('../src/services/mimir-artifacts').extractArtifacts(
        (j && j.tool) || 'make_report_any', String(j.result))
      : [];
    console.log('артефактов из /confirm: ' + arts.length
      + (arts.length ? ' → ' + arts[0].name : ''));
  }

  // metadata.files у последних сообщений
  const conv = (await db.query(
    'SELECT id FROM mimir_conversations WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
    [user.id])).rows[0];
  const rows = (await db.query(
    `SELECT id, metadata FROM mimir_messages
      WHERE conversation_id = $1 ORDER BY id DESC LIMIT 4`, [conv.id])).rows;
  console.log('\n=== metadata последних сообщений (conversation #' + conv.id + ') ===');
  for (const r of rows) {
    const files = r.metadata && Array.isArray(r.metadata.files) ? r.metadata.files : null;
    console.log('#' + r.id + ' files=' + (files ? files.length : 0)
      + ' keys=' + (r.metadata ? Object.keys(r.metadata).join(',') : '-'));
    if (files) for (const f of files) console.log('    ' + f.name + ' → ' + String(f.url).slice(0, 55));
  }

  await db.end();
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
