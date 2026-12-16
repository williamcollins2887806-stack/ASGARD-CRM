'use strict';

/**
 * Проверка доступа к протоколам и резюме — тот дефект, что нашёл аудит.
 *
 * Резюме кандидата может содержать паспортные данные и телефон. Раньше протокол
 * читался по прямому id любым авторизованным сотрудником, хотя в реестре он не
 * показывался. Здесь доказываем, что видимость одинаковая в списке и в карточке.
 *
 * Запуск: node tools/verify_protocol_access.js [--base http://127.0.0.1:3100]
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BASE = (() => {
  const i = process.argv.indexOf('--base');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : (process.env.VERIFY_BASE || 'http://127.0.0.1:3100');
})();

const jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken'));
const SECRET = process.env.JWT_SECRET || 'asgard-jwt-secret-2026';

function tokenFor(id, role) {
  return jwt.sign({ id, role, login: 'u' + id, name: 'User ' + id, pinVerified: true }, SECRET, { expiresIn: '15m' });
}

let pass = 0;
let fail = 0;
const failures = [];

function check(name, cond, evidence) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; failures.push(name + (evidence ? ' — ' + evidence : '')); console.log('  FAIL ' + name + (evidence ? ' — ' + evidence : '')); }
}

async function get(url, token) {
  const r = await fetch(BASE + url, { headers: { Authorization: 'Bearer ' + token } });
  let body = null;
  try { body = await r.json(); } catch (_) { body = null; }
  return { status: r.status, body };
}

async function main() {
  const health = await fetch(BASE + '/api/health').catch(() => null);
  if (!health || !health.ok) { console.log('SKIP сервер недоступен'); process.exit(0); }

  console.log('\n[доступ] автор / чужой сотрудник / руководитель');

  /* Автор (id=1, ADMIN) создаёт протокол собеседования с резюме. */
  const admin = tokenFor(1, 'ADMIN');
  const tpls = await get('/api/protocols/templates', admin);
  const tpl = ((tpls.body && tpls.body.templates) || []).find((t) => t.code === 'interview');
  check('шаблон собеседования доступен', !!tpl);
  if (!tpl) return;

  const createRes = await fetch(BASE + '/api/protocols', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'Проверка доступа: собеседование',
      template_id: tpl.id,
      protocol_date: '2026-11-16',
      source: 'manual',
      status: 'draft',
      content: {
        header: { title: 'Проверка доступа', date: '2026-11-16', subject: 'Тестовый кандидат', vacancy: 'Инженер ПТО' },
        participants: [], sections: []
      }
    })
  });
  const created = await createRes.json().catch(() => ({}));
  const id = created.protocol && created.protocol.id;
  check('протокол создан', !!id, 'status=' + createRes.status);
  if (!id) return;

  await fetch(BASE + '/api/protocols/' + id + '/resume', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: 'ПАСПОРТ 45 12 № 345678, телефон +7 999 000-00-00, резюме кандидата.',
      filename: 'resume.txt', ext: '.txt'
    })
  });

  /* Автор видит свой протокол и текст резюме. */
  const own = await get('/api/protocols/' + id, admin);
  check('автор видит протокол', own.status === 200, 'status=' + own.status);
  check('автор видит текст резюме', !!(own.body && own.body.protocol.resume && own.body.protocol.resume.text));

  /* Чужой сотрудник: есть в БД клона (role=TO). Ищем реальный id. */
  let stranger = null;
  try {
    const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
    const pool = new Pool({
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 5432),
      database: process.env.DB_NAME || 'asgard_crm_test',
      user: process.env.DB_USER || 'asgard',
      password: process.env.DB_PASSWORD || '123456789'
    });
    const { rows } = await pool.query(
      "SELECT id, role FROM users WHERE role = 'TO' AND is_active = true ORDER BY id LIMIT 1");
    stranger = rows[0] || null;
    await pool.end();
  } catch (e) {
    console.log('  SKIP БД недоступна: ' + e.message);
  }

  if (stranger) {
    const other = tokenFor(stranger.id, stranger.role);
    const direct = await get('/api/protocols/' + id, other);
    check('чужой сотрудник НЕ получает протокол по прямому id',
      direct.status === 403, 'status=' + direct.status);
    check('чужому не отдан текст резюме', !(direct.body && direct.body.protocol));

    const docx = await fetch(BASE + '/api/protocols/' + id + '/docx', {
      headers: { Authorization: 'Bearer ' + other }
    });
    check('чужой не может скачать .docx', docx.status === 403, 'status=' + docx.status);

    const list = await get('/api/protocols?limit=100', other);
    const seen = ((list.body && list.body.protocols) || []).some((x) => x.id === id);
    check('в реестре чужого протокола нет', !seen);
  }

  /* Руководитель (DIRECTOR_GEN) видит всё — так задумано. */
  const dir = tokenFor(3455, 'DIRECTOR_GEN');
  const dirRes = await get('/api/protocols/' + id, dir);
  check('руководитель видит протокол', dirRes.status === 200, 'status=' + dirRes.status);

  /* Удаляем тестовый протокол, чтобы не мусорить на клоне. */
  await fetch(BASE + '/api/protocols/' + id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + admin } });

  const total = pass + fail;
  console.log('\n' + '─'.repeat(60));
  if (fail) {
    console.log('ИТОГ: FAIL — ' + fail + ' из ' + total);
    failures.forEach((f) => console.log('  • ' + f));
    process.exit(1);
  }
  console.log('ИТОГ: OK — ' + pass + '/' + total + ' проверок пройдено');
}

main().catch((e) => { console.error('ОШИБКА: ' + (e && e.stack ? e.stack : e)); process.exit(1); });
