/**
 * Превью заполненной иконки на всех рабочих размерах.
 * Собирает один лист: 24 / 32 / 48 / 96 px в доке и на светлом фоне.
 *
 * Запуск: node tools/preview_people_filled.mjs
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const icons = join(root, 'public', 'assets', 'icons');
const outDir = join(root, 'public', 'assets', 'icons', 'preview');
mkdirSync(outDir, { recursive: true });

const svg = readFileSync(join(icons, 'people-filled.svg'), 'utf8');
const orig = readFileSync(join(icons, 'orig-user-group.svg'), 'utf8');

const at = (markup, size) =>
  `<div style="width:${size}px;height:${size}px;color:#F4F6F8">`
  + markup.replace('width="24" height="24"', `width="${size}" height="${size}"`)
  + `</div>`;

const cell = (markup, size, bg, label) =>
  `<div style="display:flex;flex-direction:column;align-items:center;gap:8px">
     <div style="width:${Math.max(size + 40, 120)}px;height:${Math.max(size + 40, 120)}px;
                 background:${bg};border-radius:16px;display:grid;place-items:center">
       ${at(markup, size)}
     </div>
     <div style="font:12px/1.4 system-ui;color:#8A8F98">${label}</div>
   </div>`;

const html = `<body style="margin:0;padding:24px;background:#141417;color:#fff;
  font:13px/1.4 system-ui;display:flex;flex-direction:column;gap:28px">

  <div>
    <div style="margin-bottom:12px;color:#B9BEC7">Заполненная — на тёмном доке</div>
    <div style="display:flex;gap:20px;align-items:flex-end">
      ${cell(svg, 24, '#242429', '24 px')}
      ${cell(svg, 32, '#242429', '32 px')}
      ${cell(svg, 48, '#242429', '48 px')}
      ${cell(svg, 96, '#242429', '96 px')}
    </div>
  </div>

  <div>
    <div style="margin-bottom:12px;color:#B9BEC7">Заполненная — кнопка дока 52px, как в бою</div>
    <div style="display:flex;gap:20px;align-items:flex-end">
      ${['#2A2A31', '#34343C', '#3E3E48'].map((bg, i) => `
        <div style="width:52px;height:52px;border-radius:50%;background:${bg};
                    display:grid;place-items:center;color:#F4F6F8">
          ${at(svg, 26)}
        </div>`).join('')}
    </div>
  </div>

  <div>
    <div style="margin-bottom:12px;color:#B9BEC7">Сравнение: исходный контур и заполненный</div>
    <div style="display:flex;gap:20px;align-items:flex-end">
      ${cell(orig, 96, '#242429', 'было 96 px')}
      ${cell(svg, 96, '#242429', 'стало 96 px')}
      ${cell(orig, 24, '#242429', 'было 24 px')}
      ${cell(svg, 24, '#242429', 'стало 24 px')}
    </div>
  </div>
</body>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 1000 }, deviceScaleFactor: 2 });
await page.setContent(html, { waitUntil: 'load' });
await page.waitForTimeout(200);
const file = join(outDir, 'people-filled-sizes.png');
await page.screenshot({ path: file, fullPage: true });
await page.close();
await browser.close();
console.log(file);
