'use strict';
/** Режет длинный скриншот на части по 1000 px — иначе не рассмотреть. */
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');

const SRC = process.argv[2];
const CHUNK = Number(process.argv[3] || 950);

(async () => {
  const b = await puppeteer.launch({
    headless: 'new',
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  });
  const page = await b.newPage();
  const buf = fs.readFileSync(SRC).toString('base64');
  const mime = SRC.endsWith('.png') ? 'image/png' : 'image/jpeg';
  await page.setContent('<html><body style="margin:0"><img id="i" src="data:' + mime + ';base64,' + buf + '"></body></html>');
  await page.waitForSelector('#i');
  const dim = await page.evaluate(() => {
    const i = document.getElementById('i');
    return { w: i.naturalWidth, h: i.naturalHeight };
  });
  const n = Math.ceil(dim.h / CHUNK);
  const dir = path.dirname(SRC);
  const base = path.basename(SRC, path.extname(SRC));

  await page.setViewport({ width: dim.w, height: CHUNK });
  for (let k = 0; k < n; k++) {
    await page.evaluate((d) => window.scrollTo(0, d), k * CHUNK);
    await new Promise((r) => setTimeout(r, 250));
    await page.screenshot({
      path: path.join(dir, base + '-' + String(k + 1).padStart(2, '0') + '.png'),
      clip: { x: 0, y: k * CHUNK, width: dim.w, height: Math.min(CHUNK, dim.h - k * CHUNK) },
      captureBeyondViewport: true
    });
  }
  console.log('нарезано: ' + n + ' файлов по ' + dim.w + 'x' + CHUNK);
  await b.close();
})().catch((e) => { console.log('FATAL ' + e.message); process.exit(1); });
