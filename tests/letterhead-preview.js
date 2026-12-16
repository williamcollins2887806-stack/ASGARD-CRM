'use strict';
/**
 * Снимаю официальный бланк постранично (A4 = 794x1123 CSS px при 96dpi,
 * берём 2x для читаемости) — это ровно то, что печатается в PDF.
 */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const HTML = process.argv[2] || path.join(__dirname, '..', 'tmp', 'regulation-official.html');
const OUT = path.join(__dirname, 'screenshots', 'pdf-preview');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--allow-file-access-from-files'],
    protocolTimeout: 180000
  });
  const p = await b.newPage();
  // A4 при 96 dpi: 794 x 1123
  await p.setViewport({ width: 794, height: 1123, deviceScaleFactor: 2 });
  await p.goto('file:///' + HTML.replace(/\\/g, '/'), { waitUntil: 'networkidle0', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 800));

  const total = await p.evaluate(() => document.body.scrollHeight);
  const pages = Math.ceil(total / 1123);
  console.log('высота: ' + total + ', страниц ~' + pages);

  for (let i = 0; i < pages; i++) {
    await p.evaluate((y) => window.scrollTo(0, y), i * 1123);
    await new Promise((r) => setTimeout(r, 250));
    await p.screenshot({
      path: path.join(OUT, 'p' + String(i + 1).padStart(2, '0') + '.png'),
      clip: { x: 0, y: i * 1123, width: 794, height: Math.min(1123, total - i * 1123) },
      captureBeyondViewport: true
    });
  }
  console.log('снято страниц: ' + pages);
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
