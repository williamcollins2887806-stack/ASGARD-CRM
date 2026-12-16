/**
 * Чистые скриншоты десктопного зала Тинга для приёмки.
 *
 * Отличия от tests/ting/verifiers/shot_matrix.js:
 *   1) НЕ вжигает подпись-плашку («CRM · desktop · сетка 5 · 1280×800») —
 *      человек принимал её за часть интерфейса и спрашивал, почему по-английски;
 *   2) под tile-ы подкладываются цветные кадры с инициалами, а не серые
 *      прямоугольники — так видно композицию, а не «всё серое»;
 *   3) снимает 1, 2, 4, 6, 10 участников, чтобы проверить раскладки.
 *
 * Запуск: node tools/shots_ting_desktop_clean.mjs
 */
import { chromium } from 'playwright';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const harnessDir = join(root, 'tests', 'ting', 'verifiers');
const outDir = join(root, 'tests', 'reports', 'ting_desktop_clean');
mkdirSync(outDir, { recursive: true });

const PORT = Number(process.argv[2] || 8898);

/* Харнесс со подменой fetch: он уже умеет обходить авторизацию CRM.
   Берём его файл, чтобы не дублировать 500 строк подмены API. */
const harnessSrc = readFileSync(join(harnessDir, 'shot_matrix.js'), 'utf8');
const m = harnessSrc.match(/const HARNESS = `([\s\S]*?)`;\n/);
if (!m) {
  console.error('ПРОВАЛ: не нашли HARNESS в shot_matrix.js');
  process.exit(1);
}
let harnessHtml = m[1];
/* Текст извлечён из шаблонной строки (обратные кавычки), поэтому в нём
   осталось экранирование вида \\/ и \\n. В браузер его отдавать нельзя:
   regex /rooms\\/[^/?]+/ — это SyntaxError. Разэкранируем. */
harnessHtml = harnessHtml.replace(/\\\\/g, '\\').replace(/\\`/g, '`').replace(/\\\$/g, '$');
/* Наш спрайт-скрипт обязан подключиться раньше иконок. */
harnessHtml = harnessHtml.replace(
  '<script src="/assets/js/ting_icons.js"></script>',
  '<script src="/assets/js/ting_icon_paths.js"></script>\n<script src="/assets/js/ting_icons.js"></script>',
);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
  '.jpg': 'image/jpeg',
};

