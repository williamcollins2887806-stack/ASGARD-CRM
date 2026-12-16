'use strict';
/**
 * Playwright UI-smoke контура заявок на клоне :3100.
 * Роли: PROC / DIRECTOR_GEN / BUH — десктоп + мобильный /m/.
 */
process.env.DB_NAME = process.env.CLONE_DB_NAME || 'asgard_crm_test';
require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { getToken, BASE_URL, ACCOUNTS } = require('./config');

const BASE = process.env.TEST_BASE_URL || BASE_URL || 'http://127.0.0.1:3100';
let pass = 0; let fail = 0;
const findings = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}${extra ? ' — ' + extra : ''}`); }
  else { fail++; findings.push(name + (extra ? ' — ' + extra : '')); console.log(`  FAIL  ${name}${extra ? ' — ' + extra : ''}`); }
}

async function dismissBlockers(page) {
  await page.evaluate(() => {
    document.querySelectorAll('.modal-backdrop,.toast-container,[data-call-overlay],.incoming-call')
      .forEach((el) => { try { el.remove(); } catch (_) {} });
    document.body.style.overflow = 'auto';
  }).catch(() => {});
}

async function injectSession(page, role, pathAfter) {
  const acc = ACCOUNTS.find((a) => a.role === role);
  const token = await getToken(role);
  await page.goto('about:blank');
  await page.goto(BASE + '/', { waitUntil: 'commit', timeout: 60000 });
  await page.evaluate((t) => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('token', t);
  }, token);
  await page.goto(BASE + pathAfter, { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(2000);
  await dismissBlockers(page);
  await page.waitForTimeout(400);
  await dismissBlockers(page);
  const info = await page.evaluate(() => ({
    tok: !!localStorage.getItem('asgard_token'),
    hash: location.hash,
    path: location.pathname,
    body: (document.body && document.body.innerText || '').slice(0, 240),
  }));
  ok(`session ${role} ${pathAfter}`, info.tok, `${acc.login} → ${info.path}${info.hash}`);
  return info;
}

(async () => {
  // health
  const h = await fetch(BASE + '/api/health').catch(() => null);
  if (!h || !h.ok) {
    console.error('Клон :3100 недоступен');
    process.exit(2);
  }

  const browser = await chromium.launch({ headless: true });
  const outDir = path.join(__dirname, 'screenshots', 'request-contour-ui');
  fs.mkdirSync(outDir, { recursive: true });

  try {
    // DIRECTOR desktop
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message || e)));
      const info = await injectSession(page, 'DIRECTOR_GEN', '/#/approval-payment');
      await page.screenshot({ path: path.join(outDir, '01-dir-desktop.png'), fullPage: true });
      ok('desktop DIR: hash approval-payment', /approval-payment/.test(info.hash || ''), info.hash);
      ok('desktop DIR: не сплэш логина', !/Вальгалла продаж|коснитесь, чтобы пропусти/i.test(info.body || ''), info.body.slice(0, 80));
      ok('desktop DIR: 0 pageerror', errs.length === 0, errs.slice(0, 2).join(' | '));
      await ctx.close();
    }

    // BUH desktop
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message || e)));
      const info = await injectSession(page, 'BUH', '/#/approval-payment');
      await page.screenshot({ path: path.join(outDir, '02-buh-desktop.png'), fullPage: true });
      ok('desktop BUH: hash approval-payment', /approval-payment/.test(info.hash || ''), info.hash);
      ok('desktop BUH: не сплэш логина', !/Вальгалла продаж|коснитесь, чтобы пропусти/i.test(info.body || ''), info.body.slice(0, 80));
      ok('desktop BUH: 0 pageerror', errs.length === 0, errs.slice(0, 2).join(' | '));
      await ctx.close();
    }

    // PROC desktop
    {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message || e)));
      const info = await injectSession(page, 'PROC', '/#/procurement');
      await page.screenshot({ path: path.join(outDir, '03-proc-desktop.png'), fullPage: true });
      ok('desktop PROC: hash procurement', /procurement/.test(info.hash || ''), info.hash);
      ok('desktop PROC: код знает Приложить счёт',
        fs.readFileSync(path.join(__dirname, '..', 'public/assets/js/procurement-page.js'), 'utf8').includes('Приложить счёт'));
      ok('desktop PROC: 0 pageerror', errs.length === 0, errs.slice(0, 2).join(' | '));
      await ctx.close();
    }

    // DIRECTOR mobile
    {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15',
      });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message || e)));
      const info = await injectSession(page, 'DIRECTOR_GEN', '/m/approvals');
      await page.screenshot({ path: path.join(outDir, '04-dir-mobile.png'), fullPage: true });
      ok('mobile DIR: path /m/approvals', /\/m\/approvals/.test(info.path || ''), info.path);
      ok('mobile DIR: 0 pageerror', errs.length === 0, errs.slice(0, 3).join(' | '));
      await ctx.close();
    }

    // PROC mobile
    {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15',
      });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message || e)));
      const info = await injectSession(page, 'PROC', '/m/my-requests');
      await page.screenshot({ path: path.join(outDir, '05-proc-mobile.png'), fullPage: true });
      ok('mobile PROC: path /m/my-requests', /my-requests/.test(info.path || ''), info.path);
      ok('mobile PROC: 0 pageerror', errs.length === 0, errs.slice(0, 3).join(' | '));
      await ctx.close();
    }

    // BUH mobile
    {
      const ctx = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15',
      });
      const page = await ctx.newPage();
      const errs = [];
      page.on('pageerror', (e) => errs.push(String(e.message || e)));
      const info = await injectSession(page, 'BUH', '/m/approvals');
      await page.screenshot({ path: path.join(outDir, '06-buh-mobile.png'), fullPage: true });
      ok('mobile BUH: path /m/approvals', /\/m\/approvals/.test(info.path || ''), info.path);
      ok('mobile BUH: 0 pageerror', errs.length === 0, errs.slice(0, 3).join(' | '));
      await ctx.close();
    }
  } finally {
    await browser.close();
  }

  console.log(`\nИТОГ UI: PASS=${pass} FAIL=${fail}`);
  console.log('Скриншоты:', outDir);
  if (fail) {
    console.log('Провалы:\n - ' + findings.join('\n - '));
    process.exit(1);
  }
})().catch((e) => { console.error(e); process.exit(1); });
