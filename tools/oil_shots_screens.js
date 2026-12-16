/**
 * Снимки экранов ASGARD OIL для визуальной приёмки.
 * Запуск: node tools/oil_shots_screens.js
 * Требует: node tools/oil_dev_server.js 8777
 */
'use strict';

const path = require('path');
const { chromium } = require('playwright');

const BASE = process.env.OIL_BASE || 'http://127.0.0.1:8777';
const OUT = path.join(__dirname, '..', 'tmp-shots');

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`PAGEERROR ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`CONSOLE ${m.text()}`); });

  await page.goto(`${BASE}/demo/shot.html?rigs=4&tier=2&oil=99999&runes=250000`, { waitUntil: 'load' });
  await page.waitForFunction('window.__ready===true');
  await page.waitForTimeout(900);

  const shot = async (name) => {
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(OUT, `sc-${name}.png`) });
    console.log(`  ${name}`);
  };
  const close = () => page.evaluate(() => window.__game.ui.closeModal());

  await shot('field');

  await page.click('#aoMenu');
  await shot('menu');

  await page.click('[data-act="settings"]');
  await shot('settings');
  await close();

  await page.click('#aoMenu');
  await page.click('[data-act="rules"]');
  await shot('rules');
  await close();

  await page.click('#aoMenu');
  await page.click('[data-act="boosts"]');
  await shot('boosts');
  await close();

  await page.click('#aoMenu');
  await page.click('[data-act="runes"]');
  await shot('runes');
  await close();

  await page.click('#aoMenu');
  await page.click('[data-act="rating"]');
  await shot('rating');
  await close();

  await page.click('#aoMap');
  await shot('map');
  await close();

  await page.click('#aoField');
  await shot('fieldcard');
  await close();

  await page.click('#aoUpgrade');
  await shot('rigcard');

  // узкий экран
  await page.setViewportSize({ width: 360, height: 640 });
  await close();
  await page.click('#aoMenu');
  await shot('menu-360');
  await close();
  await page.click('#aoMap');
  await shot('map-360');

  console.log(`\nerrors=${errors.length}`);
  if (errors.length) console.log(errors.slice(0, 8).join('\n'));
  await browser.close();
  process.exit(errors.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
