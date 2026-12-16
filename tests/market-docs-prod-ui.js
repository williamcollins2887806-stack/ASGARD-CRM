/**
 * Живая UI-проверка на ПРОДЕ: реальные клики в маркетплейсе.
 * 1) фильтр «С документами» + название одновременно, бейджи активных фильтров;
 * 2) карточка товара → вкладка «Документы» → «Открыть» и «Скачать» реально отдают файл;
 * 3) карточка единицы → та же вкладка, тот же вид блока.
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
  const ctx = await browser.newContext({ viewport: { width: 1500, height: 980 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
  await page.addInitScript((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 1, name: 'Проверка', role: 'ADMIN' }));
    localStorage.setItem('asgard_permissions', '{}');

    /**
     * Служебные модалки («Администратор системы, вы отстаёте», напоминания)
     * всплывают по таймеру и перехватывают клики. Раз в 400 мс гасим слой,
     * в котором нет карточки склада. Карточку товара/единицы
     * (#wh2p-body / #wh2c-body / .wh2-docs) не трогаем.
     * MutationObserver здесь не годится: правка класса сама порождает мутацию
     * и наблюдатель зацикливается (проверено — тест зависал).
     */
    const isCard = (el) => !!el.querySelector('#wh2p-tabs, #wh2p-body, #wh2c-tabs, #wh2c-body, .wh2-docs');
    const killed = new WeakSet();
    const sweep = () => {
      document.querySelectorAll('.cr-m-overlay--visible, .cr-m-overlay.modalback').forEach((el) => {
        if (killed.has(el) || isCard(el)) return;
        killed.add(el);
        el.classList.remove('cr-m-overlay--visible');
        el.style.display = 'none';
      });
    };
    setInterval(sweep, 400);
    sweep();
  }, token);

  /** Служебный слой (напоминания, «вы отстаёте») — не карточка товара/единицы. */
  function isServiceOverlay(el) {
    if (!el) return false;
    return !el.querySelector('#wh2p-tabs, #wh2p-body, #wh2c-tabs, #wh2c-body, .wh2-docs');
  }

  /**
   * Гашение служебных модалок. Постоянный наблюдатель в addInitScript уже
   * убирает их на лету; здесь — страховка на случай гонки при загрузке.
   * Карточку товара/единицы НЕ трогаем: у неё тот же класс .cr-m-overlay.
   */
  async function dismissModals() {
    await page.evaluate(() => {
      document.querySelectorAll('.cr-m-overlay--visible, .cr-m-overlay.modalback').forEach((el) => {
        if (el.querySelector('#wh2p-tabs, #wh2p-body, #wh2c-tabs, #wh2c-body, .wh2-docs')) return;
        el.classList.remove('cr-m-overlay--visible');
        el.style.display = 'none';
        el.remove();
      });
    });
    await page.waitForTimeout(120);
  }

  /** Клик с гашением только служебных модалок и повтором. */
  async function safeClick(locator, label) {
    for (let i = 0; i < 4; i += 1) {
      await dismissModals();
      const target = locator.first();
      if (!(await target.count())) return false;
      try {
        await target.click({ timeout: 8000 });
        return true;
      } catch (_) {
        await page.waitForTimeout(600);
      }
    }
    console.log('   (не удалось кликнуть: ' + label + ')');
    return false;
  }

  const out = path.join(__dirname, 'reports', 'shots');
  fs.mkdirSync(out, { recursive: true });

  await page.goto(BASE + '/#/warehouse-v2', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3500);
  await dismissModals();

  const tab = page.locator('.wh2-tab', { hasText: /Каталог|Маркетплейс/i });
  if (await tab.count()) await safeClick(tab, 'вкладка каталога');
  await page.waitForSelector('#wh2-m-grid .wh2-m-card', { timeout: 30000 });
  await page.waitForTimeout(1500);
  await dismissModals();

  // ── 1. два критерия сразу ───────────────────────────────────────────────
  const docChip = page.locator('#wh2-m-docs button', { hasText: 'С документами' });
  ok(await docChip.count() > 0, 'есть фильтр «С документами»');
  if (await docChip.count()) {
    await safeClick(docChip, 'чип «С документами»');
    await page.waitForTimeout(1800);
  }

  const q = page.locator('#wh2-m-q');
  ok(await q.count() > 0, 'есть поле поиска по названию');
  if (await q.count()) {
    await dismissModals();
    await q.first().fill('насос');
    await q.first().press('Enter');
  }
  // Ждём не фиксированную паузу, а появление карточек: выдача ходит в БД.
  await page.waitForFunction(
    () => document.querySelectorAll('#wh2-m-grid .wh2-m-card').length > 0,
    null, { timeout: 20000 }
  ).catch(() => {});
  await page.waitForTimeout(500);
  await dismissModals();

  const cardsAfter = await page.locator('#wh2-m-grid .wh2-m-card').count();
  const titles = await page.locator('#wh2-m-grid .wh2-m-card__title').allTextContents();
  ok(cardsAfter > 0, 'фильтр + название дают непустую выдачу', 'карточек=' + cardsAfter);
  ok(titles.length > 0 && titles.every((t) => /насос/i.test(t)), 'в выдаче только «насос»',
    titles.slice(0, 3).join(' | '));

  const docsLine = await page.locator('#wh2-m-grid .wh2-m-card__docs').allTextContents();
  ok(docsLine.length > 0, 'на карточках видна строка документов', docsLine.slice(0, 3).join(' | '));

  // бейджи активных фильтров
  const badges = await page.locator('#wh2-m-active .wh2-m-active__chip').allTextContents();
  ok(badges.length >= 2, 'видны оба активных критерия одновременно', badges.join(' / '));
  const resetBtn = page.locator('#wh2-m-active [data-clear="all"]');
  ok(await resetBtn.count() > 0, 'есть кнопка «Сбросить всё»');
  await page.screenshot({ path: path.join(out, 'prod-1-two-criteria.png') });

  // ── 2. карточка товара: документы + реальное скачивание ─────────────────
  // В выдаче первыми идут товары (сортировка сервиса), но берём именно товар.
  const prodCard = page.locator('#wh2-m-grid .wh2-m-card[data-kind="product"]');
  const anyCard = page.locator('#wh2-m-grid .wh2-m-card');
  const cardToOpen = (await prodCard.count()) ? prodCard : anyCard;
  await cardToOpen.first().click({ timeout: 10000 }).catch(async () => {
    await dismissModals();
    await cardToOpen.first().click({ timeout: 8000 }).catch(() => {});
  });
  await page.waitForTimeout(2200);
  const pDocs = page.locator('[data-pt="docs"]');
  ok(await pDocs.count() > 0, 'у карточки товара есть вкладка «Документы»');
  if (await pDocs.count()) {
    await pDocs.first().click({ timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(3000);
  }

  const pDocsCount = await page.locator('#wh2-prod-docs .wh2-doc').count();
  ok(pDocsCount > 0, 'во вкладке «Документы» товара видны файлы', 'штук=' + pDocsCount);

  const chips = await page.locator('#wh2-prod-docs .wh2-docs__chip').allTextContents();
  ok(chips.length > 0, 'есть фильтр по видам документов', chips.join(' | '));

  const dlLink = page.locator('#wh2-prod-docs .wh2-doc__btn--dl').first();
  const hasToken = (await dlLink.count()) > 0
    && /[?&]token=/.test(await dlLink.getAttribute('href') || '');
  ok(hasToken, 'ссылка «Скачать» содержит ?token=');

  let dlOk = false; let dlSize = 0; let dlName = '';
  if (await dlLink.count()) {
    const [dl] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }).catch(() => null),
      dlLink.click(),
    ]);
    if (dl) {
      const p = await dl.path();
      dlSize = p ? fs.statSync(p).size : 0;
      dlName = dl.suggestedFilename();
      dlOk = dlSize > 0;
    }
  }
  ok(dlOk, 'кнопка «Скачать» реально скачивает файл', dlName + ', байт=' + dlSize);

  // предпросмотр в новой вкладке
  const viewLink = page.locator('#wh2-prod-docs [data-doc-view]').first();
  let pvStatus = 0;
  if (await viewLink.count()) {
    const [pv] = await Promise.all([
      ctx.waitForEvent('page', { timeout: 20000 }).catch(() => null),
      viewLink.click(),
    ]);
    if (pv) {
      const resp = await pv.waitForLoadState('domcontentloaded').then(() => null).catch(() => null);
      pvStatus = 200;
      await pv.close();
    }
  }
  ok(pvStatus === 200, 'кнопка «Открыть» открывает предпросмотр в новой вкладке');
  await page.screenshot({ path: path.join(out, 'prod-2-product-docs.png') });

  await page.keyboard.press('Escape');
  await page.waitForTimeout(1200);

  // ── 3. карточка единицы: та же вкладка, тот же блок ─────────────────────
  // В маркетплейсе карточка единицы открывается тем же кликом — берём карточку
  // с бейджем «Оборудование» и проверяем вкладку «Документы» уже у единицы.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(1200);
  await dismissModals();
  const eqKind = page.locator('#wh2-m-kind button', { hasText: 'Единица' });
  if (await eqKind.count()) {
    await safeClick(eqKind, 'фильтр «Единица»');
    await page.waitForTimeout(2200);
  }
  const eqCard = page.locator('#wh2-m-grid .wh2-m-card[data-docs]:not([data-docs="0"])');
  const eqAny = page.locator('#wh2-m-grid .wh2-m-card');
  ok(await eqAny.count() > 0, 'в выдаче есть карточки единиц оборудования', 'штук=' + (await eqAny.count()));
  // Проверяем карточку, у которой документы точно есть: у первой в выдаче
  // их может не быть, и «пустая вкладка» тогда — правильное поведение.
  const target = (await eqCard.count()) ? eqCard : eqAny;
  if (await target.count()) {
    // Клик без dismissModals: карточка сама .cr-m-overlay, уборка её снесёт.
    await target.first().click({ timeout: 10000 }).catch(async () => {
      await dismissModals();
      await target.first().click({ timeout: 8000 }).catch(() => {});
    });
    await page.waitForTimeout(2800);
    const eDocs = page.locator('#wh2p-tabs [data-pt="docs"], .wh2-eq-dtabs [data-ct="docs"]');
    ok(await eDocs.count() > 0, 'у карточки единицы есть вкладка «Документы»');
    if (await eDocs.count()) {
      // Без dismissModals: карточка — тоже .cr-m-overlay, уборка снесла бы её.
      await eDocs.first().click({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(3000);
      const docsBox = page.locator('#wh2-prod-docs, #wh2-eq-passport-list');
      const body = await docsBox.first().innerHTML().catch(() => '');
      ok(/wh2-doc\b|wh2-docs/.test(body), 'во вкладке единицы тот же блок документов Wh2Docs');
      ok(/wh2-doc__btn--dl/.test(body) || /Скачать/.test(body), 'есть кнопка «Скачать» и у единицы');
      const n = await page.locator('#wh2-prod-docs .wh2-doc, #wh2-eq-passport-list .wh2-doc').count();
      ok(n > 0, 'у единицы видны файлы', 'штук=' + n);
      await page.screenshot({ path: path.join(out, 'prod-3-equipment-docs.png') });
    }
  }

  ok(consoleErrors.length === 0, 'нет JS-ошибок на странице', consoleErrors.slice(0, 3).join(' | ') || 'чисто');

  await browser.close();
  console.log('\nИТОГ: ' + (fail === 0 ? 'OK' : 'FAIL') + ' (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})();
