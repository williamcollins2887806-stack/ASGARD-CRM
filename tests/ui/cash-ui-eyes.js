'use strict';
const { chromium, devices } = require('playwright');
const { getToken } = require('../config');
const OUT = 'tests/reports/cash-contour-20261203/ui';

async function go(role, path, shot, clickSel) {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext(
    path.startsWith('/m')
      ? { ...devices['iPhone 13'] }
      : { viewport: { width: 1440, height: 900 } }
  );
  const page = await ctx.newPage();
  const token = await getToken(role);
  await page.goto('http://127.0.0.1:3100' + (path.startsWith('/m') ? '/m/' : '/'), { waitUntil: 'commit' });
  await page.evaluate((tok) => { localStorage.setItem('asgard_token', tok); }, token);
  await page.goto('http://127.0.0.1:3100' + path, { waitUntil: 'commit' });
  await page.waitForTimeout(2000);
  await page.evaluate(() => {
    document.querySelectorAll('#asgard-presence-week,.pg-scene,.pgm-scene,#asgard-theme-selector,.modalback')
      .forEach((e) => e.remove());
    if (document.body) document.body.style.overflow = 'auto';
  });
  await page.waitForTimeout(400);
  if (clickSel) {
    const loc = page.locator(clickSel).first();
    if (await loc.count()) {
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      await loc.click({ force: true });
    } else if (clickSel.includes('statement')) {
      await page.evaluate(() => {
        if (window.AsgardCashAdminPage?.switchTab) AsgardCashAdminPage.switchTab('statement');
      });
    }
    await page.waitForTimeout(1400);
    await page.evaluate(() => {
      document.querySelectorAll('#asgard-presence-week,.pg-scene,.pgm-scene').forEach((e) => e.remove());
    });
  }
  const text = await page.evaluate(() => document.body.innerText);
  const info = {
    role,
    path,
    where: await page.evaluate(() => location.hash || location.pathname),
    hasExcel: /Excel|XLSX/i.test(text),
    hasSpend: /Списать/i.test(text),
    hasAdjust: /Корректировка/i.test(text),
    hasOwnMoney: /свои|отрицат|минус/i.test(text),
    snippet: text.replace(/\s+/g, ' ').slice(0, 320),
  };
  console.log(JSON.stringify(info));
  await page.screenshot({ path: `${OUT}/${shot}`, fullPage: true });
  await browser.close();
  return info;
}

(async () => {
  const rows = [];
  rows.push(await go('DIRECTOR_COMM', '/#/cash-admin', 'vanilla/dir-stmt-excel.png', '#tab-btn-statement'));
  rows.push(await go('BUH', '/#/cash-admin', 'vanilla/buh-stmt-excel.png', '#tab-btn-statement'));
  rows.push(await go('OFFICE_MANAGER', '/#/cash?quickExpense=1', 'vanilla/om-spend-clean.png', null));
  rows.push(await go('HEAD_TO', '/#/cash', 'vanilla/head_to-home-clean.png', '[data-tab="spend"]'));
  rows.push(await go('PM', '/#/cash', 'vanilla/pm-home-clean.png', null));
  rows.push(await go('OFFICE_MANAGER', '/m/cash', 'mobile/om-cash-clean.png', 'button[aria-label="Списать"]'));
  rows.push(await go('HEAD_TO', '/m/cash', 'mobile/head_to-spend.png', 'button[aria-label="Списать"]'));
  rows.push(await go('DIRECTOR_COMM', '/m/cash-admin', 'mobile/dir-admin-stmt.png', 'button[aria-label="Выписка кассы"]'));
  rows.push(await go('BUH', '/m/cash-admin', 'mobile/buh-admin-stmt.png', 'button[aria-label="Выписка кассы"]'));
  const fs = require('fs');
  fs.writeFileSync(`${OUT}/EYES.json`, JSON.stringify(rows, null, 2));
  console.log('\nEYES done', rows.length);
})().catch((e) => { console.error(e); process.exit(1); });
