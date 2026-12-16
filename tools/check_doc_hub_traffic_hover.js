/**
 * Гейт hover: при наведении цвет статуса строки обязан СОХРАНИТЬСЯ
 * (углубиться), а не подмениться другим.
 *
 * Почему не снимком строки: `.dh-table` имеет min-width:1100px, строка
 * шире вьюпорта, и tr.screenshot() отдаёт в основном фон страницы —
 * такой замер даёт ложный PASS на любом состоянии. Поэтому снимаем
 * карточку целиком и берём пиксель по фактическим координатам строки.
 *
 * Запуск: node tools/check_doc_hub_traffic_hover.js
 */
const path = require('path');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');

const FILE = 'file:///' + path.resolve(__dirname, '../tests/reports/_tl-real-AFTER.html').replace(/\\/g, '/');

/**
 * Классификация оттенка. Порядок важен:
 *   green — зелёный канал максимальный (и не меньше синего);
 *   blue  — синий заметно выше красного;
 *   yellow — КРАСНЫЙ И ЗЕЛЁНЫЙ каналы оба выше синего (тёплый жёлтый);
 *   red   — красный выше остальных, а зелёный НЕ выше синего
 *           (иначе тёмно-красный rgb(62,23,32) ложно уходил в «yellow»).
 */
const toneOf = (r, g, b) => {
  if (g > r + 8 && g >= b - 2) return 'green';
  if (b > r + 8) return 'blue';
  if (r > b + 10 && g > b + 10) return 'yellow';
  if (r > g + 10 && r > b + 8) return 'red';
  return 'neutral';
};

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 520 }, deviceScaleFactor: 1.5 });
  await page.goto(FILE, { waitUntil: 'load' });
  await page.waitForTimeout(500);

  /** Пиксель фона строки: снимок карточки + реальные координаты строки. */
  async function sampleRow(cls) {
    const wrap = page.locator('.wrap');
    const wrapBox = await wrap.boundingBox();
    const png = PNG.sync.read(await wrap.screenshot());
    const scale = png.width / wrapBox.width;

    const box = await page.evaluate((c) => {
      const tr = document.querySelector(`tbody tr.${c}`);
      if (!tr) return null;
      const r = tr.getBoundingClientRect();
      return { y: r.y, h: r.height };
    }, cls);
    if (!box) return null;

    const y = Math.round((box.y - wrapBox.y + box.h / 2) * scale);
    // x — пустое место в колонке «Контрагент», гарантированно внутри строки.
    const x = Math.round(Math.min(png.width - (96 * scale), png.width * 0.34));
    if (y < 0 || y >= png.height) return null;

    const i = (png.width * y + x) << 2;
    return [png.data[i], png.data[i + 1], png.data[i + 2]];
  }

  let failed = 0;

  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => {
      document.documentElement.setAttribute('data-theme', t);
      document.documentElement.className = 'theme-' + t;
    }, theme);
    await page.waitForTimeout(350);
    console.log(`\n=== ${theme.toUpperCase()} ===`);

    for (const cls of ['is-traffic-green', 'is-traffic-yellow', 'is-traffic-red', 'is-traffic-blue']) {
      await page.mouse.move(3, 3);
      await page.waitForTimeout(170);
      const rest = await sampleRow(cls);

      await page.locator(`tbody tr.${cls}`).first().hover();
      await page.waitForTimeout(230);
      const hov = await sampleRow(cls);

      if (!rest || !hov) { console.log(`  FAIL  ${cls} — строка не найдена`); failed++; continue; }

      const tRest = toneOf(...rest);
      const tHov = toneOf(...hov);
      // Статус должен сохраниться И не быть нейтральным (иначе замер промахнулся).
      const ok = tRest === tHov && tRest !== 'neutral';
      if (!ok) failed++;
      console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${cls.padEnd(20)} ` +
        `покой rgb(${rest.join(',')}) ${tRest} -> hover rgb(${hov.join(',')}) ${tHov}`);
    }
  }

  await browser.close();
  console.log(failed === 0
    ? '\nИТОГ: OK — наведение сохраняет цвет статуса'
    : `\nИТОГ: FAIL — проблемных строк: ${failed}`);
  process.exit(failed === 0 ? 0 : 1);
})();
