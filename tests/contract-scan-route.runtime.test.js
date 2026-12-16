'use strict';

/**
 * tests/contract-scan-route.runtime.test.js
 *
 * Рантайм-проверка роута GET /api/contracts/:id/file (дефект 25.11.2026).
 *
 * Зачем отдельный тест: статичный гейт (contract-card-modal-open.test.js)
 * проверяет текст исходника, но не доказывает, что файл реально отдаётся.
 * Здесь поднимаем fastify с фейковой БД и настоящим файлом на диске и
 * проверяем три сценария:
 *   1) имя файла содержит `..` — раньше @fastify/static отдавал на такое 403;
 *   2) нет приложенного скана — 404 с понятным текстом;
 *   3) попытка выйти за пределы uploads/ — 400, файл не утекает.
 *
 * БД и авторизация подменяются, внешние сервисы не трогаются.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Fastify = require('fastify');

const ROOT = path.join(__dirname, '..');
const UPLOADS = path.join(ROOT, 'uploads');
const TMP_REL = 'mail/__test_scan_25_11_2026';
const TMP_ABS = path.join(UPLOADS, TMP_REL);
const DIRTY_NAME = 'Договор _ 16 2026 от 5 ноября 2026_г..pdf';

const results = [];
function check(name, fn) {
  try {
    fn();
    results.push({ name, pass: true });
    console.log(`PASS  ${name}`);
  } catch (e) {
    results.push({ name, pass: false, proof: e.message });
    console.log(`FAIL  ${name}\n      ${e.message}`);
  }
}

function buildApp(rowsById) {
  const app = Fastify({ logger: false });
  app.decorate('db', {
    async query(sql, params) {
      if (/FROM contracts WHERE id = \$1/.test(sql)) {
        const row = rowsById[params[0]];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  });
  // Права и авторизацию подменяем: тест про отдачу файла, не про RBAC.
  app.decorate('authenticate', async () => {});
  app.decorate('requireRoles', () => async (req) => { req.user = { id: 1, role: 'ADMIN' }; });
  app.register(require(path.join(ROOT, 'src', 'routes', 'contracts')), { prefix: '/api/contracts' });
  return app;
}

(async () => {
  // Готовим файл с проблемным именем — ровно как в проде (id 204).
  fs.mkdirSync(TMP_ABS, { recursive: true });
  const dirtyAbs = path.join(TMP_ABS, DIRTY_NAME);
  fs.writeFileSync(dirtyAbs, '%PDF-1.4\n% тестовый скан\n');

  const rows = {
    9001: { number: 'Т-9001', file_url: `${TMP_REL}/${DIRTY_NAME}`, file_path: `${TMP_REL}/${DIRTY_NAME}` },
    9002: { number: 'Т-9002', file_url: null, file_path: null },
    9003: { number: 'Т-9003', file_url: '../../../package.json', file_path: '../../../package.json' },
    9004: { number: 'Т-9004', file_url: 'https://drive.google.com/file/d/abc', file_path: null },
  };

  const app = buildApp(rows);
  await app.ready();

  try {
    // 1. Имя с `..` внутри uploads — отдаётся как PDF.
    {
      const r = await app.inject({ method: 'GET', url: '/api/contracts/9001/file' });
      check('скан с `..` в имени отдаётся (не 403)', () => {
        assert.strictEqual(r.statusCode, 200, 'ожидали 200, получили ' + r.statusCode + ' ' + r.payload.slice(0, 200));
      });
      check('скан отдаётся как application/pdf', () => {
        assert.match(String(r.headers['content-type'] || ''), /application\/pdf/,
          'Content-Type: ' + r.headers['content-type']);
      });
      check('скан отдаётся inline (открывается в браузере)', () => {
        assert.match(String(r.headers['content-disposition'] || ''), /inline/,
          'Content-Disposition: ' + r.headers['content-disposition']);
      });
      check('имя файла с кириллицей не ломает заголовок', () => {
        const cd = String(r.headers['content-disposition'] || '');
        assert.ok(/filename\*=UTF-8''/.test(cd), 'нет filename*: ' + cd);
        assert.ok(!/[\r\n]/.test(cd), 'в заголовке перевод строки — инъекция');
      });
    }

    // 2. Скана нет — понятная ошибка, не 500.
    {
      const r = await app.inject({ method: 'GET', url: '/api/contracts/9002/file' });
      check('нет скана → 404 с текстом «не приложен»', () => {
        assert.strictEqual(r.statusCode, 404, 'получили ' + r.statusCode);
        assert.match(r.payload, /не приложен/i, r.payload);
      });
    }

    // 3. Выход за uploads — блокируется.
    {
      const r = await app.inject({ method: 'GET', url: '/api/contracts/9003/file' });
      check('путь наружу uploads/ блокируется (400)', () => {
        assert.strictEqual(r.statusCode, 400, 'получили ' + r.statusCode + ' — файл вне uploads утёк');
      });
    }

    // 4. Внешняя ссылка — редирект, а не поиск файла на диске.
    {
      const r = await app.inject({ method: 'GET', url: '/api/contracts/9004/file' });
      check('внешняя ссылка → редирект на неё', () => {
        assert.ok([301, 302, 303, 307, 308].includes(r.statusCode), 'получили ' + r.statusCode);
        assert.match(String(r.headers.location || ''), /^https:\/\/drive\.google\.com/,
          'location: ' + r.headers.location);
      });
    }

    // 5. Несуществующий договор.
    {
      const r = await app.inject({ method: 'GET', url: '/api/contracts/999999/file' });
      check('несуществующий договор → 404', () => {
        assert.strictEqual(r.statusCode, 404, 'получили ' + r.statusCode);
      });
    }
  } finally {
    await app.close();
    try { fs.rmSync(TMP_ABS, { recursive: true, force: true }); } catch (_) {}
  }

  const failed = results.filter((x) => !x.pass);
  console.log(`\nИТОГ: ${results.length - failed.length}/${results.length} проверок пройдено`);
  if (failed.length) {
    console.log('ПРОВАЛЫ:');
    failed.forEach((f) => console.log('  - ' + f.name + ': ' + f.proof));
    process.exit(1);
  }
})();
