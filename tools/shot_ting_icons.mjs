/**
 * Скриншот всех иконок Тинга — визуальное доказательство замены.
 * Запуск: node tools/shot_ting_icons.mjs [порт]
 */
import { chromium } from 'playwright';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, '..', 'ting-tv-rn', 'preview', 'real');
mkdirSync(outDir, { recursive: true });

const PORT = Number(process.argv[2] || 8899);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 760, height: 220 } });
await page.goto(`http://127.0.0.1:${PORT}/ting/`, { waitUntil: 'load' });
await page.waitForFunction(() => window.TingIcons, { timeout: 15000 });

await page.evaluate(() => {
  const items = [
    ['mic', 'mic(off=false)'], ['cam', 'cam(off=false)'], ['people', 'people()'],
    ['chat', 'chat()'], ['more', 'more()'], ['hang', 'hang()'],
    ['settings', 'settings()'], ['close', 'close()'], ['screen', 'screen()'],
    ['minimize', 'minimize()'], ['endCall', 'endCall()'],
  ];
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;background:#242429;display:flex;gap:26px;'
    + 'align-items:center;justify-content:center;font:12px system-ui;color:#F4F6F8';
  box.id = '__iconproof';
  box.innerHTML = items.map(([n]) => `
    <div style="text-align:center">
      <div style="width:64px;height:64px;border-radius:16px;background:rgba(255,255,255,.10);
                  display:grid;place-items:center;color:#F4F6F8">
        ${window.TingIcons[n](false)}
      </div>
      <div style="margin-top:10px;opacity:.72">${n}</div>
    </div>`).join('');
  document.body.appendChild(box);
});

const el = page.locator('#__iconproof');
await el.screenshot({ path: join(outDir, 'icons-telemost.png') });
console.log('скриншот: ting-tv-rn/preview/real/icons-telemost.png');
await browser.close();
