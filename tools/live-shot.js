'use strict';
/**
 * Скриншоты экрана Мимир Live: телефон, светлая и тёмная тема.
 *
 * Тема переключается через localStorage.asgard_theme — это тот же ключ, что
 * использует theme.js приложения, поэтому проверяем настоящую тему, а не
 * подделку через CSS.
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const BASE = `http://127.0.0.1:${process.env.SHOT_PORT || 3199}`;

function env(key) {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*(.+)$'));
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const TABLE_HTML = `
  <table class="mlv-tbl">
    <thead><tr><th>Позиция</th><th>Кол-во</th><th>Сумма, ₽</th></tr></thead>
    <tbody>
      <tr><td>Монтаж трубопровода Ду150</td><td>120 м</td><td>288 000</td></tr>
      <tr><td>Сварка стыков</td><td>48 шт</td><td>88 800</td></tr>
      <tr><td>Изоляция</td><td>120 м</td><td>88 800</td></tr>
      <tr><td>Опрессовка системы</td><td>1 компл</td><td>96 400</td></tr>
      <tr><td><b>Итого без НДС</b></td><td></td><td><b>562 000</b></td></tr>
      <tr><td><b>Всего с НДС</b></td><td></td><td><b>674 400</b></td></tr>
    </tbody>
  </table>`;

async function shot(browser, { theme, viewport, tag, withPreview }) {
  const token = jwt.sign(
    { id: 1, login: 'admin', role: 'ADMIN', pinVerified: true, mustChangePassword: false },
    env('JWT_SECRET'),
    { expiresIn: '2h' }
  );

  const ctx = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    permissions: ['microphone'],
  });
  await ctx.addInitScript(({ t, th }) => {
    try {
      localStorage.setItem('asgard_token', t);
      localStorage.setItem('token', t);
      localStorage.setItem('asgard_theme', th);
    } catch (_) {}
  }, { t: token, th: theme });

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message.slice(0, 160)));

  await page.goto(BASE + '/#/mimir', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(4200);
  await page.evaluate(() => {
    if (window.AsgardMimirChat && window.AsgardMimirChat.open) window.AsgardMimirChat.open();
  });
  await page.waitForTimeout(2800);

  await page.evaluate(() => {
    const el = document.querySelector('[data-mca-live]');
    if (el) el.click();
  });
  await page.waitForTimeout(4200);

  // Живое состояние: слушаю → думаю → отвечаю.
  for (const [state, sub, olav] of [
    ['listening', 'Вы: Мимир, покажи смету по тендеру 412', ''],
    ['thinking', 'Вы: Мимир, покажи смету по тендеру 412', ''],
    ['speaking', 'Вы: Мимир, покажи смету по тендеру 412',
      'Итого без НДС пятьсот шестьдесят две тысячи рублей. С НДС — шестьсот семьдесят четыре тысячи четыреста.'],
  ]) {
    await page.evaluate(({ s, u, o }) => {
      if (window.__mlvAvatar) {
        window.__mlvAvatar.setState(s);
        window.__mlvAvatar.setLevel(s === 'listening' ? 0.72 : 0.18);
      }
      const st = document.querySelector('[data-mlv-state]');
      if (st) { st.dataset.state = s; const t = st.querySelector('[data-mlv-state-text]'); if (t) t.textContent = ({ listening: 'Слушаю вас', thinking: 'Смотрю данные', speaking: 'Отвечаю' })[s]; }
      const su = document.querySelector('[data-mlv-sub-user]'); if (su) su.textContent = u;
      const so = document.querySelector('[data-mlv-sub-olav]'); if (so) so.textContent = o;
      const timer = document.querySelector('[data-mlv-timer]'); if (timer) timer.textContent = '01:24';
      const cost = document.querySelector('[data-mlv-cost]'); if (cost) cost.textContent = '9.47 ₽ из 300 ₽';
    }, { s: state, u: sub, o: olav });
    await page.waitForTimeout(1000);
    await page.screenshot({ path: `tmp/shot-${tag}-${state}.png` });
  }

  if (withPreview) {
    await page.evaluate((html) => {
      const panel = document.querySelector('[data-mlv-preview]');
      const body = document.querySelector('[data-mlv-preview-body]');
      const title = document.querySelector('[data-mlv-preview-title]');
      if (!panel || !body) return;
      if (title) title.textContent = 'Смета · Тендер 412';
      body.innerHTML = html;
      panel.classList.add('in');
    }, TABLE_HTML);
    await page.waitForTimeout(900);
    await page.screenshot({ path: `tmp/shot-${tag}-preview.png` });
  }

  await ctx.close();
  return errors;
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });

  const PHONE = { width: 390, height: 844 };
  const DESK = { width: 1440, height: 900 };

  const errs = [];
  errs.push(...(await shot(browser, { theme: 'dark', viewport: PHONE, tag: 'phone-dark', withPreview: true })));
  console.log('телефон, тёмная — снято');
  errs.push(...(await shot(browser, { theme: 'light', viewport: PHONE, tag: 'phone-light', withPreview: true })));
  console.log('телефон, светлая — снято');
  errs.push(...(await shot(browser, { theme: 'light', viewport: DESK, tag: 'desk-light', withPreview: true })));
  console.log('десктоп, светлая — снято');

  if (errs.length) {
    console.log('\nошибки страницы:');
    for (const e of [...new Set(errs)].slice(0, 6)) console.log('  ' + e);
  } else {
    console.log('\nошибок страницы нет');
  }

  await browser.close();
})().catch((e) => { console.error('сбой:', e.message); process.exit(1); });