const server = createServer((req, res) => {
  const url = decodeURIComponent(String(req.url || '/').split('?')[0]);
  if (url === '/' || url === '/ting-harness.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(harnessHtml);
    return;
  }
  const file = join(root, 'public', url.replace(/^\//, ''));
  try {
    const buf = readFileSync(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  } catch {
    res.writeHead(404);
    res.end('404');
  }
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${PORT}`;

const ROSTER = [
  'Никита Морозов', 'Дмитрий Путков', 'Константин Смирнов', 'Пётр Иванов',
  'Анна Сидорова', 'Илья Кузнецов', 'Ольга Морозова', 'Сергей Волков',
  'Артём Лебедев', 'Елена Новикова', 'Денис Соколов', 'Игорь Павлов',
];

const browser = await chromium.launch();
const fails = [];

const CASES = [
  { n: 1, name: '01-один-спикер' },
  { n: 2, name: '02-двое' },
  { n: 4, name: '03-четверо' },
  { n: 6, name: '04-шестеро' },
  { n: 10, name: '05-десять' },
];

/* D-429: планшет не тестировался вообще — гейты покрывали 393 px (телефон)
   и 1280 px (десктоп), а между ними дыра 768-1024, где живут iPad и
   планшеты Android. Проверяем, что док не перекрывает плитки и не вылезает. */
const TABLETS = [
  { w: 768, h: 1024, name: '06-планшет-портрет' },
  { w: 1024, h: 768, name: '07-планшет-ландшафт' },
  { w: 834, h: 1112, name: '08-ipad-air' },
];

for (const c of CASES) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('PAGEERROR ' + String(e).slice(0, 200)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('CONSOLE ' + m.text().slice(0, 160));
  });
  page.on('requestfailed', (r) => {
    const u = r.url();
    if (!/favicon/.test(u)) errors.push('REQFAIL ' + u.split('/').pop() + ' ' + (r.failure()?.errorText || ''));
  });

  await page.goto(`${BASE}/ting-harness.html#/ting?view=room&slug=k7m2qx`, { waitUntil: 'load' });
  await page.waitForTimeout(2800);

  /* Принудительно сетка: демо стартует в спикерском режиме, и без этого
     «сетка 6» на кадре оказывается одной большой плиткой плюс полоса. */
  await page.evaluate((n) => {
    window.__TING_DEMO_N__ = n;
    const stage = document.querySelector('.ting-stage');
    const toggle = document.querySelector('[data-act="layout-toggle"]');
    if (stage && stage.classList.contains('speaker') && toggle) toggle.click();
  }, c.n);
  await page.waitForTimeout(1000);

  /* Убрать демо-аватары и подложить «кадры»: иначе на месте видео остаётся
     серый кружок с инициалом, и зал выглядит как решётка из заглушек —
     именно это и читается как «всё серое и некрасиво». */
  const filled = await page.evaluate(({ names }) => {
    document.querySelectorAll('.ting-tile-ph').forEach((el) => el.remove());
    const tiles = Array.from(document.querySelectorAll('#ting-stage .ting-tile, #ting-filmstrip .ting-tile'));
    const hues = [212, 24, 160, 280, 340, 48, 190, 100, 8, 250, 130, 300];
    let painted = 0;
    tiles.forEach((tile, i) => {
      if (tile.querySelector('[data-fake-cam]')) return;
      const name = names[i % names.length];
      const initials = name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('');
      const h = hues[i % hues.length];
      const box = document.createElement('div');
      box.setAttribute('data-fake-cam', '1');
      box.style.cssText = 'position:absolute;inset:0;z-index:1;display:grid;place-items:center;'
        + `background:radial-gradient(130% 130% at 32% 22%,hsl(${h},30%,34%) 0%,hsl(${h},36%,18%) 100%);`;
      box.innerHTML = `<span style="font:800 56px/1 system-ui;color:rgba(255,255,255,.26);letter-spacing:3px">${initials}</span>`;
      tile.insertBefore(box, tile.firstChild);
      painted += 1;
    });
    return { painted, total: tiles.length, layout: (document.querySelector('.ting-stage') || {}).className || '' };
  }, { names: ROSTER });

  const info = await page.evaluate(() => ({
    caption: !!document.querySelector('#ting-shot-caption'),
    dockRadius: (document.querySelector('.ting-dock-inner') && getComputedStyle(document.querySelector('.ting-dock-inner')).borderRadius) || null,
    dockBg: (document.querySelector('.ting-dock-inner') && getComputedStyle(document.querySelector('.ting-dock-inner')).backgroundColor) || null,
    text: document.body.innerText.replace(/\s+/g, ' ').slice(0, 90),
  }));

  await page.screenshot({ path: join(outDir, c.name + '.png') });

  const problems = [];
  if (!filled.total) problems.push('плиток 0');
  if (info.caption) problems.push('служебная плашка на кадре');
  if (errors.length) problems.push('ошибки JS');
  if (problems.length) fails.push(`${c.name}: ${problems.join(', ')}`);

  console.log(
    `${c.name.padEnd(18)} плиток ${String(filled.total).padStart(2)} (кадров ${filled.painted}), `
    + `радиус дока ${info.dockRadius}, плашка ${info.caption ? 'ЕСТЬ' : 'нет'}`,
  );
  if (!filled.total) {
    console.log('   текст:', info.text);
    const hash = await page.evaluate(() => location.hash);
    console.log('   hash:', hash);
    errors.slice(0, 5).forEach((e) => console.log('   !', e));
  } else if (errors.length) {
    errors.slice(0, 3).forEach((e) => console.log('   !', e));
  }
  await page.close();
}

/* --- Планшет: те же проверки на трёх вьюпортах --- */
for (const t of TABLETS) {
  const page = await browser.newPage({ viewport: { width: t.w, height: t.h } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e).slice(0, 140)));

  await page.goto(`${BASE}/ting-harness.html#/ting?view=room&slug=k7m2qx`, { waitUntil: 'load' });
  await page.waitForTimeout(2500);
  await page.evaluate(() => {
    window.__TING_DEMO_N__ = 6;
    const stage = document.querySelector('.ting-stage');
    const toggle = document.querySelector('[data-act="layout-toggle"]');
    if (stage && stage.classList.contains('speaker') && toggle) toggle.click();
  });
  await page.waitForTimeout(900);

  const geo = await page.evaluate(() => {
    document.querySelectorAll('.ting-tile-ph').forEach((el) => el.remove());
    const tiles = Array.from(document.querySelectorAll('#ting-stage .ting-tile, #ting-filmstrip .ting-tile'));
    const dock = document.querySelector('.ting-dock-inner');
    const dr = dock ? dock.getBoundingClientRect() : null;
    const rects = tiles.map((t) => {
      const r = t.getBoundingClientRect();
      return { right: Math.round(r.right), bottom: Math.round(r.bottom), left: Math.round(r.left), top: Math.round(r.top) };
    });
    return {
      tiles: rects.length,
      vw: window.innerWidth,
      vh: window.innerHeight,
      dock: dr ? { left: Math.round(dr.left), right: Math.round(dr.right), top: Math.round(dr.top), bottom: Math.round(dr.bottom) } : null,
      overflowRight: rects.some((r) => r.right > window.innerWidth + 1),
      overflowBottom: rects.some((r) => r.bottom > window.innerHeight + 1),
      dockOverlap: dr ? rects.some((r) => r.bottom > dr.top && r.top < dr.bottom && r.right > dr.left && r.left < dr.right) : false,
      dockOverflow: dr ? (dr.right > window.innerWidth + 1 || dr.left < -1) : false,
    };
  });

  await page.screenshot({ path: join(outDir, t.name + '.png') });

  const problems = [];
  if (!geo.tiles) problems.push('плиток 0');
  if (geo.overflowRight) problems.push('плитки вылезают вправо');
  if (geo.overflowBottom) problems.push('плитки вылезают вниз');
  if (geo.dockOverlap) problems.push('док перекрывает плитки');
  if (geo.dockOverflow) problems.push('док шире экрана');
  if (errors.length) problems.push('ошибки JS');
  if (problems.length) fails.push(`${t.name}: ${problems.join(', ')}`);

  console.log(
    `${t.name.padEnd(20)} ${t.w}x${t.h}  плиток ${String(geo.tiles).padStart(2)}, `
    + `док ${geo.dock ? geo.dock.left + '..' + geo.dock.right : '—'} — `
    + (problems.length ? problems.join(', ') : 'ок'),
  );
  errors.slice(0, 3).forEach((e) => console.log('   !', e));
  await page.close();
}

await browser.close();
server.close();

console.log('');
if (fails.length) {
  console.log('ПРОВАЛ:');
  fails.forEach((f) => console.log('  -', f));
  process.exit(1);
}
console.log('PASS: кадры чистые — tests/reports/ting_desktop_clean/');
