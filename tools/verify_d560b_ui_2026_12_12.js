'use strict';
/**
 * D-560b: живая проверка в браузере, что причина возврата ВИДНА, а не только
 * присутствует в API-ответе. Проверяем ровно жалобу заказчика:
 *   • мобилка: вкладка «Возвращены» — причина в карточке списка и в шторке;
 *   • десктоп: карточка счёта — причина в списке и в модалке.
 *
 * Работает на клоне (:3100) с JWT-токеном, без логина по паролю.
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
  const u = (await pool.query(
    `SELECT id, login, name, role, email FROM users
      WHERE role='DIRECTOR_GEN' AND is_active=true ORDER BY id LIMIT 1`)).rows[0];
  const token = jwt.sign(
    { id: u.id, login: u.login, name: u.name, role: u.role, email: u.email, pinVerified: true },
    process.env.JWT_SECRET || 'asgard-secret', { expiresIn: '60m' });

  /* Эталон для плиток — SQL, а не ответ API: иначе тест сверял бы сервер сам
     с собой и не поймал бы занижение из-за лимита выборки. */
  const EXPECT = (await pool.query(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE status IN ('rejected','rework') OR payment_status='rework')::int AS returned
       FROM payment_invoices`)).rows[0];
  console.log(`\nЭталон SQL: всего ${EXPECT.total}, возвращено ${EXPECT.returned}`);

  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  await ctx.addInitScript((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('auth_token', t);
  }, token);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  /* Баннер «Что нового» (CrmUpdateBanner) — полноэкранный оверлей z-index 9999,
     он перекрывает интерфейс и не даёт нажать вкладку. В тесте гасим сам
     источник: подменяем ответ /app/updates на «обновлений нет». Это не обход
     проверки — проверяем мы счета, а не баннер. */
  await ctx.route('**/api/app/updates', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '{"has_updates":false,"updates":[]}' }));

  // ── Мобилка ────────────────────────────────────────────────────────
  console.log('\n=== Мобилка: /m/ , вкладка «Возвращены» ===');
  await page.goto(BASE + '/m/', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(5000);
  const afterBanner = await page.locator('body').innerText();
  ok('баннер «Что нового» не мешает', !/Отлично, понял/.test(afterBanner));

  // Прямой маршрут «Мои заявки». Мобилка — BrowserRouter с basename="/m",
  // то есть путь идёт в pathname, а не в hash (тест сначала шёл в /m/#/… и
  // попадал на главную: роутер hash просто игнорировал).
  await page.goto(BASE + '/m/my-requests', { waitUntil: 'commit', timeout: 60000 });
  await page.waitForTimeout(4500);
  const chip = page.locator('button', { hasText: 'Возвращены' }).first();
  const hasChip = await chip.count() > 0;
  ok('чип «Возвращены» есть на телефоне', hasChip);
  /* D-560b: плитки на телефоне — те же реальные итоги, что на десктопе.
     До правки «Возвращено» показывало 33 при 37, «Черновики» — 0 при 8.
     В KpiTile число идёт ПЕРЕД меткой, поэтому читаем пары прямо из DOM:
     искать регекспом по тексту страницы нельзя — цепляется чужое число. */
  const mobKpis = await page.evaluate(() => {
    const out = {};
    document.querySelectorAll('div').forEach((el) => {
      const ps = el.querySelectorAll(':scope > p');
      if (ps.length !== 2) return;
      const val = (ps[0].textContent || '').trim();
      const label = (ps[1].textContent || '').trim();
      if (/^\d+$/.test(val) && label && label.length < 24) out[label] = Number(val);
    });
    return out;
  });
  ok('плитка «Возвращено» на телефоне = реальное число',
    mobKpis['Возвращено'] === EXPECT.returned,
    `плитка=${mobKpis['Возвращено']} SQL=${EXPECT.returned}`);
  ok('плитка «Всего» на телефоне = реальное число',
    mobKpis['Всего'] === EXPECT.total,
    `плитка=${mobKpis['Всего']} SQL=${EXPECT.total}`);
  if (hasChip) {
    await chip.click();
    await page.waitForTimeout(2500);
    const bodyText = await page.locator('body').innerText();
    ok('список возвращённых отрисован', /Возвращён|Бухгалтерия|Директор/i.test(bodyText),
      bodyText.slice(0, 120).replace(/\n/g, ' | '));
    /* Признак того, что причина доехала ДО СПИСКА (а не только в шторку):
       красная метка «↩ Бухгалтерия» или «↩ Директор» в карточке.
       D-560c: меток должно быть РОВНО столько же, сколько возвращённых —
       иначе часть карточек молчит, и человек не знает, что исправлять. */
    const chipCount = await page.locator('text=/↩\\s*(Бухгалтерия|Директор|Система)/').count();
    ok('причина/автор возврата виден в КАЖДОЙ карточке списка',
      chipCount === EXPECT.returned, `${chipCount} меток на ${EXPECT.returned} возвращённых`);
    const reasonInList = /Причина:|лимит|сопроводительное|дата оплаты|За декабрь|закрыт автоматически/i.test(bodyText);
    ok('текст причины присутствует в списке', reasonInList);

    // Открываем первую карточку — проверяем шторку.
    const card = page.locator('button:has-text("₁") , button:has-text("₽")').first();
    const anyCard = (await card.count()) ? card : page.locator('button').filter({ hasText: '₽' }).first();
    if (await anyCard.count()) {
      await anyCard.click();
      await page.waitForTimeout(2000);
      const sheet = await page.locator('body').innerText();
      ok('в шторке есть блок «Возвращён»', /Возвращён (бухгалтерией|директором)/i.test(sheet));
      ok('в шторке есть причина', /Причина:|не указана|закрыт автоматически|Счёт не отправлялся/i.test(sheet));
      await page.screenshot({ path: 'tests/reports/d560b-mobile-returned.png', fullPage: false });
      await page.keyboard.press('Escape');
    }
  }
  await page.screenshot({ path: 'tests/reports/d560b-mobile-list.png', fullPage: false });

  // ── Десктоп ────────────────────────────────────────────────────────
  console.log('\n=== Десктоп: карточка счёта ===');
  const dctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
  await dctx.addInitScript((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('auth_token', t);
  }, token);
  const dpage = await dctx.newPage();
  const derrors = [];
  dpage.on('pageerror', (e) => derrors.push(String(e)));
  await dpage.goto(BASE + '/#/my-procurement', { waitUntil: 'commit', timeout: 60000 });
  await dpage.waitForTimeout(6000);
  // Баннер «Что нового» и на десктопе перекрывает интерфейс.
  for (let i = 0; i < 4; i++) {
    const cl = dpage.locator('button:has-text("Отлично, понял"), button:has-text("Понятно"), [aria-label*="акры"]').first();
    if (await cl.count()) { try { await cl.click({ timeout: 2500 }); } catch (_) {} await dpage.waitForTimeout(1000); } else break;
  }
  // Вкладка «Счета на оплату» внутри «Моих заявок».
  const payTab = dpage.locator('button, [role=tab], .proc-tab').filter({ hasText: /Счета на оплату/ }).first();
  ok('вкладка «Счета на оплату» найдена', (await payTab.count()) > 0);
  if (await payTab.count()) {
    try { await payTab.click({ timeout: 5000 }); } catch (_) {}
    await dpage.waitForTimeout(4000);
  }
  const dtext = await dpage.locator('body').innerText();
  ok('страница счетов отрисована', /Счета на оплату|Возвращено|Всего счетов/i.test(dtext),
    dtext.slice(0, 140).replace(/\n/g, ' | '));

  /* D-560b: плитки обязаны показывать РЕАЛЬНЫЕ итоги, а не длину обрезанной
     выдачи. Эталон берём из SQL (EXPECT), а не из ответа API — иначе проверка
     сверяла бы код сам с собой. */
  const kpiText = await dpage.locator('.proc-pay-kpis').innerText().catch(() => '');
  const num = (label) => {
    const m = kpiText.match(new RegExp(label + '\\s*\\n?\\s*(\\d+)', 'i'));
    return m ? Number(m[1]) : null;
  };
  ok('плитка «Всего» = реальное число счетов', num('Всего счетов') === EXPECT.total,
    `плитка=${num('Всего счетов')} SQL=${EXPECT.total}`);
  ok('плитка «Возвращено» = реальное число', num('Возвращено') === EXPECT.returned,
    `плитка=${num('Возвращено')} SQL=${EXPECT.returned}`);

  // Кликаем по плитке/чипу «Возвращено», если есть.
  const retKpi = dpage.locator('[data-stage="rejected"], [data-kpi="rejected"]').first();
  if (await retKpi.count()) {
    try { await retKpi.click({ timeout: 4000 }); } catch (_) {}
    await dpage.waitForTimeout(2500);
  }
  const cards = await dpage.locator('.proc-pay-card').count();
  ok('карточки счетов отрисованы (десктоп)', cards > 0, `${cards} карточек`);
  const chipText = await dpage.locator('.proc-pay-card__returned').count();
  ok('причина возврата видна в карточке списка (десктоп)', chipText === cards,
    `${chipText} меток на ${cards} карточек`);
  const dBody = await dpage.locator('body').innerText();
  ok('текст причины присутствует на десктопе',
    /Бухгалтерия|Директор|закрыт автоматически|лимит|дата оплаты|Причина/i.test(dBody));
  await dpage.screenshot({ path: 'tests/reports/d560b-desktop-returned.png', fullPage: false });

  ok('нет JS-ошибок на мобилке', errors.length === 0, errors.slice(0, 3).join(' ; ') || '0');
  ok('нет JS-ошибок на десктопе', derrors.length === 0, derrors.slice(0, 3).join(' ; ') || '0');

  await browser.close();
  await pool.end();
  console.log('\n' + '-'.repeat(38));
  console.log(`  PASS: ${pass}   FAIL: ${fail}`);
  console.log(fail === 0 ? '  ИТОГ: ПРИЧИНА ВИДНА И НА ТЕЛЕФОНЕ, И НА ДЕСКТОПЕ' : '  ИТОГ: ЕСТЬ ДЕФЕКТЫ');
  process.exit(fail === 0 ? 0 : 1);
})().catch(async (e) => {
  console.error('СБОЙ:', e && e.message ? e.message : e);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
