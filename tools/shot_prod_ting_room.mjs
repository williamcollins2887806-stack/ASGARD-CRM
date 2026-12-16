/**
 * Снимает реальную комнату Тинга на проде: заходим как гость по ссылке.
 * Если комната недоступна — снимаем хотя бы экран входа.
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'tests', 'reports', 'ting_prod_verify');
mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch();
const errors = [];

const shots = [
  ['lobby', 'https://asgard-crm.ru/ting/'],
  ['hub', 'https://asgard-crm.ru/#/ting'],
];

for (const [name, url] of shots) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push(`${name}: ${String(e).slice(0, 140)}`));
  page.on('response', (r) => {
    if (r.status() >= 400 && /ting|meet/i.test(r.url())) {
      errors.push(`${name}: HTTP ${r.status()} ${r.url().split('/').pop()}`);
    }
  });

  try {
    await page.goto(url, { waitUntil: 'load', timeout: 60000 });
    await page.waitForTimeout(3500);

    /* Меряем, отрисовались ли иконки Тинга в разметке */
    const stats = await page.evaluate(() => {
      const svgs = Array.from(document.querySelectorAll('svg'));
      const withPaths = svgs.filter((s) => s.querySelector('path, polygon, rect, circle'));
      return {
        svgВсего: svgs.length,
        сГеометрией: withPaths.length,
        текст: document.body.innerText.replace(/\s+/g, ' ').slice(0, 80),
      };
    });
    console.log(`${name}: svg=${stats.svgВсего}, с геометрией=${stats.сГеометрией}`);
    console.log(`   "${stats.текст}"`);

    await page.screenshot({ path: join(outDir, `${name}.png`), fullPage: false });
  } catch (e) {
    console.log(`${name}: ошибка загрузки — ${String(e).slice(0, 100)}`);
  }
  await page.close();
}

await browser.close();
console.log('\nскриншоты:', outDir);
if (errors.length) {
  console.log('замечания:');
  [...new Set(errors)].slice(0, 8).forEach((e) => console.log('  -', e));
}
