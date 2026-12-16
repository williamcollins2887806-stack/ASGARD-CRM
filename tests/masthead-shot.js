'use strict';
/** Снимает только шапку бланка — проверить логотип и текст. */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const HTML = path.join(__dirname, '..', 'tmp', 'regulation-official.html');
const OUT = path.join(__dirname, 'screenshots', 'pdf-preview', 'masthead.png');

(async () => {
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox', '--allow-file-access-from-files'],
    protocolTimeout: 120000
  });
  const p = await b.newPage();
  await p.setViewport({ width: 794, height: 1123, deviceScaleFactor: 3 });
  await p.goto('file:///' + HTML.replace(/\\/g, '/'), { waitUntil: 'networkidle0', timeout: 60000 });
  await new Promise((r) => setTimeout(r, 600));
  const el = await p.$('.masthead');
  const box = await el.boundingBox();
  const imgOk = await p.evaluate(() => {
    const i = document.querySelector('.masthead .logo img');
    if (!i) return 'нет img';
    return {
      complete: i.complete,
      naturalW: i.naturalWidth,
      naturalH: i.naturalHeight,
      srcLen: (i.getAttribute('src') || '').length,
      renderedW: Math.round(i.getBoundingClientRect().width),
      renderedH: Math.round(i.getBoundingClientRect().height)
    };
  });
  console.log('логотип: ' + JSON.stringify(imgOk));
  console.log('шапка: ' + Math.round(box.width) + 'x' + Math.round(box.height));
  await el.screenshot({ path: OUT });
  await b.close();
  console.log('снято: ' + OUT);
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
