/**
 * Диагностика силуэта «Люди»: габариты каждого подпутя и почему он отброшен.
 *
 * Печатает bbox, площадь и вердикт «дырка / внешний». Так видно, что именно
 * выбрасывается и не является ли выброшенным нужный кусок (правый торс).
 */
import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dir = join(here, '..', 'tests', 'reports', 'ting_desktop_clean');
const build = JSON.parse(readFileSync(join(dir, '_solid_final.json'), 'utf8'));

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent('<body></body>');

for (const [key, subs] of Object.entries(build)) {
  const boxes = await page.evaluate((paths) => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.style.cssText = 'position:fixed;left:-999px';
    document.body.appendChild(svg);
    const out = [];
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
      const b = p.getBBox();
      out.push({
        x: +b.x.toFixed(2), y: +b.y.toFixed(2),
        w: +b.width.toFixed(2), h: +b.height.toFixed(2),
        area: +(b.width * b.height).toFixed(2),
      });
      svg.removeChild(p);
    }
    svg.remove();
    return out;
  }, subs);

  const hole = boxes.map((b, i) => boxes.some((o, j) => i !== j
    && b.x >= o.x - 0.06 && b.y >= o.y - 0.06
    && b.x + b.w <= o.x + o.w + 0.06 && b.y + b.h <= o.y + o.h + 0.06
    && b.area < o.area - 0.02));

  console.log(`\n=== ${key} ===`);
  subs.forEach((s, i) => {
    const b = boxes[i];
    console.log(
      `${String(i + 1).padStart(2)} ${hole[i] ? 'ДЫРКА ' : 'внешн.'} `
      + `x=${String(b.x).padStart(6)} y=${String(b.y).padStart(6)} `
      + `w=${String(b.w).padStart(6)} h=${String(b.h).padStart(6)} `
      + `площ=${String(b.area).padStart(7)}  ${s.slice(0, 46)}...`,
    );
  });
}

await browser.close();
