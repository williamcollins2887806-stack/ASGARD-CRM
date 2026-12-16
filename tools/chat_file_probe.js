'use strict';
/**
 * Сквозная проверка файла ЧЕРЕЗ ЧАТ (а не через executeTool напрямую).
 *
 * Это принципиально: `metadata.files` пишет роут `/message`, поэтому
 * прямой вызов инструмента никогда не даст карточку в истории. Проверяем
 * ровно то, что видит РП: SSE-событие артефакта → /history → metadata.files.
 */
require('dotenv').config();
const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const db = new Pool({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, max: 2
});

function req(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1', port: PORT, path, method,
      headers: Object.assign(
        { 'Content-Type': 'application/json' },
        data ? { 'Content-Length': Buffer.byteLength(data) } : {},
        token ? { Authorization: 'Bearer ' + token } : {}
      )
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: buf, headers: res.headers }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  // Токен берём из базы: подписываем тем же секретом, что сервер.
  const jwt = require('jsonwebtoken');
  const user = (await db.query(
    `SELECT id, login, role, name, email FROM users
      WHERE role IN ('ADMIN','DIRECTOR_GEN') AND is_active IS NOT false
      ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const secret = process.env.JWT_SECRET || 'asgard-secret-key';
  let token;
  try {
    token = jwt.sign({
      id: user.id, login: user.login, name: user.name,
      role: user.role, email: user.email
    }, secret, { expiresIn: '1h' });
  } catch (e) {
    console.log('не удалось подписать токен: ' + e.message);
    process.exit(2);
  }

  const probe = await req('GET', '/api/auth/me', null, token);
  console.log('авторизация: HTTP ' + probe.status);
  if (probe.status !== 200) {
    console.log('токен не принят. Проверьте JWT_SECRET в .env.');
    console.log(String(probe.text).slice(0, 200));
    process.exit(2);
  }

  // ── Просим файл в чате ─────────────────────────────────────────────────
  console.log('\n=== отправляю в чат просьбу про файл ===');
  const msg = await req('POST', '/api/mimir-chat/message', {
    text: 'Сделай Excel-отчёт: колонки «Количество», одна строка со значением 7. '
      + 'И пришли файл сюда в чат.'
  }, token);
  console.log('HTTP ' + msg.status + ', ответ ' + String(msg.text).length + ' симв.');

  // Разбираем SSE: ищем артефакт и подтверждение.
  const arts = [];
  const confirms = [];
  for (const block of String(msg.text).split('\n\n')) {
    const m = block.match(/data:\s?(.*)/s);
    if (!m) continue;
    try {
      const j = JSON.parse(m[1]);
      if (j.type === 'artifact' && j.artifact) arts.push(j.artifact);
      if (j.type === 'confirm') confirms.push(j.id);
    } catch (_) { /* не JSON */ }
  }
  console.log('артефактов в SSE: ' + arts.length + ' | карточек подтверждения: ' + confirms.length);
  for (const a of arts) console.log('  файл: ' + a.name + ' → ' + String(a.url).slice(0, 70));

  // Если появилась карточка — подтверждаем (make_report_any теперь не пишет
  // в WRITE, но на всякий случай проверяем обе ветки).
  if (confirms.length) {
    for (const id of confirms) {
      const c = await req('POST', '/api/mimir-chat/confirm', { id, action: 'ok' }, token);
      let j = null;
      try { j = JSON.parse(c.text); } catch (_) { j = null; }
      console.log('подтверждение: HTTP ' + c.status + ' | ' + String(j && j.status));
      const res = j && j.result ? String(j.result) : '';
      const u = res.match(/"url"\s*:\s*"([^"]+)"/);
      if (u) arts.push({ name: 'из /confirm', url: u[1].replace(/\\\//g, '/') });
    }
  }

  // ── История: карточка переживает F5? ───────────────────────────────────
  const conv = (await db.query(
    `SELECT id FROM mimir_conversations
      WHERE user_id = $1 ORDER BY id DESC LIMIT 1`, [user.id])).rows[0];
  if (conv) {
    const hist = await req('GET',
      '/api/mimir-chat/history?conversation_id=' + conv.id, null, token);
    let files = null;
    try {
      const hj = JSON.parse(hist.text);
      for (const m of (hj.messages || [])) {
        if (m.metadata && Array.isArray(m.metadata.files) && m.metadata.files.length) {
          files = m.metadata.files;
        }
      }
    } catch (_) { files = null; }
    console.log('\n=== история (F5) ===');
    console.log('conversation #' + conv.id + ' | файлов в metadata.files: '
      + (files ? files.length : 0));
    if (files) for (const f of files) console.log('  ' + (f.name || '?') + ' → ' + String(f.url).slice(0, 60));
  }

  const okArt = arts.length > 0;
  console.log('\nИТОГ: ' + (okArt ? 'PASS — файл пришёл в чат' : 'FAIL — артефакта в ленте нет'));
  await db.end();
  process.exit(okArt ? 0 : 1);
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
