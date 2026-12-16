'use strict';
/** Диагностика: открывается ли чат Мимира и появляется ли кнопка Live. */
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
function env(key) {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*(.+)$'));
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

(async () => {
  const token = jwt.sign(
    { id: 1, login: 'admin', role: 'ADMIN', pinVerified: true, mustChangePassword: false },
    env('JWT_SECRET'),
    { expiresIn: '2h' }
  );

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript((t) => {
    try { localStorage.setItem('asgard_token', t); localStorage.setItem('token', t); } catch (_) {}
  }, token);

  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message.slice(0, 200)));
  page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text().slice(0, 150)); });

  await page.goto('http://127.0.0.1:3199/', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(5000);

  // Открываем страницу Мимира по маршруту, затем сам чат.
  await page.goto('http://127.0.0.1:3199/#/mimir', { waitUntil: 'commit', timeout: 30000 });
  await page.waitForTimeout(4000);
  await page.evaluate(() => {
    if (window.AsgardMimirChat && typeof window.AsgardMimirChat.open === 'function') {
      window.AsgardMimirChat.open();
    }
  });
  await page.waitForTimeout(3500);

  const info = await page.evaluate(() => ({
    url: location.href,
    head: !!document.querySelector('[data-mca-head]'),
    liveBtn: !!document.querySelector('[data-mca-live]'),
    overlay: !!document.querySelector('.mlv-overlay'),
    headHtml: (document.querySelector('[data-mca-head]') || {}).outerHTML
      ? document.querySelector('[data-mca-head]').outerHTML.slice(0, 400)
      : null,
  }));
  console.log(JSON.stringify(info, null, 1));
  console.log('ошибки:', errs.slice(0, 6));
  await page.screenshot({ path: 'tmp/diag2.png' });
  await browser.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
