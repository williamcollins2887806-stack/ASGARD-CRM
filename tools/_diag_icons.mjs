/**
 * Диагностика: почему TingIcons не появился на странице.
 * Печатает, какие скрипты загрузились и что лежит в window.
 */
import { chromium } from 'playwright';

const PORT = Number(process.argv[2] || 8899);
const browser = await chromium.launch();
const page = await browser.newPage();

const failed = [];
page.on('requestfailed', (r) => failed.push(r.url() + ' :: ' + (r.failure()?.errorText || '')));
page.on('pageerror', (e) => failed.push('PAGEERROR ' + String(e).slice(0, 160)));
page.on('console', (m) => {
  if (m.type() === 'error') failed.push('CONSOLE ' + m.text().slice(0, 160));
});

await page.goto(`http://127.0.0.1:${PORT}/ting/`, { waitUntil: 'load' });
await page.waitForTimeout(2500);

const info = await page.evaluate(() => ({
  hasPaths: typeof window.TingIconPaths,
  pathsKeys: Object.keys(window.TingIconPaths || {}).length,
  hasIcons: typeof window.TingIcons,
  iconsKeys: Object.keys(window.TingIcons || {}).length,
  scripts: Array.from(document.scripts).map((s) => s.src.split('/').pop()).filter(Boolean),
}));

console.log('TingIconPaths:', info.hasPaths, 'ключей:', info.pathsKeys);
console.log('TingIcons:', info.hasIcons, 'ключей:', info.iconsKeys);
console.log('скрипты на странице:', info.scripts.join(', '));
console.log('проблемы:', failed.length);
failed.slice(0, 8).forEach((f) => console.log('  -', f));

await browser.close();
