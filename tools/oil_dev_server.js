/**
 * Минимальный статический сервер для визуальной приёмки игры.
 * Запуск: node tools/oil_dev_server.js [port] [root]
 *
 * Не тянет зависимости: игры живут в public/game/oil-asgard, а http-server
 * под Windows падает при старте из скрипта.
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = Number(process.argv[2]) || 8777;
const ROOT = path.resolve(process.argv[3] || path.join(__dirname, '..', 'public', 'game', 'oil-asgard'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  let file = path.join(ROOT, url === '/' ? '/index.html' : url);

  // не выпускаем за пределы корня
  if (!file.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
    file = path.join(file, 'index.html');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`oil dev server on http://127.0.0.1:${PORT} (root ${ROOT})`);
});
