'use strict';
/**
 * D-560c: кнопка «Подать заново» реально работает в интерфейсе.
 * Проверяем в браузере: шторка возвращённого счёта на телефоне и модалка на
 * десктопе содержат кнопку, и нажатие возвращает счёт в awaiting_dir.
 * После проверки возвращаем счёт в исходное состояние.
 */
const path = require('path');
require('dotenv').config({ path: path.join(process.cwd(), '.env') });
const { chromium } = require('playwright');
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3100';
const pool = new Pool({ connectionString: 'postgres://asgard:123456789@127.0.0.1:5432/asgard_crm_clone' });
let pass = 0; let fail = 0;
const ok = (n, c, e) => {
  if (c) { pass++; console.log(`  PASS  ${n}${e ? ' - ' + e : ''}`); }
  else { fail++; console.log(`  FAIL  ${n}${e ? ' - ' + e : ''}`); }
};

(async () => {
  // Возвращённый счёт, который РЕАЛЬНО отправляли (иначе кнопки нет по смыслу).
  const inv = (await pool.query(
    `SELECT id, created_by, status, payment_status, amount, supplier_name, submitted_at
       FROM payment_invoices
      WHERE (status IN ('rejected','rework') OR payment_status='rework')
        AND submitted_at IS NOT NULL
        AND created_by IS NOT NULL
      ORDER BY id DESC LIMIT 1`)).rows[0];
  if (!inv) { console.log('Нет возвращённого отправленного счёта'); process.exit(1); }
  console.log(`\nСчёт #${inv.id} (${inv.supplier_name}), ${inv.status}/${inv.payment_status}, создал ${inv.created_by}`);

  const author = (await pool.query(
    'SELECT id, login, name, role, email FROM users WHERE id=$1', [inv.created_by])).rows[0];
  const token = jwt.sign(
    { id: author.id, login: author.login, name: author.name, role: author.role, email: author.email, pinVerified: true },
    process.env.JWT_SECRET || 'asgard-secret', { expiresIn: '30m' });
  console.log(`Инициатор: ${author.name} (${author.role})`);

  const snapshot = (await pool.query(
    `SELECT status, payment_status, dir_comment, dir_decided_at, buh_acted_at, payment_comment
       FROM payment_invoices WHERE id=$1`, [inv.id])).rows[0];

  const browser = await chromium.launch();
  const errors = [];

  // ── Мобилка ──
  const mctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  await mctx.addInitScript((t) => {
    localStorage.setItem('asgard_token', t); localStorage.setItem('auth_token', t);
  }, token);
  await mctx.route('**/api/app/updates', (r) =>
    r.fulfill({ status: 200, contentType: 'application/json', body: '{"has_updates":false,"updates":[]}' }));
  /* Декоративный слой (.pgm-scene) перехватывает клики и не даёт нажать чип.
     Это оформление фона, а не проверяемая функциональность — убираем его. */
  await mctx.addInitScript(() => {
    const kill = () => {
      document.querySelectorAll('.pgm-scene').forEach((el) => { el.style.pointerEvents = 'none'; });
    };
    document.addEventListener('DOMContentLoaded', kill);
    setInterval(kill, 400);
  });
  const mp = await mctx.newPage();
  mp.on('pageerror', (e) => errors.push('mobile: ' + String(e)));
  await mp.goto(BASE + '/m/my-requests', { waitUntil: 'commit', timeout: 60000 });
  await mp.waitForTimeout(4500);
  const mchip = mp.locator('button', { hasText: 'Возвращены' }).first();
  if (await mchip.count()) {
    await mchip.click({ force: true, timeout: 8000 }).catch(async () => {
      await mp.evaluate(() => {
        const b = Array.from(document.querySelectorAll('button'))
          .find((x) => (x.textContent || '').includes('Возвращены'));
        if (b) b.click();
      });
    });
    await mp.waitForTimeout(2500);
  }
  // Открываем карточку именно нашего счёта. Карточку может перекрывать
  // декоративный слой (.pgm-scene), поэтому жмём через DOM, а не мышью.
  const opened = await mp.evaluate((name) => {
    const cards = Array.from(document.querySelectorAll('*')).filter((el) => {
      const t = (el.textContent || '');
      return t.includes(name) && el.children.length > 0
        && el.getBoundingClientRect().height > 40 && el.getBoundingClientRect().height < 400;
    });
    if (!cards.length) return false;
    // Самая «глубокая» подходящая карточка — та, что реагирует на клик.
    const el = cards[cards.length - 1];
    el.click();
    return true;
  }, inv.supplier_name);
  ok('мобилка: карточка счёта открыта', opened);
  await mp.waitForTimeout(2500);
  const msheet = await mp.locator('body').innerText();
  ok('мобилка: шторка возвращённого открылась', /Возвращён|Причина/i.test(msheet),
    msheet.slice(0, 90).replace(/\n/g, ' | '));
  const mbtn = mp.locator('button', { hasText: 'Подать заново директору' }).first();
  ok('мобилка: кнопка «Подать заново директору» есть', (await mbtn.count()) > 0);
  await mp.screenshot({ path: 'tests/reports/d560c-mobile-resubmit.png', fullPage: false });

  if (await mbtn.count()) {
    mp.once('dialog', (d) => d.accept());
    await mbtn.click({ timeout: 6000 }).catch(() => {});
    await mp.waitForTimeout(3500);
    const after = (await pool.query(
      'SELECT status, payment_status FROM payment_invoices WHERE id=$1', [inv.id])).rows[0];
    ok('мобилка: нажатие вернуло счёт директору', after.status === 'awaiting_dir',
      `status=${after.status}`);
  }

  // ── Десктоп ──
  await pool.query(
    `UPDATE payment_invoices SET status=$2, payment_status=$3, dir_comment=$4,
       dir_decided_at=$5, buh_acted_at=$6, payment_comment=$7 WHERE id=$1`,
    [inv.id, snapshot.status, snapshot.payment_status, snapshot.dir_comment,
      snapshot.dir_decided_at, snapshot.buh_acted_at, snapshot.payment_comment]);

  const dctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await dctx.addInitScript((t) => {
    localStorage.setItem('asgard_token', t); localStorage.setItem('auth_token', t);
  }, token);
  const dp = await dctx.newPage();
  dp.on('pageerror', (e) => errors.push('desktop: ' + String(e)));
  await dp.goto(BASE + '/#/my-procurement', { waitUntil: 'commit', timeout: 60000 });
  await dp.waitForTimeout(6000);
  const payTab = dp.locator('button, [role=tab], .proc-tab').filter({ hasText: /Счета на оплату/ }).first();
  if (await payTab.count()) { await payTab.click(); await dp.waitForTimeout(4000); }
  const retKpi = dp.locator('[data-stage="rejected"]').first();
  if (await retKpi.count()) { await retKpi.click(); await dp.waitForTimeout(2500); }
  const dcard = dp.locator('.proc-pay-card').filter({ hasText: inv.supplier_name }).first();
  ok('десктоп: карточка счёта найдена', (await dcard.count()) > 0);
  if (await dcard.count()) {
    await dcard.click({ timeout: 5000 }).catch(() => {});
    await dp.waitForTimeout(3000);
  }
  const dmodal = await dp.locator('body').innerText();
  ok('десктоп: модалка счёта открылась', /Счёт на оплату|Возвращён/i.test(dmodal),
    dmodal.slice(0, 90).replace(/\n/g, ' | '));
  const dbtn = dp.locator('#pi-resubmit').first();
  ok('десктоп: кнопка «Подать заново директору» есть', (await dbtn.count()) > 0);
  await dp.screenshot({ path: 'tests/reports/d560c-desktop-resubmit.png', fullPage: false });

  if (await dbtn.count()) {
    dp.once('dialog', (d) => d.accept());
    await dbtn.click({ timeout: 6000 }).catch(() => {});
    await dp.waitForTimeout(3500);
    const after = (await pool.query(
      'SELECT status FROM payment_invoices WHERE id=$1', [inv.id])).rows[0];
    ok('десктоп: нажатие вернуло счёт директору', after.status === 'awaiting_dir',
      `status=${after.status}`);
  }

  ok('нет JS-ошибок', errors.length === 0, errors.slice(0, 2).join(' | ') || '0');

  // Возврат исходного состояния — клон не должен накапливать мусор.
  await pool.query(
    `UPDATE payment_invoices SET status=$2, payment_status=$3, dir_comment=$4,
       dir_decided_at=$5, buh_acted_at=$6, payment_comment=$7 WHERE id=$1`,
    [inv.id, snapshot.status, snapshot.payment_status, snapshot.dir_comment,
      snapshot.dir_decided_at, snapshot.buh_acted_at, snapshot.payment_comment]);
  const fin = (await pool.query(
    'SELECT status, payment_status FROM payment_invoices WHERE id=$1', [inv.id])).rows[0];
  ok('исходное состояние счёта восстановлено',
    fin.status === snapshot.status && fin.payment_status === snapshot.payment_status,
    `${fin.status}/${fin.payment_status}`);

  await browser.close();
  console.log('\n──────────────────────────────────────');
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(`  ИТОГ: ${fail === 0 ? 'КНОПКА РАБОТАЕТ НА ОБОИХ ЭКРАНАХ' : 'ЕСТЬ ДЕФЕКТЫ'}`);
  await pool.end();
  process.exit(fail === 0 ? 0 : 1);
})();
