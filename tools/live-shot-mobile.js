'use strict';
/**
 * Скриншоты МОБИЛЬНОГО экрана Мимир Live (React /m/).
 *
 * Открывает настоящий мобильный бандл, заходит в Мимир, жмёт Live и снимает
 * экран в двух темах. Дополнительно снимает шапку чата, чтобы видеть кнопку.
 */

const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const ROOT = path.join(__dirname, '..');
const BASE = `http://127.0.0.1:${process.env.SHOT_PORT || 3199}`;
const PLAN = { width: 390, height: 844 };

function env(key) {
  for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(new RegExp('^\\s*' + key + '\\s*=\\s*(.+)$'));
    if (m) return m[1].trim().replace(/^["']|["']$/g, '');
  }
  return '';
}

const TABLE = `
<table style="width:100%;border-collapse:collapse;font-size:12px">
  <thead><tr>
    <th style="text-align:left;padding:7px 6px;border-bottom:1px solid var(--border-norse);font-size:10px;letter-spacing:.04em;text-transform:uppercase;color:var(--text-tertiary)">Позиция</th>
    <th style="text-align:right;padding:7px 6px;border-bottom:1px solid var(--border-norse);font-size:10px;letter-spacing:.04em;text-transform:uppercase;color:var(--text-tertiary)">Сумма</th>
  </tr></thead>
  <tbody>
    <tr><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);color:var(--text-primary)">Монтаж трубопровода Ду150</td><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);text-align:right;color:var(--text-primary)">288 000</td></tr>
    <tr><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);color:var(--text-primary)">Сварка стыков</td><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);text-align:right;color:var(--text-primary)">88 800</td></tr>
    <tr><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);color:var(--text-primary)">Изоляция</td><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);text-align:right;color:var(--text-primary)">88 800</td></tr>
    <tr><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);font-weight:600;color:var(--text-primary)">Итого без НДС</td><td style="padding:7px 6px;border-bottom:1px solid var(--border-norse);text-align:right;font-weight:600;color:var(--text-primary)">562 000</td></tr>
    <tr><td style="padding:7px 6px;font-weight:600;color:var(--text-primary)">Всего с НДС</td><td style="padding:7px 6px;text-align:right;font-weight:600;color:var(--gold)">674 400</td></tr>
  </tbody>
</table>`;

async function shoot(browser, theme) {
  const token = jwt.sign(
    { id: 1, login: 'admin', role: 'ADMIN', pinVerified: true, mustChangePassword: false },
    env('JWT_SECRET'),
    { expiresIn: '2h' }
  );

  const ctx = await browser.newContext({
    viewport: PLAN,
    deviceScaleFactor: 3,
    permissions: ['microphone'],
    isMobile: true,
    hasTouch: true,
  });
  await ctx.addInitScript(({ t, th }) => {
    try {
      localStorage.setItem('asgard_token', t);
      localStorage.setItem('token', t);
      localStorage.setItem('asgard_theme', th);
    } catch (_) {}
  }, { t: token, th: theme });

  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message.slice(0, 140)));

  await page.goto(BASE + '/m/mimir', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(5000);
  await page.screenshot({ path: `tmp/m-${theme}-00-list.png` });

  // Открываем первый чат через настоящий клик по карточке: React слушает
  // синтетические события, поэтому нужен реальный тап, а не evaluate.
  const opened = await (async () => {
    const candidates = await page.locator('button, [role="button"], div[class*="cursor"]').all();
    for (const el of candidates) {
      const txt = (await el.textContent().catch(() => '')) || '';
      if (txt.length > 3 && txt.length < 200) {
        try { await el.click({ timeout: 2000 }); return true; } catch (_) {}
      }
    }
    return false;
  })();
  await page.waitForTimeout(2500);
  console.log(`  [${theme}] чат открыт: ${opened}`);

  const hasLive = await page.locator('button[aria-label="Голосовой разговор"]').count();
  if (hasLive) {
    await page.screenshot({ path: `tmp/m-${theme}-01-head.png` });
    await page.click('button[aria-label="Голосовой разговор"]');
    await page.waitForTimeout(4200);

    for (const [state, user, olav] of [
      ['listening', 'Мимир, покажи смету по тендеру 412', ''],
      ['thinking', 'Мимир, покажи смету по тендеру 412', ''],
      ['speaking', 'Мимир, покажи смету по тендеру 412',
        'Итого без НДС пятьсот шестьдесят две тысячи рублей. С НДС — шестьсот семьдесят четыре тысячи четыреста.'],
    ]) {
      await page.evaluate(({ s, u, o }) => {
        const st = document.querySelector('.mlvs-state');
        if (st) st.dataset.state = s;
        const su = document.querySelector('.mlvs-sub-user');
        if (su) su.textContent = 'Вы: ' + u;
        const so = document.querySelector('.mlvs-sub-olav');
        if (so && o) so.textContent = o;
      }, { s: state, u: user, o: olav });
      await page.waitForTimeout(900);
      await page.screenshot({ path: `tmp/m-${theme}-02-${state}.png` });
    }

    // Предпросмотр
    await page.evaluate((html) => {
      const subs = document.querySelector('.mlvs-subs');
      if (!subs) return;
      const sec = document.createElement('section');
      sec.className = 'mlvs-preview';
      sec.innerHTML =
        '<div class="mlvs-preview-head"><span class="mlvs-preview-title">Смета · Тендер 412</span></div>' +
        '<div class="mlvs-preview-body">' + html + '</div>';
      subs.parentElement.appendChild(sec);
    }, TABLE);
    await page.waitForTimeout(800);
    await page.screenshot({ path: `tmp/m-${theme}-03-preview.png` });
  } else {
    console.log(`  [${theme}] кнопка Live в шапке НЕ найдена`);
  }

  await ctx.close();
  return errs;
}

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const e1 = await shoot(browser, 'light');
  console.log('светлая тема — снято');
  const e2 = await shoot(browser, 'dark');
  console.log('тёмная тема — снято');
  const errs = [...new Set([...e1, ...e2])];
  if (errs.length) { console.log('\nошибки:'); errs.slice(0, 5).forEach((e) => console.log('  ' + e)); }
  else console.log('\nошибок страницы нет');
  await browser.close();
})().catch((e) => { console.error('сбой:', e.message); process.exit(1); });
