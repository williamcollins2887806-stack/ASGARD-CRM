/* Мобильный скролл: страница не должна ехать вбок и не должна зуммироваться. */
const path = require('path');
const { chromium } = require(path.join(__dirname, '..', '..', 'prototypes', 'huginn', 'node_modules', 'playwright'));

const BASE = process.env.FACE_URL || 'http://127.0.0.1:3301/app/';
const USER = process.env.FACE_USER || '';
const PASS = process.env.FACE_PASS || '';

const DEVICES = [
  { name: 'iPhone SE', width: 375, height: 667 },
  { name: 'iPhone 12', width: 390, height: 844 },
  { name: 'Android узкий', width: 360, height: 800 },
  { name: 'Планшет', width: 768, height: 1024 },
];

(async () => {
  const browser = await chromium.launch();
  const results = [];

  for (const dev of DEVICES) {
    const ctx = await browser.newContext({
      viewport: { width: dev.width, height: dev.height },
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      ...(USER ? { httpCredentials: { username: USER, password: PASS } } : {}),
    });
    const page = await ctx.newPage();
    await page.goto(BASE, { waitUntil: 'networkidle', timeout: 45000 });

    const tabs = ['home', 'enroll', 'identify', 'verify', 'lab', 'events', 'settings'];
    let worst = 0;
    let worstTab = '';
    for (const t of tabs) {
      await page.click(`.tab[data-tab="${t}"]`);
      await page.waitForTimeout(600);
      const m = await page.evaluate(() => ({
        scrollW: document.documentElement.scrollWidth,
        clientW: document.documentElement.clientWidth,
        bodyScrollW: document.body.scrollWidth,
        bodyClientW: document.body.clientWidth,
      }));
      const overflow = Math.max(
        m.scrollW - m.clientW,
        m.bodyScrollW - m.bodyClientW
      );
      if (overflow > worst) { worst = overflow; worstTab = t; }
    }

    // пробуем смахнуть вбок — скролл не должен сдвинуться
    await page.click('.tab[data-tab="home"]');
    await page.waitForTimeout(400);
    await page.evaluate(() => window.scrollTo(60, 0));
    await page.waitForTimeout(300);
    const scrolledX = await page.evaluate(() => window.scrollX);

    results.push({
      device: dev.name,
      overflow: worst,
      worstTab,
      scrolledX,
      ok: worst <= 1 && scrolledX === 0,
    });
    await ctx.close();
  }

  await browser.close();
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.device}: перелив ${r.overflow}px`
      + (r.worstTab ? ` (${r.worstTab})` : '') + `, сдвиг вбок ${r.scrolledX}px`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} PASS`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
