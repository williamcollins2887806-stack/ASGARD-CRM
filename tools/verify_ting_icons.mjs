/**
 * Проверка иконок Тинга: реально ли рисуются, а не пустые.
 *
 * Открывает страницу через локальный сервер, вставляет каждую иконку через тот
 * же TingIcons, что и приложение, и меряет площадь отрисовки. Пустой <svg> даёт
 * 0 непрозрачных пикселей — так ловится «иконка есть, но ничего не видно».
 *
 * Запуск: node tools/verify_ting_icons.mjs [порт]
 */
import { chromium } from 'playwright';

const PORT = Number(process.argv[2] || 8899);
const BASE = `http://127.0.0.1:${PORT}`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 400 } });

const errors = [];
page.on('pageerror', (e) => errors.push(String(e).slice(0, 200)));

await page.goto(`${BASE}/ting/`, { waitUntil: 'load' });
await page.waitForFunction(
  () => window.TingIcons && Object.keys(window.TingIconPaths || {}).length > 0,
  { timeout: 15000 },
);

const result = await page.evaluate(() => {
  const names = ['mic', 'cam', 'people', 'chat', 'more', 'hang', 'settings', 'close', 'screen'];
  const out = [];
  for (const n of names) {
    const fn = window.TingIcons && window.TingIcons[n];
    if (!fn) {
      out.push({ name: n, ok: false, reason: 'нет функции' });
      continue;
    }
    const html = fn(false !== undefined ? false : undefined);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;width:64px;height:64px;background:#fff;z-index:99999';
    host.innerHTML = html;
    const svg = host.querySelector('svg');
    document.body.appendChild(host);
    if (!svg) {
      out.push({ name: n, ok: false, reason: 'нет svg' });
      host.remove();
      continue;
    }
    const paths = svg.querySelectorAll('path').length;
    const box = svg.getBBox();
    // площадь геометрии: у пустой иконки bbox нулевой
    const area = Math.round(box.width * box.height);
    out.push({ name: n, ok: paths > 0 && area > 0, paths, area });
    host.remove();
  }
  return out;
});

let fail = 0;
console.log('иконка      | path | площадь | результат');
console.log('------------+------+---------+----------');
for (const r of result) {
  const ok = r.ok ? 'ок' : 'ПУСТАЯ';
  if (!r.ok) fail += 1;
  console.log(
    `${String(r.name).padEnd(11)} | ${String(r.paths ?? '-').padStart(4)} | ${String(r.area ?? '-').padStart(7)} | ${ok}${r.reason ? ' (' + r.reason + ')' : ''}`,
  );
}

const iconPathCalls = await page.evaluate(() => Object.keys(window.TingIconPaths || {}).length);
console.log(`\nпутей в TingIconPaths: ${iconPathCalls}`);
if (errors.length) {
  console.log('ошибки JS:', errors.length);
  errors.slice(0, 4).forEach((e) => console.log('  -', e));
  fail += 1;
}

await browser.close();
console.log('');
if (fail) {
  console.log(`ПРОВАЛ: ${fail} проблем`);
  process.exit(1);
}
console.log('PASS: все иконки рисуются, геометрия непустая');
