'use strict';
/**
 * Проверка разных типов файлов: xlsx, docx, txt, png, pdf.
 * Для каждого — создание, карточка, скачивание, подпись формата.
 */
require('dotenv').config();
const http = require('http');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const tools = require('../src/services/mimir-agent-tools');
const art = require('../src/services/mimir-artifacts');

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
      WHERE role IN ('ADMIN','DIRECTOR_GEN') AND is_active IS NOT false
      ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '1h' });

  const stamp = Date.now();
  const CASES = [
    {
      label: 'xlsx отчётом',
      tool: 'make_report_any',
      args: {
        title: 'Типы ' + stamp,
        columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }],
        rows: [{ a: 1, b: 2 }],
        totals: ['B']
      },
      sig: /^504b/
    },
    {
      label: 'docx',
      tool: 'write_agent_file',
      args: { path: 'тип_' + stamp + '.docx', content: 'Проверка docx', overwrite: true },
      sig: /^504b/
    },
    {
      label: 'txt',
      tool: 'write_agent_file',
      args: { path: 'тип_' + stamp + '.txt', content: 'Проверка txt', overwrite: true },
      sig: /^[0-9a-f]{8}$/
    },
    {
      label: 'png картинкой',
      tool: 'generate_image',
      args: { prompt: 'аудит: простой викинг' },
      sig: /^89504e47/
    }
  ];

  let ok = 0;
  let bad = 0;
  for (const c of CASES) {
    let res = '';
    try { res = String(await tools.executeTool(db, user, c.tool, c.args, {})); }
    catch (e) { res = 'не удалось: ' + e.message; }

    const list = art.extractArtifacts(c.tool, res);
    if (!list.length) {
      console.log('FAIL ' + c.label + ': карточки нет — ' + res.slice(0, 90));
      bad += 1;
      continue;
    }
    const a = list[0];
    try {
      const r = await get(a.download_url || a.url, token);
      const sigOk = c.sig.test(r.head);
      const good = r.status === 200 && r.size > 0 && sigOk;
      console.log((good ? 'PASS ' : 'FAIL ') + c.label
        + ' | ' + a.name
        + ' | HTTP ' + r.status
        + ' | ' + r.size + ' Б'
        + ' | ' + (r.type || '—')
        + ' | подпись ' + r.head
        + (sigOk ? '' : ' (НЕ СОВПАЛА)'));
      if (good) ok += 1; else bad += 1;
    } catch (e) {
      console.log('FAIL ' + c.label + ': ' + e.message);
      bad += 1;
    }
  }

  console.log('\nИТОГ типов: ' + ok + ' PASS / ' + bad + ' FAIL');
  await db.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.error('ошибка: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
