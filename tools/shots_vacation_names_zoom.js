'use strict';
/** Крупный снимок колонки ФИО + замеры: не обрезано ли имя, остаток, кнопка. */
const { chromium } = require('playwright');
const path = require('path');

const BASE = process.env.TEST_BASE_URL || 'http://127.0.0.1:3100';
const OUT = path.join(__dirname, '..', 'tests', 'reports', 'vacation-grid');

async function login(page, l) {
  const lg = await page.request.post(BASE + '/api/auth/login', { data: { login: l, password: 'Test123!' } });
  const j = await lg.json();
  const t0 = j.token;
  const pr = await page.request.post(BASE + '/api/auth/verify-pin', { headers: { Authorization: 'Bearer ' + t0 }, data: { pin: '0000' } });
  const pj = await pr.json();
  return { token: pj.token || t0, user: j.user };
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1680, height: 1000 }, deviceScaleFactor: 3 });
  const page = await ctx.newPage();
  const c = await login(page, 'n.androsov');
  await page.goto(BASE + '/', { waitUntil: 'commit' });
  await page.evaluate(([t, u]) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify(u));
    if (u && u.permissions) localStorage.setItem('asgard_permissions', JSON.stringify(u.permissions));
  }, [c.token, c.user]);
  await page.goto(BASE + '/#/vacation-schedule', { waitUntil: 'commit' });
  await page.waitForSelector('.vs-tablewrap', { timeout: 30000 });
  await page.waitForTimeout(1400);
  await page.evaluate(() => {
    const b = document.querySelector('[data-vs-goto-month="2"]');
    if (b) b.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  await page.waitForTimeout(800);

  // Крупный снимок левой части: ФИО + первые 10 дней
  const box = await page.evaluate(() => {
    const n = document.querySelector('.vs-row .vs-name');
    const d = document.querySelector('.vs-row .vs-d');
    const r = n.getBoundingClientRect();
    return { x: 0, y: r.y - 6, width: r.width + (d ? d.getBoundingClientRect().width * 10 : 300), height: Math.min(600, r.height * 12) };
  });
  await page.screenshot({ path: path.join(OUT, '20-names-zoom.png'), clip: box });

  const fit = await page.evaluate(() => {
    return Array.from(document.querySelectorAll('.vs-body .vs-name')).slice(0, 12).map((n) => {
      const name = n.querySelector('.vs-who__n');
      const left = n.querySelector('.vs-left');
      return {
        fio: name ? name.textContent.trim() : '',
        nameClipped: name ? name.scrollWidth > name.clientWidth + 1 : null,
        leftTxt: left ? left.textContent.trim() : null,
        leftClipped: left ? left.scrollWidth > left.clientWidth + 1 : null,
        rowH: Math.round(n.getBoundingClientRect().height),
      };
    });
  });
  const clipped = fit.filter((f) => f.nameClipped || f.leftClipped);
  console.log(JSON.stringify(fit.slice(0, 6), null, 1));
  console.log('обрезано:', clipped.length ? JSON.stringify(clipped) : 'нет');
  console.log('высоты строк:', Array.from(new Set(fit.map((f) => f.rowH))).join(','));
  await browser.close();
})().catch((e) => { console.error('CRASH:', e.message); process.exit(1); });
