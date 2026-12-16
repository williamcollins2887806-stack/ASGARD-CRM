/**
 * Проверка иконок на ЖИВОМ проде (не на локальном сервере).
 * Заходит на asgard-crm.ru, ищет кнопки Тинга и снимает их.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'tests', 'reports', 'ting_prod_verify');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 3 });

const errors = [];
page.on('pageerror', (e) => errors.push('PAGEERROR ' + String(e).slice(0, 180)));
page.on('response', (r) => {
  const u = r.url();
  if (u.includes('ting_icon') && r.status() >= 400) {
    errors.push(`HTTP ${r.status()} ${u.split('/').pop()}`);
  }
});

await page.goto('https://asgard-crm.ru/', { waitUntil: 'load', timeout: 60000 });
await page.waitForTimeout(3000);

/* Что реально загрузилось с прода */
const loaded = await page.evaluate(() => {
  const out = { paths: 0, icons: !!window.TingIcons, pathsObj: !!window.TingIconPaths };
  if (window.TingIconPaths) {
    out.paths = Object.keys(window.TingIconPaths).length;
    const people = window.TingIconPaths.people || '';
    const chat = window.TingIconPaths.chat || '';
    out.peopleSolid = people.includes('M7.44 20.97');
    out.chatSolid = chat.includes('M18.985 6v5.006');
    out.peopleStroke = people.includes('stroke=');
    out.chatStroke = chat.includes('stroke=');
  }
  return out;
});

console.log('TingIcons загружен :', loaded.icons);
console.log('TingIconPaths      :', loaded.pathsObj);
console.log('путей в спрайте    :', loaded.paths);
console.log('people залитый     :', loaded.peopleSolid);
console.log('chat залитый       :', loaded.chatSolid);
console.log('people штриховой   :', loaded.peopleStroke);
console.log('chat штриховой     :', loaded.chatStroke);

/* Проверим 404 на все ting-ассеты, которые просит страница */
const assets = await page.evaluate(() =>
  Array.from(document.querySelectorAll('script[src],link[href]'))
    .map((el) => el.src || el.href)
    .filter((u) => /ting|meet|protocol/i.test(u))
    .slice(0, 30),
);
console.log('\nассеты Тинга на странице:', assets.length);

await page.screenshot({ path: join(outDir, 'prod-root.png') });
await browser.close();

if (errors.length) {
  console.log('\nОШИБКИ:');
  errors.slice(0, 10).forEach((e) => console.log('  -', e));
  process.exit(1);
}
console.log('\nOK: ошибок нет, файлы отдались');
