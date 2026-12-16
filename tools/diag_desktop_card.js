'use strict';
/**
 * Почему на десктопе карточка не видна, а на телефоне видна.
 *
 * Проверяем полный путь на ПРОДЕ: создаём файл через /confirm, забираем
 * ответ, смотрим что в нём, затем проверяем, что клиентский рендер
 * `artifactsFromText` даёт карточку. И отдельно — что `S.artifacts`
 * попадает в DOM разметку.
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
      WHERE is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '1h' });

  const msg = await post('/api/mimir-chat/message', {
    text: 'Создай файл диаг_карточка.docx с текстом: «Диагностика карточки». '
      + 'Пришли файл сюда в чат.'
  }, token);

  let confirmId = null;
  for (const block of String(msg.text).split('\n\n')) {
    const m = block.match(/data:\s?(.*)/s);
    if (!m) continue;
    try {
      const j = JSON.parse(m[1]);
      if (j.type === 'confirm') confirmId = j.id;
    } catch (_) { /* не JSON */ }
  }
  if (!confirmId) { console.log('карточки подтверждения не было'); process.exit(1); }

  const c = await post('/api/mimir-chat/confirm', { id: confirmId, action: 'ok' }, token);
  let j = null;
  try { j = JSON.parse(c.text); } catch (_) { j = null; }
  console.log('HTTP ' + c.status);
  console.log('ключи ответа /confirm: ' + (j ? Object.keys(j).join(', ') : '—'));
  console.log('artifacts в ответе: ' + (j && Array.isArray(j.artifacts)
    ? j.artifacts.length + ' → ' + j.artifacts.map((a) => a.name).join(', ')
    : 'НЕТ ПОЛЯ'));

  // Есть ли в result JSON, из которого клиент строит карточку?
  const res = String((j && j.result) || '');
  console.log('\nresult (первые 200): ' + res.slice(0, 200));

  // Как клиент вытаскивает карточку из текста?
  console.log('\n=== разбор текста клиентским парсером ===');
  try {
    const art = require('../src/services/mimir-artifacts');
    const fromText = art.extractArtifacts((j && j.tool) || 'write_agent_file', res);
    console.log('extractArtifacts из result: ' + fromText.length
      + (fromText.length ? ' → ' + fromText[0].name : ''));
  } catch (e) {
    console.log('ошибка парсера: ' + e.message);
  }

  await db.end();
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
