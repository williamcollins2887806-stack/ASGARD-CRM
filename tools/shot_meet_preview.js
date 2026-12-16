/**
 * Снимок превью в двух темах.
 *
 * Зачем отдельный скрипт, а не скриншот браузера: инструмент IDE-браузера
 * отдавал закешированный кадр и тема в файле не менялась. Playwright делает
 * независимый снимок с явной эмуляцией размера — то, что видит пользователь.
 *
 * Запуск: node tools/shot_meet_preview.js
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'tests', 'reports', 'meet-preview');

(async () => {
  const { chromium } = require(path.join(ROOT, 'node_modules/playwright'));
  fs.mkdirSync(OUT, { recursive: true });

  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1
  });
  const page = await ctx.newPage();

  const url = process.env.PREVIEW_URL || 'http://127.0.0.1:3100/meet-preview.html';
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForTimeout(700);

  // светлая
  await page.evaluate(() => document.getElementById('tLight').click());
  await page.waitForTimeout(400);
  const light = path.join(OUT, 'main-light.png');
  await page.screenshot({ path: light });

  // тёмная
  await page.evaluate(() => document.getElementById('tDark').click());
  await page.waitForTimeout(500);
  const dark = path.join(OUT, 'main-dark.png');
  await page.screenshot({ path: dark });

  // контроль: токены и CTA в каждой теме
  await page.evaluate(() => document.getElementById('tLight').click());
  await page.waitForTimeout(300);
  const lightFacts = await page.evaluate(() => {
    const btn = document.querySelector('.btn--primary');
    const cs = getComputedStyle(document.documentElement);
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      accent: cs.getPropertyValue('--accent').trim(),
      cta: getComputedStyle(btn).backgroundImage,
      ctaColor: getComputedStyle(btn).color,
      bg: getComputedStyle(document.body).backgroundColor,
      railButtons: document.querySelectorAll('.rail__btn').length,
      hero: !!document.querySelector('.hero'),
      oversizedSvg: [...document.querySelectorAll('svg')]
        .filter((s) => s.getBoundingClientRect().width > 60).length
    };
  });

  await page.evaluate(() => document.getElementById('tDark').click());
  await page.waitForTimeout(300);
  const darkFacts = await page.evaluate(() => {
    const btn = document.querySelector('.btn--primary');
    const cs = getComputedStyle(document.documentElement);
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      accent: cs.getPropertyValue('--accent').trim(),
      cta: getComputedStyle(btn).backgroundImage,
      ctaColor: getComputedStyle(btn).color,
      bg: getComputedStyle(document.body).backgroundColor,
      oversizedSvg: [...document.querySelectorAll('svg')]
        .filter((s) => s.getBoundingClientRect().width > 60).length
    };
  });

  await browser.close();

  const report = { light, dark, lightFacts, darkFacts, errors };
  console.log(JSON.stringify(report, null, 2));

  // машинные утверждения: без них «красиво» — не аргумент
  const fails = [];
  if (!/42,\s*107,\s*196/.test(lightFacts.cta)) fails.push('light CTA не кобальтовый');
  if (!/227,\s*188,\s*99/.test(darkFacts.cta)) fails.push('dark CTA не золотой');
  if (darkFacts.ctaColor === 'rgb(255, 255, 255)') fails.push('dark CTA: белый текст на золоте — нечитаемо');
  if (lightFacts.oversizedSvg || darkFacts.oversizedSvg) fails.push('есть SVG больше 60px');
  if (errors.length) fails.push('ошибки в консоли: ' + errors.slice(0, 3).join(' | '));

  if (fails.length) {
    console.error('\nFAIL:\n  - ' + fails.join('\n  - '));
    process.exit(1);
  }
  console.log('\nOK: обе темы сняты, токены верные, гигантских SVG нет');
})();
