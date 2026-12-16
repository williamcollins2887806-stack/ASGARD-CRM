/**
 * D-426: скриншоты десктопного Тинга + контроль ошибок в консоли.
 *
 * Открывает публичную страницу через локальный сервер (public/ как корень —
 * как на проде), снимает экран и возвращает число ошибок JS. Ноль ошибок —
 * обязательное условие, «выглядит нормально» не считается.
 *
 * Запуск: node tools/shots_web_ting.mjs [порт]
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'ting-tv-rn', 'preview', 'real');
mkdirSync(outDir, { recursive: true });

const PORT = Number(process.argv[2] || 8899);
const BASE = `http://127.0.0.1:${PORT}`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });

const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR: ' + String(e).slice(0, 300)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text().slice(0, 200));
});

await page.goto(`${BASE}/ting/`, { waitUntil: 'commit' });
await page.waitForTimeout(3500);
await page.screenshot({ path: join(outDir, 'web-01-ting.png') });

const info = await page.evaluate(() => ({
  title: document.title,
  text: document.body.innerText.replace(/\s+/g, ' ').trim().slice(0, 200),
  bg: getComputedStyle(document.body).backgroundColor,
  font: getComputedStyle(document.body).fontFamily.slice(0, 60),
  docH: document.documentElement.scrollHeight,
}));

console.log('title:', info.title);
console.log('текст:', info.text);
console.log('фон:', info.bg);
console.log('шрифт:', info.font);
console.log('высота документа:', info.docH, '(экран 900)');
console.log('ошибок JS:', errors.length);
errors.slice(0, 6).forEach((e) => console.log('  -', e));

await browser.close();
if (errors.length) {
  console.log('\nПРОВАЛ: на странице есть ошибки JS');
  process.exit(1);
}
console.log('\nPASS: страница открылась без ошибок, скриншот web-01-ting.png');
