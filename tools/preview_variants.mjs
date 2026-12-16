/**
 * Сравнение вариантов: родной solid чата против outline,
 * вектор пользователя для людей против outline.
 * Рендерит на реальном размере дока и крупно.
 */
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const icons = join(root, 'public', 'assets', 'icons');
const outDir = join(icons, 'preview');
mkdirSync(outDir, { recursive: true });

const read = (n) => readFileSync(join(icons, n), 'utf8');
const chatOutline = read('orig-chat-group.svg');
const chatSolid = read('orig-chat-group-solid.svg');
const peopleOutline = read('orig-user-group.svg');
const peopleFilled = read('people-filled.svg');

const at = (markup, size, color = '#F4F6F8') =>
  `<div style="width:${size}px;height:${size}px;color:${color}">`
  + markup.replace('width="24" height="24"', `width="${size}" height="${size}"`)
  + `</div>`;

const block = (markup, label, size = 26) => `
  <div style="display:flex;flex-direction:column;align-items:center;gap:10px">
    <div style="width:72px;height:72px;border-radius:50%;background:#31313A;
                display:grid;place-items:center">${at(markup, size)}</div>
    <div style="font:12px/1.3 system-ui;color:#9AA0AA;text-align:center;max-width:90px">${label}</div>
  </div>`;

const html = `<body style="margin:0;padding:28px;background:#141417;color:#fff;
  font:13px/1.4 system-ui;display:flex;flex-direction:column;gap:32px">

  <div style="font:14px system-ui;color:#D6DAE0">Чат: outline против родного solid из спрайта</div>
  <div style="display:flex;gap:24px;align-items:flex-start">
    ${block(chatOutline, 'outline (сейчас)', 26)}
    ${block(chatSolid, 'solid (родной)', 26)}
    ${block(chatOutline, 'outline 96px', 96)}
    ${block(chatSolid, 'solid 96px', 96)}
  </div>

  <div style="font:14px system-ui;color:#D6DAE0">Люди: outline против вашего вектора</div>
  <div style="display:flex;gap:24px;align-items:flex-start">
    ${block(peopleOutline, 'outline (сейчас)', 26)}
    ${block(peopleFilled, 'ваш вектор', 26)}
    ${block(peopleOutline, 'outline 96px', 96)}
    ${block(peopleFilled, 'ваш вектор 96px', 96)}
  </div>

  <div style="font:14px system-ui;color:#D6DAE0">Рядом в доке: как будут выглядеть вместе</div>
  <div style="display:flex;gap:14px;align-items:center;background:#242429;
              border-radius:1000px;padding:10px 18px;width:max-content">
    ${[['новые', peopleFilled, chatSolid], ['старые', peopleOutline, chatOutline]].map(([n, a, b]) =>
      `<div style="display:flex;gap:10px;align-items:center">
         ${at(a, 24)}${at(b, 24)}
         <span style="font:11px system-ui;color:#7C828C">${n}</span>
       </div>`).join('')}
  </div>
</body>`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 700 }, deviceScaleFactor: 2 });
await page.setContent(html, { waitUntil: 'load' });
await page.waitForTimeout(200);
const file = join(outDir, 'people-chat-variants.png');
await page.screenshot({ path: file, fullPage: true });
await page.close();
await browser.close();
console.log(file);
