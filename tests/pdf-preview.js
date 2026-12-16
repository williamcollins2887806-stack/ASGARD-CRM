'use strict';
/** Рендерю страницы PDF в PNG, чтобы посмотреть глазами. */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const PDF = process.argv[2];
const OUT = process.argv[3] || path.join(__dirname, 'screenshots', 'pdf-preview');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox'],
    protocolTimeout: 180000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 1240, height: 1754 });
  const url = 'file:///' + PDF.replace(/\\/g, '/');
  await p.goto(url, { waitUntil: 'networkidle0', timeout: 60000 }).catch(() => {});
  // Chrome pdf viewer: используем canvas-рендер через pdf.js недоступен,
  // поэтому считаем страницы из PDF и снимаем через встроенный viewer.
  await new Promise((r) => setTimeout(r, 2500));
  await p.screenshot({ path: path.join(OUT, 'page-1.png') });
  console.log('снято: ' + path.join(OUT, 'page-1.png'));
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
