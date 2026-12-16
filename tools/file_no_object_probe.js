'use strict';
/**
 * Живой сценарий заказчика: «без тендера пришли файл сюда в чат».
 *
 * Проверяем именно то, на что жаловались: Мимир не должен просить объект
 * и не должен говорить «отправка в чат недоступна». Файл обязан прийти
 * карточкой в личный чат (без tender_id / pre_tender_id / work_id).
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

function get(url, token) {
  return new Promise((resolve, reject) => {
    const u = new URL(url, 'http://127.0.0.1:' + PORT);
    const r = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      method: 'GET', headers: { Authorization: 'Bearer ' + token }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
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
      WHERE role IN ('ADMIN','DIRECTOR_GEN') AND is_active IS NOT false
      ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '2h' });

  // ЛИЧНЫЙ чат: ни тендера, ни заявки, ни работы.
  const ask = 'Сделай в Word справку о том, что проверка чата пройдена, '
    + 'и пришли файл сюда в чат. Без тендера и без заявки.';

  console.log('вопрос: ' + ask);
  const msg = await post('/api/mimir-chat/message', { text: ask }, token);
  console.log('HTTP ' + msg.status);

  const arts = [];
  const confirms = [];
  let answer = '';
  for (const block of String(msg.text).split('\n\n')) {
    const m = block.match(/data:\s?(.*)/s);
    if (!m) continue;
    try {
      const j = JSON.parse(m[1]);
      if (j.type === 'artifact' && j.artifact) arts.push(j.artifact);
      if (j.type === 'file' && j.file) arts.push(j.file);
      if (j.type === 'confirm') confirms.push(j.id);
      if (j.type === 'delta' && j.text) answer += j.text;
      if (j.type === 'done' && j.text) answer = j.text;
    } catch (_) { /* не JSON */ }
  }

  for (const id of confirms) {
    const c = await post('/api/mimir-chat/confirm', { id, action: 'ok' }, token);
    let j = null;
    try { j = JSON.parse(c.text); } catch (_) { j = null; }
    console.log('confirm: ' + (j && j.status));
    if (j && Array.isArray(j.artifacts)) arts.push.apply(arts, j.artifacts);
  }

  console.log('\n=== ответ модели (первые 300) ===');
  console.log(answer.replace(/\s+/g, ' ').slice(0, 300));

  // ── Чего быть НЕ должно ────────────────────────────────────────────────
  const lies = [
    'вложением отправить не могу',
    'отправка в чат недоступна',
    'только через карточку',
    'назови ID тендера',
    'нет такого действия',
    'не могу отправить',
  ];
  const found = lies.filter((p) => answer.toLowerCase().indexOf(p.toLowerCase()) >= 0);

  console.log('\n=== файлы ===');
  let okFiles = 0;
  for (const a of arts) {
    if (!a.url) continue;
    try {
      const r = await get(a.download_url || a.url, token);
      const good = r.status === 200 && r.size > 0;
      console.log((good ? 'PASS ' : 'FAIL ') + a.name
        + ' | HTTP ' + r.status + ' | ' + r.size + ' Б | ' + r.head);
      if (good) okFiles += 1;
    } catch (e) { console.log('FAIL ' + a.name + ': ' + e.message); }
  }

  const conv = (await db.query(
    'SELECT id FROM mimir_conversations WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
    [user.id])).rows[0];
  const rows = (await db.query(
    `SELECT id, metadata->'files' AS files FROM mimir_messages
      WHERE conversation_id = $1 ORDER BY id DESC LIMIT 3`, [conv.id])).rows;
  const saved = rows.reduce((n, r) => n + (Array.isArray(r.files) ? r.files.length : 0), 0);

  console.log('\n=== проверки ===');
  console.log('файлов пришло:        ' + arts.length);
  console.log('скачалось:            ' + okFiles);
  console.log('в истории (F5):       ' + saved);
  console.log('ложных фраз про чат:  ' + (found.length ? found.join(' | ') : 'нет'));

  const ok = arts.length > 0 && okFiles > 0 && found.length === 0;
  console.log('\nИТОГ: ' + (ok
    ? 'PASS — файл в чате без объекта, ложных отказов нет'
    : 'FAIL'));

  await db.end();
  process.exit(ok ? 0 : 1);
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
