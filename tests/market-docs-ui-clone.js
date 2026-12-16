/**
 * Рантайм-проверка нового блока документов и единых карточек в браузере
 * (локальный клон базы, порт из VERIFY_BASE, по умолчанию 3100).
 *
 * Что проверяем:
 *  1) жалоб на консоль нет;
 *  2) строка фильтров «Документы» и «Условия» рисуются;
 *  3) выбор «С документами» + название даёт непустую выдачу;
 *  4) карточки товара и единицы имеют одинаковый набор узлов;
 *  5) вкладка «Документы» есть и у товара, и у единицы;
 *  6) в блоке документов есть ссылки «Открыть»/«Скачать» с ?token=.
 */
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const BASE = process.env.VERIFY_BASE || 'http://127.0.0.1:3100';
const SECRET = (fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8')
  .split(/\r?\n/).find((l) => l.startsWith('JWT_SECRET=')) || '').slice('JWT_SECRET='.length).trim();
const jwt = require('jsonwebtoken');

(async () => {
  const token = jwt.sign({ id: 1, role: 'ADMIN', login: 'verify_bot', pinVerified: true }, SECRET, { expiresIn: '2h' });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  const failed = [];
  page.on('response', (r) => { if (r.status() >= 400) failed.push(r.status() + ' ' + r.url()); });

  await page.addInitScript((t) => {
    localStorage.setItem('asgard_token', t);
    localStorage.setItem('asgard_user', JSON.stringify({ id: 1, name: 'Проверка', role: 'ADMIN' }));
    localStorage.setItem('asgard_permissions', JSON.stringify({}));
  }, token);

  await page.goto(BASE + '/#/warehouse-v2', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);

  // Служебные модалки («вы отстаёте» и т.п.) перекрывают клики — закрываем их.
  for (let i = 0; i < 4; i += 1) {
    const open = await page.locator('.cr-m-overlay--visible').count();
    if (!open) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(300);
    const btn = page.locator('.cr-m-overlay--visible .cr-m__close, .cr-m-overlay--visible [data-modal-close]').first();
    if (await btn.count()) { await btn.click({ force: true }).catch(() => {}); }
    await page.waitForTimeout(300);
  }

  const shots = path.join(__dirname, 'reports', 'shots');
  fs.mkdirSync(shots, { recursive: true });

  // Открыть маркетплейс
  const tab = page.locator('.wh2-tab', { hasText: /Каталог|Маркетплейс/i }).first();
  if (await tab.count()) { await tab.click(); }
  await page.waitForSelector('#wh2-m-grid .wh2-m-card', { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(1200);
  const cards = page.locator('#wh2-m-grid .wh2-m-card');
  const cardCount = await cards.count();
  await page.screenshot({ path: path.join(shots, 'market-cards.png'), fullPage: false });

  const res = [];
  const push = (n, ok, ev) => res.push({ n, ok, ev });
  push('карточки выдачи отрисованы', cardCount > 0, 'найдено карточек: ' + cardCount);

  // Строка фильтров «Документы» и лента условий
  const docsRow = page.locator('#wh2-m-docs');
  push('фильтр «Документы» на месте', await docsRow.count() > 0, 'узлов #wh2-m-docs: ' + await docsRow.count());

  // Сочетание: «С документами» + название
  if (await docsRow.count()) {
    await page.locator('#wh2-m-docs [data-docs="yes"]').click();
    await page.waitForTimeout(400);
    const q = page.locator('#wh2-m-q');
    await q.fill('насос');
    await page.waitForTimeout(1600);
    const activeChips = page.locator('#wh2-m-active .wh2-m-active__chip');
    const nActive = await activeChips.count();
    const nCards = await page.locator('#wh2-m-grid .wh2-m-card').count();
    push('два условия сразу («с документами» + название)',
      nActive >= 2 && nCards > 0, `условий=${nActive}, карточек=${nCards}`);
    await page.screenshot({ path: path.join(shots, 'market-filters.png') });
  }

  // Одинаковая структура карточек: обязательные блоки у товара и у единицы
  const structure = await page.evaluate(() => {
    const need = ['__title', '__sub', '__price', '__unit', '__foot', '__cta'];
    const out = { product: null, equipment: null };
    for (const kind of ['product', 'equipment']) {
      const el = document.querySelector(`#wh2-m-grid .wh2-m-card[data-kind="${kind}"]`);
      if (!el) continue;
      const missing = need.filter((n) => !el.querySelector('.wh2-m-card' + n));
      out[kind] = { found: true, missing };
    }
    return out;
  });
  push('структура карточки товара единая', !!structure.product && structure.product.missing.length === 0, JSON.stringify(structure.product));
  push('структура карточки единицы единая', !!structure.equipment && structure.equipment.missing.length === 0, JSON.stringify(structure.equipment));

  // Открыть карточку единицы → вкладка «Документы»
  const eqCard = page.locator('#wh2-m-grid .wh2-m-card[data-kind="equipment"][data-docs="1"]').first();
  const anyEq = (await eqCard.count()) ? eqCard : page.locator('#wh2-m-grid .wh2-m-card[data-kind="equipment"]').first();
  if (await anyEq.count()) {
    await anyEq.click();
    await page.waitForSelector('#wh2c-tabs', { timeout: 15000 }).catch(() => {});
    const docsTab = page.locator('#wh2c-tabs [data-ct="docs"]');
    push('вкладка «Документы» на карточке единицы', await docsTab.count() > 0, 'кнопок: ' + await docsTab.count());
    if (await docsTab.count()) {
      await docsTab.click();
      await page.waitForTimeout(1800);
      const links = page.locator('#wh2-eq-passport-list a[href*="token="]');
      const nLinks = await links.count();
      push('документы со ссылками вида ?token=', nLinks > 0, 'ссылок: ' + nLinks);
      await page.screenshot({ path: path.join(shots, 'equipment-docs.png') });
    }
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }

  // Локальный клон не содержит загруженных файлов (они лежат на проде),
  // поэтому 404 на /passports/<id>/file здесь — ожидаемо. Считаем ошибкой
  // всё, кроме этих запросов.
  const realErrors = failed.filter((x) => !/\/api\/warehouse\/market\/passports\/\d+\/file/.test(x) && !/\/uploads\//.test(x));
  push('нет ошибок загрузки (кроме отсутствующих локально файлов)', realErrors.length === 0,
    realErrors.slice(0, 5).join(' | ') || `чисто (файлов паспортов локально нет: ${failed.length - realErrors.length})`);

  push('нет JS-ошибок в консоли', errors.filter((e) => !/Failed to load resource/.test(e)).length === 0,
    errors.filter((e) => !/Failed to load resource/.test(e)).slice(0, 5).join(' | ') || 'чисто');

  // Блок «Документы» целиком: чипы по видам, размер файлов, ссылки с токеном.
  const docsBlock = await page.evaluate(() => {
    const items = [
      { id: 1, doc_kind: 'manual', passport_info: 'Руководство по эксплуатации', file_name: 'manual.pdf', file_size: 800000, created_at: '2026-12-10',
        download_url: '/api/warehouse/market/passports/1/file', preview_url: '/api/warehouse/market/passports/1/file?inline=1' },
      { id: 2, doc_kind: 'passport', passport_number: 'RU.1234.56', file_name: 'passport.pdf', file_size: 1500000, created_at: '2026-12-12',
        download_url: '/api/warehouse/market/passports/2/file', preview_url: '/api/warehouse/market/passports/2/file?inline=1' },
      { id: 3, doc_kind: 'certificate', passport_info: 'Сертификат соответствия ТР ТС', file_name: 'cert.jpg', file_size: 220000, created_at: '2026-11-01',
        download_url: '/api/warehouse/market/passports/3/file', preview_url: '/api/warehouse/market/passports/3/file?inline=1' },
    ];
    const host = document.createElement('div');
    host.id = 'verify-docs';
    host.style.cssText = 'position:fixed;left:-9999px;top:0;width:700px';
    document.body.appendChild(host);
    host.innerHTML = window.Wh2Docs.markup(items, { emptyHint: 'пусто' });
    window.Wh2Docs.bind(host, items);
    const order = [...host.querySelectorAll('.wh2-doc')].map((x) => x.getAttribute('data-doc-kind'));
    return {
      hasModule: !!window.Wh2Docs,
      tiles: host.querySelectorAll('.wh2-doc').length,
      chips: host.querySelectorAll('[data-doc-filter]').length,
      count: (host.querySelector('.wh2-docs__count') || {}).textContent || '',
      size: (host.querySelector('.wh2-docs__size') || {}).textContent || '',
      order,
      hrefs: [...host.querySelectorAll('.wh2-doc__btn')].map((a) => a.getAttribute('href') || ''),
      kinds: [...host.querySelectorAll('.wh2-doc__kind')].map((x) => x.textContent.trim()),
    };
  });
  push('блок документов: 3 плитки и чипы по видам', docsBlock.hasModule && docsBlock.tiles === 3 && docsBlock.chips >= 3,
    `плиток=${docsBlock.tiles}, чипов=${docsBlock.chips}, счётчик=${docsBlock.count}, сумма=${docsBlock.size}`);
  push('документы отсортированы: паспорт первым', docsBlock.order[0] === 'passport',
    'порядок=' + docsBlock.order.join(' → '));
  push('подписи видов документов', docsBlock.kinds.join(',') === 'Паспорт,Сертификат,Руководство',
    'подписи=' + docsBlock.kinds.join(','));
  push('ссылки содержат ?token=', docsBlock.hrefs.length === 6 && docsBlock.hrefs.every((h) => h.includes('token=')),
    docsBlock.hrefs.slice(0, 2).join(' | '));

  let fail = 0;
  for (const r of res) { if (!r.ok) fail += 1; console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${r.n} — ${r.ev}`); }
  console.log(`\nИТОГ: ${fail ? 'FAIL ' + fail : 'OK'} (${res.length - fail}/${res.length})`);
  if (errors.length) console.log('консоль:', errors.slice(0, 10).join('\n'));
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ОШИБКА:', e.message); process.exit(1); });
