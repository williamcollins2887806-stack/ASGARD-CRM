'use strict';
/**
 * Диагностика скачивания в РЕАЛЬНОМ браузере.
 *
 * Смотрим, что происходит при клике «Скачать»: какое имя получает <a download>,
 * какой приходит файл и что в заголовках. Так видно, теряется ли имя в клиенте
 * и почему Word не открывает файл.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.argv[2] || 'http://127.0.0.1:3000';
const OUT = path.join(__dirname, '..', 'tests', 'reports', 'mimir-files');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const db = new Pool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, max: 2
  });
  const user = (await db.query(
    `SELECT id, login, role, name, email FROM users
      WHERE is_active IS not false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '1h' });
  await db.end();

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();

  // Перехватываем скачивание и смотрим предлагаемое имя файла.
  page.on('download', async (d) => {
    const suggested = d.suggestedFilename();
    const p = path.join(OUT, 'downloaded-' + suggested);
    await d.saveAs(p);
    const buf = fs.readFileSync(p);
    console.log('=== СКАЧИВАНИЕ ===');
    console.log('  имя, которое предложил браузер: ' + suggested);
    console.log('  сохранено как:                  ' + path.basename(p));
    console.log('  размер:                         ' + buf.length + ' Б');
    console.log('  подпись:                        ' + buf.slice(0, 4).toString('hex'));
    console.log('  это ZIP (настоящий Office):     ' + /^504b/.test(buf.slice(0, 4).toString('hex')));
  });

  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => localStorage.setItem('asgard_token', t), token);
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);

  await page.evaluate(() => {
    const t = document.getElementById('asgard-theme-selector');
    if (t) t.style.display = 'none';
    if (window.AsgardMimirChat && window.AsgardMimirChat.open) window.AsgardMimirChat.open({});
  });
  await page.waitForTimeout(3500);

  // Ищем готовую карточку файла и жмём «Скачать».
  const dl = page.locator('[data-mca-art-dl]').first();
  const n = await dl.count();
  console.log('карточек «Скачать» на экране: ' + n);

  if (n > 0) {
    // Что в разметке: какой ключ и что в S.artifacts по этому ключу.
    const info = await page.evaluate(() => {
      const btn = document.querySelector('[data-mca-art-dl]');
      return { key: btn ? btn.getAttribute('data-mca-art-dl') : null };
    });
    console.log('ключ карточки: ' + info.key);

    await dl.click();
    await page.waitForTimeout(6000);
  } else {
    console.log('карточки нет — сначала создадим файл');
    await page.fill('[data-mca-input]',
      'Создай файл тест_имени.docx с текстом «Проверка имени файла» и пришли в чат.');
    await page.click('.mca-send');
    try {
      const ok = page.locator('[data-mca-confirm]').first();
      await ok.waitFor({ state: 'visible', timeout: 20000 });
      await ok.click();
      await page.waitForTimeout(4000);
    } catch (_) { /* без подтверждения */ }
    await page.waitForSelector('[data-mca-art-open]', { timeout: 60000 }).catch(() => {});
    const dl2 = page.locator('[data-mca-art-dl]').first();
    if (await dl2.count()) {
      await dl2.click();
      await page.waitForTimeout(6000);
    }
  }

  await browser.close();
  console.log('\nготово');
})().catch((e) => {
  console.error('ошибка: ' + e.message);
  process.exit(1);
});
