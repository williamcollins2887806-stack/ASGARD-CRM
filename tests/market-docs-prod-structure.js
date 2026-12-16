/**
 * Проверка ЕДИНОЙ структуры карточек на проде:
 * у товара и у единицы оборудования одинаковый набор и порядок узлов.
 */
const path = require('path');
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { chromium } = require('playwright');

const BASE = process.env.PROD_BASE || 'https://asgard-crm.ru';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .split(/\r?\n/).find((l) => l.startsWith('JWT_SECRET=')) || '').slice('JWT_SECRET='.length).trim();

let pass = 0; let fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass += 1; console.log('OK   ' + name + (extra ? ' — ' + extra : '')); }
  else { fail += 1; console.log('FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

(async () => {
  const token = jwt.sign({ id: 1, role: 'ADMIN', login: 'verify_bot', pinVerified: true }, SECRET, { expiresIn: '2h' });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1500, height: 980 } });
  await page.addInitScript((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 1, name: 'Проверка', role: 'ADMIN' }));
    localStorage.setItem('asgard_permissions', '{}');
  }, token);

  await page.goto(BASE + '/#/warehouse-v2', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500);
  for (let i = 0; i < 5; i += 1) {
    const open = await page.locator('.cr-m-overlay--visible').count();
    if (!open) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const btn = page.locator('.cr-m-overlay--visible .cr-m__close, .cr-m-overlay--visible [data-modal-close]').first();
    if (await btn.count()) await btn.click({ force: true }).catch(() => {});
    await page.waitForTimeout(300);
  }
  await page.waitForSelector('#wh2-m-grid .wh2-m-card', { timeout: 30000 });
  await page.waitForTimeout(1500);

  // Структура КАЖДОЙ карточки: последовательность дочерних узлов по классу.
  const shape = await page.evaluate(() => {
    const sig = (card) => [...card.children].map((c) => (c.className || '').split(' ')[0]).join('>');
    const rows = [...document.querySelectorAll('#wh2-m-grid .wh2-m-card')].map((c) => ({
      sig: sig(c),
      isEq: /Оборудование/.test(c.textContent || ''),
      title: (c.querySelector('.wh2-m-card__title') || {}).textContent || '',
    }));
    const uniq = [...new Set(rows.map((r) => r.sig))];
    const byKind = {};
    for (const r of rows) {
      const k = r.isEq ? 'equipment' : 'product';
      byKind[k] = byKind[k] || new Set();
      byKind[k].add(r.sig);
    }
    return {
      total: rows.length,
      uniqSig: uniq,
      eqSigs: byKind.equipment ? [...byKind.equipment] : [],
      prodSigs: byKind.product ? [...byKind.product] : [],
      missingPrice: rows.filter((r) => !/₽|цена/i.test(r.title)).length,
    };
  });

  ok(shape.total > 0, 'карточки отрисованы', 'штук=' + shape.total);
  ok(shape.uniqSig.length === 1, 'у ВСЕХ карточек один и тот же порядок узлов',
    'вариантов=' + shape.uniqSig.length + ' → ' + shape.uniqSig.join('  ||  '));
  ok(shape.eqSigs.length <= 1 && shape.prodSigs.length <= 1,
    'у товара и у единицы структура совпадает',
    'товар=' + shape.prodSigs.length + ', единица=' + shape.eqSigs.length);

  // Проверка, что в карточке есть все обязательные элементы
  const parts = await page.evaluate(() => {
    const c = document.querySelector('#wh2-m-grid .wh2-m-card');
    if (!c) return {};
    return {
      media: !!c.querySelector('.wh2-m-card__media'),
      badges: !!c.querySelector('.wh2-m-card__badges'),
      title: !!c.querySelector('.wh2-m-card__title'),
      sub: !!c.querySelector('.wh2-m-card__sub'),
      price: !!c.querySelector('.wh2-m-card__price'),
      unit: !!c.querySelector('.wh2-m-card__unit'),
      docs: !!c.querySelector('.wh2-m-card__docs'),
      cta: !!c.querySelector('button, .wh2-m-card__cta'),
      order: [...c.children].map((x) => (x.className || '').split(' ')[0]).join(' → '),
    };
  });
  const allParts = ['media', 'badges', 'title', 'sub', 'price', 'cta'].every((k) => parts[k]);
  ok(allParts, 'в карточке есть все обязательные блоки', parts.order);

  await browser.close();
  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})();
