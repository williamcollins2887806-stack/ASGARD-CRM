'use strict';
/**
 * Скриншоты карточки файла в чате — десктоп и мобильный.
 *
 * Почему Playwright, а не встроенный браузер: встроенная сессия рисует
 * окно чата за пределами видимой области, и снимок выходит пустым.
 * Playwright снимает реальный DOM-рендер, поэтому на скриншоте видно
 * ровно то, что увидит РП.
 *
 * Запуск: node tools/shots_file_cards.js [--base http://127.0.0.1:3000]
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const baseArg = process.argv.indexOf('--base');
const BASE = baseArg > -1 ? process.argv[baseArg + 1] : 'http://127.0.0.1:3000';
const OUT = path.join(__dirname, '..', 'tests', 'reports', 'mimir-files');

// Токен и логин берём из базы: входить формой долго и мешает капча.
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const db = new Pool({
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432,
    database: process.env.DB_NAME, user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, max: 2
  });
  const user = (await db.query(
    `SELECT id, login, role, name, email FROM users
      WHERE is_active IS NOT false ORDER BY (role='ADMIN') DESC, id LIMIT 1`)).rows[0];
  const token = jwt.sign({
    id: user.id, login: user.login, name: user.name,
    role: user.role, email: user.email
  }, process.env.JWT_SECRET || 'asgard-secret-key', { expiresIn: '2h' });
  await db.end();

  const browser = await chromium.launch();

  // ── Десктоп ────────────────────────────────────────────────────────────
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await desktop.newPage();
  page.on('console', (m) => {
    if (m.type() === 'error') console.log('[desktop:console] ' + m.text().slice(0, 160));
  });
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.evaluate((t) => localStorage.setItem('asgard_token', t), token);
  // `networkidle` не наступает: приложение держит SSE и фоновые опросы.
  // Ждём domcontentloaded и фиксированную паузу — этого достаточно.
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(5000);

  // Открываем чат штатной функцией.
  await page.evaluate(() => {
    if (window.AsgardMimirChat && window.AsgardMimirChat.open) window.AsgardMimirChat.open({});
  });
  await page.waitForTimeout(3000);

  const hasInput = await page.locator('[data-mca-input]').count();
  console.log('десктоп: поле ввода найдено:', hasInput);

  if (hasInput) {
    // Переключатель темы висит поверх правого нижнего угла и перехватывает
    // клик по кнопке отправки. Убираем его из DOM только на время снимка.
    await page.evaluate(() => {
      const t = document.getElementById('asgard-theme-selector');
      if (t) t.style.display = 'none';
    });
    await page.fill('[data-mca-input]',
      'Создай файл отчёт_проверка.docx с текстом: «Проверка карточки файла в чате пройдена. '
      + 'Файл создан Мимиром и доступен для просмотра и скачивания». Пришли этот файл сюда в чат.');
    await page.click('.mca-send');
    console.log('десктоп: запрос отправлен, ждём файл…');

    // Карточка подтверждения: нажимаем «Создать», иначе файла не будет.
    try {
      const okBtn = page.locator('[data-mca-confirm]').first();
      await okBtn.waitFor({ state: 'visible', timeout: 25000 });
      await okBtn.click();
      console.log('десктоп: подтверждение нажато');
      await page.waitForTimeout(4000);
    } catch (e) {
      console.log('десктоп: карточки подтверждения не было (возможно, режим без вопроса)');
    }

    // Ждём карточку файла (до 90 с: модель делает несколько шагов).
    try {
      await page.waitForSelector('[data-mca-art-open]', { timeout: 90000 });
      console.log('десктоп: карточка файла появилась');
    } catch (e) {
      console.log('десктоп: карточка не появилась за 90 с');
      // Диагностика: что реально в ленте и нет ли ошибки в консоли.
      const feedText = await page.evaluate(() => {
        const f = document.querySelector('[data-mca-feed]');
        return f ? f.innerText.slice(0, 600) : 'ленты нет';
      });
      console.log('--- лента ---');
      console.log(feedText);
    }
    await page.waitForTimeout(2500);

    const shot1 = path.join(OUT, 'desktop-file-card.png');
    await page.screenshot({ path: shot1, fullPage: false });
    console.log('снимок: ' + shot1);

    // Крупный план карточки.
    const card = page.locator('[data-mca-art-open]').first();
    if (await card.count()) {
      const box = await card.boundingBox();
      if (box) {
        await page.screenshot({
          path: path.join(OUT, 'desktop-file-card-closeup.png'),
          clip: {
            x: Math.max(0, box.x - 40),
            y: Math.max(0, box.y - 90),
            width: Math.min(1200, box.width + 200),
            height: Math.min(600, box.height + 180)
          }
        });
        console.log('снимок: desktop-file-card-closeup.png');
      }
    }
  }
  await desktop.close();

  // ── Мобильный ──────────────────────────────────────────────────────────
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 '
      + '(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
  });
  const mpage = await mobile.newPage();
  await mpage.goto(BASE + '/m/', { waitUntil: 'domcontentloaded' });
  await mpage.evaluate((t) => localStorage.setItem('asgard_token', t), token);
  await mpage.goto(BASE + '/m/mimir', { waitUntil: 'domcontentloaded' });
  await mpage.waitForTimeout(7000);

  // Открываем первый чат из списка.
  const chatBtn = mpage.locator('button').filter({ hasText: /./ }).first();
  const rows = await mpage.locator('button').count();
  console.log('мобильный: кнопок на экране:', rows);

  const shot0 = path.join(OUT, 'mobile-list.png');
  await mpage.screenshot({ path: shot0 });
  console.log('снимок: ' + shot0);

  // ── Открываем чат, где уже есть файл (создан на десктопе) ──────────────
  // Ищем строку с последним чатом по превью: «отчёт_проверка» или просто
  // первый чат с перепиской. Затем ждём карточку файла в ленте.
  let opened = false;
  const items = mpage.locator('button');
  const n = await items.count();
  for (let i = 0; i < n; i += 1) {
    const txt = await items.nth(i).innerText().catch(() => '');
    if (/отчёт_проверка|проверка карточки/i.test(txt)) {
      await items.nth(i).click();
      opened = true;
      console.log('мобильный: открыт чат с файлом (строка ' + i + ')');
      break;
    }
  }
  if (!opened) {
    // Запасной путь: первый чат из списка с перепиской.
    for (let i = 0; i < n; i += 1) {
      const txt = await items.nth(i).innerText().catch(() => '');
      if (/сообщ\./i.test(txt)) {
        await items.nth(i).click();
        opened = true;
        console.log('мобильный: открыт первый чат с перепиской (строка ' + i + ')');
        break;
      }
    }
  }
  await mpage.waitForTimeout(7000);

  const shot1 = path.join(OUT, 'mobile-chat.png');
  await mpage.screenshot({ path: shot1 });
  console.log('снимок: ' + shot1);

  // Крупный план карточки файла на телефоне.
  const mCard = mpage.locator('text=/Скачать/i').first();
  if (await mCard.count()) {
    const box = await mCard.boundingBox();
    if (box) {
      await mpage.screenshot({
        path: path.join(OUT, 'mobile-file-card-closeup.png'),
        clip: {
          x: 0,
          y: Math.max(0, box.y - 140),
          width: 390,
          height: Math.min(400, box.height + 200)
        }
      });
      console.log('снимок: mobile-file-card-closeup.png');
    }
  } else {
    console.log('мобильный: карточки файла в открытом чате нет');
  }

  await mobile.close();
  await browser.close();
  console.log('\nготово, папка: ' + OUT);
})().catch((e) => {
  console.error('ошибка: ' + e.message);
  process.exit(1);
});
