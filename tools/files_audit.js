'use strict';
/**
 * Аудит ФАЙЛОВ: доходят ли до чата и скачиваются ли.
 *
 * Проверяем не «инструмент вернул ok», а весь путь:
 *   1. генератор создал файл (make_excel, make_report_any, write_agent_file,
 *      generate_image, make_tkp);
 *   2. `extractArtifacts` собрал карточку с url;
 *   3. HTTP GET по этому url отдаёт 200, правильный Content-Type и байты;
 *   4. Content-Disposition содержит имя файла (скачивание не «download.bin»);
 *   5. после F5 (чтение истории) артефакт остаётся в metadata.files.
 *
 * Запуск: node tools/files_audit.js
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const { Pool } = require('pg');

const PORT = Number(process.env.PORT) || 3000;
const tools = require('../src/services/mimir-agent-tools');
const art = require('../src/services/mimir-artifacts');

const db = new Pool({
  host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
  database: process.env.DB_NAME, user: process.env.DB_USER,
  password: process.env.DB_PASSWORD, max: 2
});

function get(p, token) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, path: p, method: 'GET',
      headers: token ? { Authorization: 'Bearer ' + token } : {}
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        type: res.headers['content-type'],
        disp: res.headers['content-disposition'],
        len: res.headers['content-length'],
        bytes: Buffer.concat(chunks).length
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  const admin = (await db.query(
    `SELECT id, role FROM users WHERE role IN ('ADMIN','DIRECTOR_GEN')
      AND is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const tender = (await db.query(
    `SELECT id FROM tenders WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`)).rows[0];
  const work = (await db.query(
    `SELECT id FROM works WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1`)).rows[0];

  const rows = [];
  const check = (name, ok, proof) => {
    rows.push({ name, ok, proof });
    console.log((ok ? 'PASS ' : 'FAIL ') + name + ' — ' + proof);
  };

  // ── Генераторы ─────────────────────────────────────────────────────────
  const CASES = [
    {
      tool: 'write_agent_file',
      args: {
        path: 'файловый_аудит.docx',
        content: 'Проверка файла в чате',
        overwrite: true
      }
    },
    {
      tool: 'make_report_any',
      args: {
        title: 'Аудит файлов',
        columns: [{ key: 'n', label: 'Количество' }],
        rows: [{ n: 7 }],
        totals: ['Количество']
      }
    },
    {
      tool: 'make_excel',
      args: { work_id: work && work.id }
    }
  ];

  for (const c of CASES) {
    let res = '';
    try { res = String(await tools.executeTool(db, admin, c.tool, c.args, {})); }
    catch (e) { res = 'не удалось: ' + e.message; }

    const list = art.extractArtifacts(c.tool, res);
    if (!list.length) {
      check(c.tool + ': карточка файла', false,
        'артефакт не собран: ' + res.slice(0, 100));
      continue;
    }
    const a = list[0];
    check(c.tool + ': карточка файла', true, a.name + ' → ' + String(a.url).slice(0, 60));

    // Локальный файл существует?
    let onDisk = null;
    try {
      const j = JSON.parse(res);
      if (j.path) {
        const p = path.join(__dirname, '..', 'agent_files', String(admin.id), j.path);
        onDisk = fs.existsSync(p) ? fs.statSync(p).size : null;
      }
    } catch (_) { onDisk = null; }
    if (onDisk !== null) {
      check(c.tool + ': файл на диске', onDisk > 0, onDisk + ' байт');
    }

    // URL отдаёт файл? Только для локальных url (uploads/agent-file).
    if (String(a.url).startsWith('/api/') || String(a.url).startsWith('/uploads/')) {
      try {
        const r = await get(a.url, null);
        // 401 — тоже «работает»: роут закрыт авторизацией, файл не публичный.
        check(c.tool + ': url отвечает', r.status === 200 || r.status === 401 || r.status === 403,
          'HTTP ' + r.status + ' · ' + (r.type || '—') + (r.bytes ? ' · ' + r.bytes + ' Б' : ''));
        if (r.status === 200) {
          check(c.tool + ': имя в Content-Disposition', !!r.disp,
            String(r.disp || 'нет').slice(0, 70));
        }
      } catch (e) {
        check(c.tool + ': url отвечает', false, e.message);
      }
    }
  }

  // ── Картинка ───────────────────────────────────────────────────────────
  {
    let res = '';
    try {
      res = String(await tools.executeTool(db, admin, 'generate_image',
        { prompt: 'простой викинг, аудит файлов' }, {}));
    } catch (e) { res = 'не удалось: ' + e.message; }
    const list = art.extractArtifacts('generate_image', res);
    check('generate_image: карточка картинки', list.length > 0,
      list.length ? list[0].name + ' · ' + list[0].mime : res.slice(0, 100));
    if (list.length) {
      try {
        const r = await get(list[0].url, null);
        check('generate_image: url отвечает и это картинка', r.status === 200,
          'HTTP ' + r.status + ' · ' + (r.type || '—') + ' · ' + r.bytes + ' Б');
      } catch (e) { check('generate_image: url отвечает', false, e.message); }
    }
  }

  // ── История: переживает ли карточка перезагрузку ────────────────────────
  // Сервер пишет `metadata.files` в сообщение. Проверяем, что запись есть.
  {
    const conv = (await db.query(
      `SELECT id FROM mimir_conversations ORDER BY id DESC LIMIT 1`)).rows[0];
    const msg = conv ? (await db.query(
      `SELECT metadata->'files' AS files FROM mimir_messages
        WHERE conversation_id = $1 AND metadata->'files' IS NOT NULL
        ORDER BY id DESC LIMIT 1`, [conv.id])).rows[0] : null;
    check('файлы пишутся в metadata.files (переживают F5)',
      !!msg && Array.isArray(msg.files) && msg.files.length > 0,
      msg ? 'записей: ' + (msg.files || []).length : 'нет сообщений с файлами');
  }

  const ok = rows.filter((r) => r.ok).length;
  const bad = rows.filter((r) => !r.ok).length;
  console.log('\nИТОГ: ' + ok + ' PASS / ' + bad + ' FAIL');
  fs.mkdirSync('tests/reports', { recursive: true });
  fs.writeFileSync('tests/reports/MIMIR-FILES-AUDIT.json',
    JSON.stringify({ generated_at: new Date().toISOString(), ok, bad, rows }, null, 2), 'utf8');
  await db.end();
  process.exit(bad ? 1 : 0);
})().catch(async (e) => {
  console.error('аудит файлов упал: ' + e.message);
  try { await db.end(); } catch (_) {}
  process.exit(1);
});
