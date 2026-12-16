'use strict';
/**
 * Проверка: «сделай смету в Excel с формулами по тендеру» → файл в чат.
 *
 * Идём через реальный чат (SSE + /confirm), а не через прямой вызов:
 * только так видно, доходит ли файл до ленты РП и пишется ли в историю.
 *
 * Ищем тендер, у которого УЖЕ есть собранная смета: иначе инструмент
 * честно ответит «смета не собрана», и это не проверка.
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
        type: res.headers['content-type'],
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

  // ── Тендер с собранной сметой ──────────────────────────────────────────
  // Тендер можно передать аргументом: node tools/smeta_excel_probe.js 2233
  const forcedTender = Number(process.argv[2]) || 0;
  const t = forcedTender
    ? { tender_id: forcedTender }
    : (await db.query(
      `SELECT s.session_uid, s.tender_id, s.pre_tender_id
         FROM tkp_quick_sessions s
        WHERE jsonb_array_length(COALESCE(s.stage_state->'positions', '[]'::jsonb)) > 3
          AND (s.tender_id IS NOT NULL OR s.pre_tender_id IS NOT NULL)
        ORDER BY jsonb_array_length(COALESCE(s.stage_state->'positions', '[]'::jsonb)) DESC,
                 s.id DESC LIMIT 1`)).rows[0];

  if (!t) {
    // Сметы нет ни у одной сессии — скажем честно и попробуем любую.
    const any = (await db.query(
      `SELECT tender_id, pre_tender_id, session_uid FROM tkp_quick_sessions
        WHERE tender_id IS NOT NULL ORDER BY id DESC LIMIT 1`)).rows[0];
    console.log('ВНИМАНИЕ: сметы нет ни у одной сессии.');
    console.log('Берём тендер ' + (any && any.tender_id)
      + ' — ожидаем честный отказ «смета не собрана».');
    if (!any) { console.log('нет сессий вообще'); process.exit(1); }
    t.tender_id = any.tender_id;
  } else {
    console.log('тендер со сметой: #' + t.tender_id
      + ' (сессия ' + t.session_uid + ')');
  }

  const ref = t.tender_id ? { tender_id: t.tender_id } : { pre_tender_id: t.pre_tender_id };
  const ask = 'Сделай смету в Excel с формулами по тендеру '
    + (t.tender_id ? '#' + t.tender_id : 'заявке #' + t.pre_tender_id)
    + ' и пришли файл в чат.';

  console.log('\nвопрос: ' + ask);
  const msg = await post('/api/mimir-chat/message',
    Object.assign({ text: ask }, ref), token);
  console.log('HTTP ' + msg.status);

  const types = [];
  const arts = [];
  const confirms = [];
  for (const block of String(msg.text).split('\n\n')) {
    const m = block.match(/data:\s?(.*)/s);
    if (!m) continue;
    try {
      const j = JSON.parse(m[1]);
      types.push(j.type + (j.name ? '(' + j.name + ')' : ''));
      if (j.type === 'artifact' && j.artifact) arts.push(j.artifact);
      if (j.type === 'confirm') confirms.push(j.id);
    } catch (_) { /* не JSON */ }
  }
  console.log('события: ' + types.join(' → '));

  // Подтверждаем, если карточка есть (make_excel требует подтверждения).
  for (const id of confirms) {
    const c = await post('/api/mimir-chat/confirm', { id, action: 'ok' }, token);
    let j = null;
    try { j = JSON.parse(c.text); } catch (_) { j = null; }
    console.log('\nconfirm: HTTP ' + c.status + ' | status=' + (j && j.status));
    const res = String((j && j.result) || '');
    console.log('result: ' + res.slice(0, 220));
    const a = require('../src/services/mimir-artifacts').extractArtifacts(
      (j && j.tool) || 'make_excel', res);
    for (const x of a) arts.push(x);
    console.log('артефактов из /confirm: ' + a.length);
  }

  // ── Скачивание ─────────────────────────────────────────────────────────
  console.log('\n=== файлы ===');
  let ok = 0;
  for (const a of arts) {
    if (!/\.xlsx$/i.test(a.name || '')) continue;
    try {
      const r = await get(a.download_url || a.url, token);
      const good = r.status === 200 && r.size > 0 && /^504b/.test(r.head);
      console.log((good ? 'PASS ' : 'FAIL ') + a.name
        + ' | HTTP ' + r.status + ' | ' + r.size + ' Б'
        + ' | подпись ' + r.head);
      if (good) ok += 1;
    } catch (e) {
      console.log('FAIL ' + a.name + ': ' + e.message);
    }
  }

  // ── История ────────────────────────────────────────────────────────────
  const conv = (await db.query(
    'SELECT id FROM mimir_conversations WHERE user_id = $1 ORDER BY id DESC LIMIT 1',
    [user.id])).rows[0];
  const rows = (await db.query(
    `SELECT id, metadata->'files' AS files FROM mimir_messages
      WHERE conversation_id = $1 ORDER BY id DESC LIMIT 3`, [conv.id])).rows;
  console.log('\n=== история (переживёт F5) ===');
  for (const r of rows) {
    const n = Array.isArray(r.files) ? r.files.length : 0;
    console.log('#' + r.id + ' files=' + n
      + (n ? ' → ' + r.files.map((f) => f.name).join(', ') : ''));
  }

  console.log('\nИТОГ: ' + (ok ? 'PASS — xlsx пришёл и скачивается' : 'FAIL — файла нет'));
  await db.end();
  process.exit(ok ? 0 : 1);
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
